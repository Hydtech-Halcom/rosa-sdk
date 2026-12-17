import { createHash, timingSafeEqual } from "node:crypto";
import { attachAdapters } from "./adapters";
import { RosaError, toRosaErrorResponse } from "./errors";
import type {
  RosaActionHandler,
  RosaActionPayload,
  RosaActionResponse,
  RosaApiKey,
  RosaConfirmationRule,
  RosaConnector,
  RosaConnectorConfig,
  RosaContextResponse,
  RosaHeaders,
  RosaRequest,
  RosaResponse,
  RosaTableDefinition,
  RosaTableResponse,
} from "./types";

const DEFAULT_BASE_PATH = "/rosa";
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function jsonResponse(status: number, body: unknown): RosaResponse {
  return { status, headers: JSON_HEADERS, body };
}

function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function headerValue(headers: RosaHeaders | undefined, name: string): string {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === wanted,
  );
  const value = entry?.[1];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : "";
}

async function isAuthorized(
  headers: RosaHeaders | undefined,
  apiKey: RosaApiKey,
): Promise<boolean> {
  const provided = headerValue(headers, "x-api-key");
  if (!provided) return false;
  if (typeof apiKey === "function") return apiKey(provided);

  const keys = Array.isArray(apiKey) ? apiKey : [apiKey];
  return keys.reduce(
    (matched, candidate) => safeEqual(provided, candidate) || matched,
    false,
  );
}

function normalizeBasePath(path: string | undefined): string {
  const value = (path ?? DEFAULT_BASE_PATH).trim() || DEFAULT_BASE_PATH;
  const withSlash = value.startsWith("/") ? value : `/${value}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, "") : withSlash;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseActionBody(body: unknown): Record<string, unknown> {
  let parsed = body;
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : undefined;

  if (text !== undefined) {
    if (!text.trim()) {
      throw RosaError.badRequest("Request body must be a JSON object");
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      throw RosaError.badRequest("Request body must be valid JSON");
    }
  }
  if (!isPlainObject(parsed)) {
    throw RosaError.badRequest("Request body must be a JSON object");
  }
  return parsed;
}

const ISO_DATE_TIME_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

function isValidScheduledAt(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string") return false;

  const match = ISO_DATE_TIME_WITH_ZONE.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;

  if (match[8] !== undefined) {
    const offsetHour = Number(match[9]);
    const offsetMinute = Number(match[10]);
    if (offsetHour > 14 || offsetMinute > 59) return false;
    if (offsetHour === 14 && offsetMinute !== 0) return false;
  }
  return true;
}

function positiveInt(
  raw: string | null,
  name: string,
  fallback: number,
): number {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw RosaError.badRequest(`Invalid ${name}`);
  }
  return value;
}

function matchesId(row: Record<string, unknown>, id: string): boolean {
  return String(row.id) === id || String(row.code) === id;
}

function searchFields(
  rows: Array<Record<string, unknown>>,
  columns?: string[],
): string[] {
  const schema =
    columns && columns.length > 0
      ? columns
      : [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const primary = ["name", "code", "location"].filter((field) =>
    schema.includes(field),
  );
  if (primary.length > 0) return primary;
  const stringFields = schema.filter((field) =>
    rows.some((row) => typeof row[field] === "string"),
  );
  if (stringFields.length > 0) return stringFields;
  return ["description", "title"].filter((field) => schema.includes(field));
}

function matchesQuery(
  row: Record<string, unknown>,
  q: string,
  fields: string[],
): boolean {
  const needle = q.toLowerCase();
  return fields.some((field) => {
    const value = row[field];
    return typeof value === "string" && value.toLowerCase().includes(needle);
  });
}

function orderRow(
  row: Record<string, unknown>,
  columns: string[],
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const column of columns) {
    if (column in row) ordered[column] = row[column];
  }
  for (const [key, value] of Object.entries(row)) {
    if (!(key in ordered)) ordered[key] = value;
  }
  return ordered;
}

function deriveColumns(rows: Array<Record<string, unknown>>): string[] {
  return [...new Set(rows.flatMap((row) => Object.keys(row)))];
}

async function resolveConfirmation(
  rule: RosaConfirmationRule | undefined,
  payload: RosaActionPayload,
): Promise<boolean> {
  if (typeof rule === "function") return (await rule(payload)) === true;
  return rule === true;
}

export function createRosaConnector(
  config: RosaConnectorConfig,
): RosaConnector {
  const basePath = normalizeBasePath(config.basePath);
  const actions = config.actions ?? [];

  function systemContext(): RosaContextResponse {
    return {
      systemName: config.systemName,
      systemDescription: config.systemDescription,
      tables: config.tables.map(({ name, description }) => ({
        name,
        description,
      })),
      monitoredAssets: config.monitoredAssets ?? [],
      actions: actions.map(({ name, target, label, description }) => ({
        name,
        target,
        label,
        description,
      })),
    };
  }

  async function readTable(
    table: RosaTableDefinition,
    params: URLSearchParams,
  ): Promise<RosaResponse> {
    const page = positiveInt(params.get("page"), "page", 1);
    const pageSize = Math.min(
      positiveInt(params.get("pageSize"), "pageSize", DEFAULT_PAGE_SIZE),
      MAX_PAGE_SIZE,
    );
    const q = params.get("q") || undefined;
    const id = params.get("id") || undefined;

    const result = await table.query({
      ...(q === undefined ? {} : { q }),
      ...(id === undefined ? {} : { id }),
      page,
      pageSize,
    });

    let rows: Array<Record<string, unknown>>;
    let matched: Array<Record<string, unknown>>;
    let total: number;
    if (Array.isArray(result)) {
      const sourceRows = result.filter(isPlainObject);
      const fields = searchFields(sourceRows, table.columns);
      const idFiltered = sourceRows.filter(
        (row) => id === undefined || matchesId(row, id),
      );
      matched = idFiltered.filter(
        (row) => q === undefined || matchesQuery(row, q, fields),
      );
      total = matched.length;
      rows = matched.slice((page - 1) * pageSize, page * pageSize);
    } else {
      rows = result.rows.filter(isPlainObject);
      total = Number.isFinite(result.total) ? result.total : 0;
      if (id === undefined) {
        const fields = searchFields(rows, table.columns);
        const qFallback =
          q !== undefined &&
          fields.length > 0 &&
          rows.some((row) => !matchesQuery(row, q, fields));
        if (qFallback) {
          rows = rows.filter((row) => matchesQuery(row, q ?? "", fields));
          total = rows.length;
        }
        if (qFallback || rows.length > pageSize) {
          if (!qFallback) total = rows.length;
          rows = rows.slice((page - 1) * pageSize, page * pageSize);
        }
      }
      matched = rows;
    }

    if (id !== undefined) {
      if (matched.length === 0) {
        throw RosaError.notFound(`Unknown entry: ${id}`);
      }
      if (matched.length > 1) {
        throw RosaError.internal(`Multiple entries matched id: ${id}`);
      }
    }

    const columns = table.columns ?? deriveColumns(rows);
    const body: RosaTableResponse = {
      table: table.name,
      columns,
      rows: rows.map((row) => orderRow(row, columns)),
      total,
      page,
      pageSize,
      totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    };
    return jsonResponse(200, body);
  }

  async function handleGet(params: URLSearchParams): Promise<RosaResponse> {
    const rawTable = params.get("table");
    const tableName = rawTable?.trim();
    if (!tableName) {
      if (rawTable !== null || params.size > 0) {
        throw RosaError.badRequest("Field 'table' is required");
      }
      return jsonResponse(200, systemContext());
    }

    const table = config.tables.find((entry) => entry.name === tableName);
    if (!table) throw RosaError.notFound(`Unknown table: ${tableName}`);
    return readTable(table, params);
  }

  async function handlePost(body: unknown): Promise<RosaResponse> {
    const payload = parseActionBody(body);
    const action = payload.action;
    const target = payload.target;
    if (typeof action !== "string" || action.trim() === "") {
      throw RosaError.badRequest("Field 'action' must be a non-empty string");
    }
    if (typeof target !== "string" || target.trim() === "") {
      throw RosaError.badRequest("Field 'target' must be a non-empty string");
    }
    if (!isValidScheduledAt(payload.scheduledAt)) {
      throw RosaError.badRequest(
        "Field 'scheduledAt' must be an ISO 8601 date-time with timezone",
      );
    }
    if (
      payload.data !== undefined &&
      payload.data !== null &&
      !isPlainObject(payload.data)
    ) {
      throw RosaError.badRequest("Field 'data' must be a JSON object");
    }

    const request = { ...payload, action, target } as RosaActionPayload;
    const custom = actions.find(
      (entry) => entry.name === action && entry.target === target,
    );

    let handler: RosaActionHandler;
    let confirmationRule: RosaConfirmationRule | undefined;
    if (custom) {
      handler = custom.handler;
      confirmationRule = custom.requiresConfirmation;
    } else if (typeof config.onAction === "function") {
      handler = config.onAction;
    } else if (config.onAction) {
      handler = config.onAction.handler;
      confirmationRule = config.onAction.requiresConfirmation;
    } else {
      throw RosaError.badRequest(`Unknown action: ${action} on ${target}`);
    }

    const requiresConfirmation = await resolveConfirmation(
      confirmationRule,
      request,
    );
    if (requiresConfirmation && payload.confirmed !== true) {
      throw RosaError.confirmationRequired();
    }

    const result = await handler(request);
    const response: RosaActionResponse = {
      ok: true,
      action,
      target,
      requiresConfirmation,
      result: result === undefined ? null : result,
    };
    return jsonResponse(200, response);
  }

  async function handleRequest(request: RosaRequest): Promise<RosaResponse> {
    try {
      const method = (request.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "POST") {
        throw new RosaError("Method not allowed", "BAD_REQUEST", 405);
      }

      const url = new URL(request.url || "/", "http://rosa.local");
      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (path !== basePath) throw RosaError.notFound("Route not found");

      if (!(await isAuthorized(request.headers, config.apiKey))) {
        throw RosaError.unauthorized();
      }

      return method === "GET"
        ? await handleGet(url.searchParams)
        : await handlePost(request.body);
    } catch (error) {
      if (!(error instanceof RosaError)) config.onError?.(error);
      const { status, body } = toRosaErrorResponse(error);
      return jsonResponse(status, body);
    }
  }

  return attachAdapters({ basePath, handleRequest });
}
