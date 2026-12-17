import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRosaConnector } from "./core";
import { RosaError } from "./errors";
import type {
  RosaActionDefinition,
  RosaApiKey,
  RosaConnector,
  RosaTableDefinition,
  RosaTablePage,
} from "./types";

export type RosaManifestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type RosaManifestActionMethod = Exclude<RosaManifestMethod, "GET">;

export interface RosaManifestTable {
  name: string;
  description: string;
  path: string;
  itemPath?: string;
  columns?: string[];
}

export interface RosaManifestAction {
  name: string;
  target: string;
  label: string;
  description: string;
  method: RosaManifestActionMethod;
  path: string;
  requiresConfirmation?: boolean;
}

export interface RosaManifest {
  systemName: string;
  systemDescription: string;
  monitoredAssets?: string[];
  tables: RosaManifestTable[];
  actions: RosaManifestAction[];
}

export interface RosaManifestOptions {
  baseUrl: string;
  apiKey: RosaApiKey;
  internalToken?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export interface RosaProjectMetadata {
  detectedPort?: number;
  detectedInternalToken?: string;
  entrypointFile?: string;
  moduleType?: "esm" | "cjs";
  expressVarName?: string;
}

export interface RosaScanResult extends RosaManifest, RosaProjectMetadata {}

function loadDotEnvIfNeeded(cwd: string = process.cwd()): void {
  if (
    process.env.ROSA_API_KEY &&
    process.env.APP_INTERNAL_TOKEN &&
    process.env.APP_BASE_URL
  ) {
    return;
  }
  const path = join(cwd, ".env");
  if (!existsSync(path)) return;

  const loader = (
    process as NodeJS.Process & { loadEnvFile?: (path?: string) => void }
  ).loadEnvFile;
  if (typeof loader === "function") {
    try {
      loader.call(process, path);
      return;
    } catch {
      // Fall back to the lightweight parser below.
    }
  }

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function totalOf(value: Record<string, unknown>): number | undefined {
  if (typeof value.total === "number" && Number.isFinite(value.total)) {
    return value.total;
  }
  if (isRecord(value.meta)) {
    if (typeof value.meta.total === "number" && Number.isFinite(value.meta.total)) {
      return value.meta.total;
    }
    if (
      isRecord(value.meta.pagination) &&
      typeof value.meta.pagination.total === "number" &&
      Number.isFinite(value.meta.pagination.total)
    ) {
      return value.meta.pagination.total;
    }
  }
  if (
    isRecord(value.pagination) &&
    typeof value.pagination.total === "number" &&
    Number.isFinite(value.pagination.total)
  ) {
    return value.pagination.total;
  }
  return undefined;
}

function normalizePayload(payload: unknown): RosaTablePage {
  if (Array.isArray(payload)) {
    const rows = payload.filter(isRecord);
    return { rows, total: rows.length };
  }
  if (!isRecord(payload)) return { rows: [], total: 0 };

  for (const key of ["data", "items", "rows", "results"]) {
    const value = payload[key];
    if (Array.isArray(value)) {
      const rows = value.filter(isRecord);
      return { rows, total: totalOf(payload) ?? rows.length };
    }
    if (isRecord(value)) {
      const nested = normalizePayload(value);
      return { rows: nested.rows, total: totalOf(payload) ?? nested.total };
    }
  }
  return { rows: [payload], total: 1 };
}

function backendCode(status: number): string {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 405) return "BAD_REQUEST";
  if (status === 409) return "CONFIRMATION_REQUIRED";
  if (status === 422) return "BAD_REQUEST";
  return "INTERNAL_ERROR";
}

function formatDetail(detail: unknown): string {
  if (typeof detail === "string") return detail.trim();
  if (Array.isArray(detail)) {
    const parts: string[] = [];
    for (const item of detail) {
      if (typeof item === "string") {
        const text = item.trim();
        if (text) parts.push(text);
        continue;
      }
      if (isRecord(item)) {
        const message =
          typeof item.msg === "string"
            ? item.msg
            : typeof item.message === "string"
              ? item.message
              : "";
        if (message.trim()) {
          const location = Array.isArray(item.loc)
            ? item.loc.map(String).join(".")
            : typeof item.loc === "string"
              ? item.loc
              : "";
          parts.push(location ? `${location}: ${message}` : message);
        } else {
          const serialized = JSON.stringify(item);
          if (serialized) parts.push(serialized);
        }
        continue;
      }
      if (item !== null && item !== undefined) parts.push(String(item));
    }
    return parts.join("; ");
  }
  if (isRecord(detail)) {
    const message =
      typeof detail.msg === "string"
        ? detail.msg
        : typeof detail.message === "string"
          ? detail.message
          : "";
    if (message.trim()) return message;
    const serialized = JSON.stringify(detail);
    return serialized === "{}" ? "" : serialized;
  }
  return "";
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

function hasValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function resolvePathValue(
  payload: Record<string, unknown>,
  key: string,
): { value: unknown; sourceKey?: string } | null {
  const candidates = [key];
  if (key !== "id" && key.endsWith("_id")) {
    candidates.push(`${key.slice(0, -3)}Id`);
  }
  candidates.push("id");
  for (const candidate of candidates) {
    if (hasValue(payload[candidate])) {
      return { value: payload[candidate], sourceKey: candidate };
    }
    for (const containerName of ["payload", "data", "params"]) {
      const container = payload[containerName];
      if (isRecord(container) && hasValue(container[candidate])) {
        return { value: container[candidate] };
      }
    }
  }
  return null;
}

function backendError(status: number, payload: unknown): RosaError {
  let message = `Backend request failed with HTTP ${status}`;
  if (isRecord(payload)) {
    for (const candidate of [payload.message, payload.detail]) {
      const formatted = formatDetail(candidate);
      if (formatted) {
        message = formatted;
        break;
      }
    }
  }
  const normalizedStatus = status === 422 ? 400 : status;
  return new RosaError(
    message,
    backendCode(status),
    normalizedStatus,
    status,
  );
}

export function createRosaFromManifest(
  manifest: RosaManifest,
  options: RosaManifestOptions,
): RosaConnector {
  loadDotEnvIfNeeded();
  const baseUrl = (
    options.baseUrl.trim() ||
    process.env.APP_BASE_URL ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
  const apiKey =
    typeof options.apiKey === "string" && options.apiKey.length === 0
      ? (process.env.ROSA_API_KEY ?? "")
      : options.apiKey;
  const internalToken =
    options.internalToken || process.env.APP_INTERNAL_TOKEN || undefined;
  const fetchImpl = options.fetchImpl ?? fetch;

  function endpoint(path: string): string {
    return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  }

  function headers(hasBody: boolean): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      result[name] = value;
    }
    const has = (name: string) =>
      Object.keys(result).some((key) => key.toLowerCase() === name);
    if (hasBody && !has("content-type")) {
      result["content-type"] = "application/json";
    }
    if (internalToken && !has("authorization")) {
      result.Authorization = `Bearer ${internalToken}`;
    }
    return result;
  }

  async function requestJson(url: string, init: RequestInit): Promise<unknown> {
    const response = await fetchImpl(url, init);
    const text = await response.text();
    let payload: unknown;
    if (text.trim()) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw RosaError.internal("Backend returned invalid JSON");
      }
    }
    if (!response.ok) throw backendError(response.status, payload);
    return payload;
  }

  async function readTable(
    table: RosaManifestTable,
    query: { q?: string; id?: string; page: number; pageSize: number },
  ): Promise<RosaTablePage> {
    let path = table.path;
    const params = new URLSearchParams();
    if (query.id !== undefined && table.itemPath) {
      path = table.itemPath.replace(
        /\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*)/g,
        () => encodeURIComponent(query.id ?? ""),
      );
    } else {
      if (query.id !== undefined) params.set("id", query.id);
      if (query.q !== undefined) params.set("q", query.q);
      params.set("page", String(query.page));
      params.set("pageSize", String(query.pageSize));
    }
    const url = new URL(endpoint(path));
    for (const [name, value] of params) url.searchParams.set(name, value);
    let payload: unknown;
    try {
      payload = await requestJson(url.toString(), {
        method: "GET",
        headers: headers(false),
      });
    } catch (error) {
      if (
        query.id !== undefined &&
        error instanceof RosaError &&
        error.upstreamStatus === 422
      ) {
        throw RosaError.notFound("Entry not found");
      }
      throw error;
    }
    const page = normalizePayload(payload);
    if (query.id !== undefined) return page;

    let rows = page.rows;
    let total = page.total;
    const fields = searchFields(rows, table.columns);
    let localSearch = false;
    const q = query.q;
    if (q !== undefined && fields.length > 0) {
      const flags = rows.map((row) => matchesQuery(row, q, fields));
      if (flags.some((matched) => !matched)) {
        rows = rows.filter((_, index) => flags[index] === true);
        total = rows.length;
        localSearch = true;
      }
    }
    if (localSearch) {
      const start = (query.page - 1) * query.pageSize;
      rows = rows.slice(start, start + query.pageSize);
    } else if (rows.length > query.pageSize) {
      total = rows.length;
      const start = (query.page - 1) * query.pageSize;
      rows = rows.slice(start, start + query.pageSize);
    }
    return { rows, total };
  }

  const tables: RosaTableDefinition[] = manifest.tables.map((table) => {
    const definition: RosaTableDefinition = {
      name: table.name,
      description: table.description,
      ...(table.columns === undefined ? {} : { columns: [...table.columns] }),
      query: async (query) => {
        const page = await readTable(table, query);
        if (
          (definition.columns === undefined || definition.columns.length === 0) &&
          page.rows[0]
        ) {
          definition.columns = Object.keys(page.rows[0]);
        }
        return page;
      },
    };
    return definition;
  });

  const actions: RosaActionDefinition[] = manifest.actions.map((action) => ({
    name: action.name,
    target: action.target,
    label: action.label,
    description: action.description,
    ...(action.requiresConfirmation === true
      ? { requiresConfirmation: true }
      : {}),
    handler: async (payload) => {
      const consumed = new Set<string>(["action", "target"]);
      const missing: string[] = [];
      const path = action.path.replace(
        /\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*)/g,
        (_match, braced: string | undefined, colon: string | undefined) => {
          const key = braced ?? colon ?? "";
          const resolved = resolvePathValue(payload, key);
          if (resolved === null) {
            missing.push(key);
            return "";
          }
          if (resolved.sourceKey !== undefined) consumed.add(resolved.sourceKey);
          return encodeURIComponent(String(resolved.value));
        },
      );
      if (missing.length > 0) {
        throw RosaError.badRequest(`Missing path parameter: ${missing[0]}`);
      }
      const body: Record<string, unknown> = {};
      if (isRecord(payload.data)) {
        for (const [key, value] of Object.entries(payload.data)) {
          if (
            key === "action" ||
            key === "target" ||
            consumed.has(key)
          ) {
            continue;
          }
          body[key] = value;
        }
      }
      for (const [key, value] of Object.entries(payload)) {
        if (consumed.has(key) || key === "data") continue;
        body[key] = value;
      }
      const hasBody = action.method !== "DELETE";
      return requestJson(endpoint(path), {
        method: action.method,
        headers: headers(hasBody),
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
      });
    },
  }));

  return createRosaConnector({
    apiKey,
    systemName: manifest.systemName,
    systemDescription: manifest.systemDescription,
    ...(manifest.monitoredAssets === undefined
      ? {}
      : { monitoredAssets: manifest.monitoredAssets }),
    tables,
    actions,
  });
}
