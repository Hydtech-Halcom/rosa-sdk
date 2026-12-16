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
  if (status === 409) return "CONFIRMATION_REQUIRED";
  return "INTERNAL_ERROR";
}

function backendError(status: number, payload: unknown): RosaError {
  const message =
    isRecord(payload) && typeof payload.message === "string"
      ? payload.message
      : `Backend request failed with HTTP ${status}`;
  return new RosaError(message, backendCode(status), status);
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
        /:([A-Za-z_][A-Za-z0-9_]*)/g,
        encodeURIComponent(query.id),
      );
    } else {
      if (query.id !== undefined) params.set("id", query.id);
      if (query.q !== undefined) params.set("q", query.q);
      params.set("page", String(query.page));
      params.set("pageSize", String(query.pageSize));
    }
    const url = new URL(endpoint(path));
    for (const [name, value] of params) url.searchParams.set(name, value);
    const payload = await requestJson(url.toString(), {
      method: "GET",
      headers: headers(false),
    });
    return normalizePayload(payload);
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
      const consumed = new Set<string>(["action", "target", "confirmed"]);
      const path = action.path.replace(
        /:([A-Za-z_][A-Za-z0-9_]*)/g,
        (_match, key: string) => {
          const value = payload[key];
          if (value === undefined || value === null || value === "") {
            throw RosaError.badRequest(`Missing path parameter: ${key}`);
          }
          consumed.add(key);
          return encodeURIComponent(String(value));
        },
      );
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(payload)) {
        if (!consumed.has(key)) body[key] = value;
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
