import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type {
  RosaManifestAction,
  RosaManifestActionMethod,
  RosaManifestMethod,
  RosaManifestTable,
  RosaScanResult,
} from "./manifest";

const SENSITIVE_SEGMENTS = new Set([
  "register",
  "health",
  "rosa",
  "metrics",
  "metric",
  "prometheus",
  "healthz",
  "livez",
  "readyz",
  "ping",
  "status",
  "favicon.ico",
]);

const SENSITIVE_PREFIXES = [
  "webhook",
  "callback",
  "auth",
  "login",
  "logout",
  "oauth",
  "sso",
  "token",
  "password",
  "reset-password",
];

const DESTRUCTIVE =
  /(?:delete|remove|destroy|reset|cancel|shutdown)/i;

const API_METHODS = ["get", "post", "put", "patch", "delete"] as const;

const EXPRESS_ENTRY_FILES = [
  "src/server.mjs",
  "server.mjs",
  "src/app.mjs",
  "app.mjs",
  "src/server.js",
  "server.js",
  "src/app.js",
  "app.js",
  "src/server.ts",
  "server.ts",
  "src/index.ts",
  "index.ts",
  "src/server.cjs",
  "server.cjs",
  "src/app.cjs",
  "app.cjs",
  "src/index.mjs",
  "index.mjs",
  "src/index.js",
  "index.js",
  "src/index.cjs",
  "index.cjs",
];

const JAVASCRIPT_EXTENSIONS = new Set([".js", ".ts", ".mjs", ".cjs"]);

const TOKEN_ENV_NAMES = [
  "APP_INTERNAL_TOKEN",
  "INTERNAL_TOKEN",
  "API_TOKEN",
  "AUTH_TOKEN",
  "ACCESS_TOKEN",
  "BEARER_TOKEN",
  "SERVICE_TOKEN",
];

type EndpointSource = 0 | 1 | 2 | 3;

interface ScannedEndpoint {
  method: RosaManifestMethod;
  path: string;
  description: string;
  columns: string[];
  source: EndpointSource;
}

interface PrismaModel {
  name: string;
  columns: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePath(value: string): string {
  let path = value.trim();
  if (!path.startsWith("/")) path = `/${path}`;
  path = path.replace(/\/+/g, "/");
  path = path.replace(/\{([^}]+)\}/g, ":$1");
  path = path.replace(/\[([^\]]+)\]/g, ":$1");
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function joinPath(prefix: string, path: string): string {
  if (!path || path === "/") return normalizePath(prefix);
  return normalizePath(
    `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`,
  );
}

function isSensitive(path: string): boolean {
  return normalizePath(path)
    .split("/")
    .filter(Boolean)
    .some((segment) => {
      const value = segment.toLowerCase();
      return (
        SENSITIVE_SEGMENTS.has(value) ||
        SENSITIVE_PREFIXES.some((prefix) => value.startsWith(prefix))
      );
    });
}

function isParam(segment: string | undefined): boolean {
  return segment !== undefined && segment.startsWith(":");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function walkFiles(directory: string, extensions: Set<string>): string[] {
  if (!existsSync(directory)) return [];
  const files: string[] = [];

  function walk(current: string, depth: number): void {
    if (depth > 8) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path, depth + 1);
      } else if (entry.isFile() && extensions.has(extname(entry.name))) {
        files.push(path);
      }
    }
  }

  walk(directory, 0);
  return files.sort();
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function expressEntrypoints(cwd: string): string[] {
  return unique(
    EXPRESS_ENTRY_FILES.map((file) => join(cwd, file)).filter((file) =>
      existsSync(file),
    ),
  );
}

function projectEnv(cwd: string): Map<string, string> {
  const values = new Map<string, string>();
  const content = readText(join(cwd, ".env"));
  if (!content) return values;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values.set(key, value);
  }
  return values;
}

function validPort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function detectPort(
  env: Map<string, string>,
  source: string | undefined,
): number | undefined {
  const fromEnv = validPort(env.get("PORT"));
  if (fromEnv) return fromEnv;
  if (!source) return undefined;
  const patterns = [
    /\.listen\s*\(\s*(\d{2,5})\b/,
    /process\.env\.PORT\s*(?:\|\||\?\?)\s*(\d{2,5})\b/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    const port = validPort(match?.[1]);
    if (port) return port;
  }
  return undefined;
}

function detectExpressVar(source: string): string | undefined {
  const patterns = [
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*express\s*\(/,
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\(\s*["']express["']\s*\)\s*\(/,
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\(\s*["']express["']\s*\)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    if (match?.[1]) return match[1];
  }
  return /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*listen\s*\(/.exec(source)?.[1];
}

function detectInternalToken(
  cwd: string,
  env: Map<string, string>,
  entrypoint: string | undefined,
): string | undefined {
  for (const name of TOKEN_ENV_NAMES) {
    const value = env.get(name)?.trim();
    if (value) return value;
  }

  const files = unique([
    ...walkFiles(join(cwd, "src", "middleware"), JAVASCRIPT_EXTENSIONS),
    ...walkFiles(join(cwd, "middleware"), JAVASCRIPT_EXTENSIONS),
    ...walkFiles(join(cwd, "src", "auth"), JAVASCRIPT_EXTENSIONS),
    ...walkFiles(join(cwd, "auth"), JAVASCRIPT_EXTENSIONS),
    ...(entrypoint ? [entrypoint] : []),
  ]);

  for (const file of files) {
    const raw = readText(file);
    if (!raw) continue;
    const source = stripJsComments(raw);
    const tokenConst =
      /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*TOKEN[A-Za-z0-9_$]*)\s*=\s*(['"`])([^'"`\r\n]{6,})\2/gi;
    for (const match of source.matchAll(tokenConst)) {
      if (match[3]?.trim()) return match[3].trim();
    }
    const bearer =
      /["'`]Bearer\s+([A-Za-z0-9._~+/=-]{6,})["'`]/i.exec(source);
    if (bearer?.[1]) return bearer[1];
  }
  return undefined;
}

function detectProjectMetadata(
  cwd: string,
  packageType: string | undefined,
): {
  detectedPort?: number;
  detectedInternalToken?: string;
  entrypointFile?: string;
  moduleType: "esm" | "cjs";
  expressVarName?: string;
} {
  const env = projectEnv(cwd);
  let entrypoint: string | undefined;
  let entrypointSource: string | undefined;
  for (const candidate of expressEntrypoints(cwd)) {
    const raw = readText(candidate);
    if (!raw) continue;
    const source = stripJsComments(raw);
    if (/\bexpress\b/.test(source) || /\.listen\s*\(/.test(source)) {
      entrypoint = candidate;
      entrypointSource = source;
      break;
    }
  }

  const extension = entrypoint ? extname(entrypoint).toLowerCase() : "";
  const moduleType: "esm" | "cjs" =
    extension === ".mjs" || extension === ".mts"
      ? "esm"
      : extension === ".cjs" || extension === ".cts"
        ? "cjs"
        : packageType === "module"
          ? "esm"
          : "cjs";
  const detectedPort = detectPort(env, entrypointSource);
  const detectedInternalToken = detectInternalToken(cwd, env, entrypoint);
  const expressVarName = entrypointSource
    ? detectExpressVar(entrypointSource)
    : undefined;

  return {
    ...(detectedPort === undefined ? {} : { detectedPort }),
    ...(detectedInternalToken === undefined
      ? {}
      : { detectedInternalToken }),
    ...(entrypoint === undefined
      ? {}
      : {
          entrypointFile: relative(cwd, entrypoint).split(sep).join("/"),
        }),
    moduleType,
    ...(expressVarName === undefined ? {} : { expressVarName }),
  };
}

function resolveSchema(
  document: Record<string, unknown>,
  schema: unknown,
  depth = 0,
): unknown {
  if (depth > 8 || !isRecord(schema)) return schema;
  if (typeof schema.$ref !== "string") return schema;
  const parts = schema.$ref.replace(/^#\//, "").split("/");
  let current: unknown = document;
  for (const part of parts) {
    if (!isRecord(current)) return undefined;
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    current = current[key];
  }
  return resolveSchema(document, current, depth + 1);
}

function columnsFromSchema(
  document: Record<string, unknown>,
  schema: unknown,
  depth = 0,
): string[] {
  if (depth > 8) return [];
  const resolved = resolveSchema(document, schema, depth);
  if (!isRecord(resolved)) return [];

  if (resolved.type === "array" || resolved.items !== undefined) {
    return columnsFromSchema(document, resolved.items, depth + 1);
  }

  if (Array.isArray(resolved.allOf)) {
    return unique(
      resolved.allOf.flatMap((part) =>
        columnsFromSchema(document, part, depth + 1),
      ),
    );
  }

  if (isRecord(resolved.properties)) {
    const properties = resolved.properties;
    for (const key of ["data", "items", "rows", "results"]) {
      if (properties[key] !== undefined) {
        const columns = columnsFromSchema(document, properties[key], depth + 1);
        if (columns.length > 0) return columns;
      }
    }
    return Object.keys(properties).filter((key) => !key.startsWith("@"));
  }

  return [];
}

function responseColumns(
  document: Record<string, unknown>,
  operation: Record<string, unknown>,
): string[] {
  if (!isRecord(operation.responses)) return [];
  const responses = operation.responses;
  const keys = Object.keys(responses);
  const success = [200, 201, 202, 204]
    .map(String)
    .find((key) => responses[key] !== undefined);
  const fallback = keys.find((key) => /^2\d\d$/.test(key));
  const selected = success ?? fallback;
  if (!selected || !isRecord(responses[selected])) return [];
  const response = responses[selected];
  const content = isRecord(response.content) ? response.content : undefined;
  const json = content?.["application/json"];
  const schema = isRecord(json)
    ? json.schema
    : response.schema;
  return columnsFromSchema(document, schema);
}

function scanOpenApi(cwd: string): ScannedEndpoint[] {
  const endpoints: ScannedEndpoint[] = [];
  for (const name of ["openapi.json", "swagger.json"]) {
    const raw = readText(join(cwd, name));
    if (!raw) continue;
    let document: unknown;
    try {
      document = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(document) || !isRecord(document.paths)) continue;
    for (const [rawPath, value] of Object.entries(document.paths)) {
      if (!isRecord(value)) continue;
      const path = normalizePath(rawPath);
      if (isSensitive(path)) continue;
      for (const method of API_METHODS) {
        const operation = value[method];
        if (!isRecord(operation)) continue;
        const description =
          (typeof operation.summary === "string" && operation.summary) ||
          (typeof operation.description === "string" && operation.description) ||
          `${method.toUpperCase()} ${path}`;
        endpoints.push({
          method: method.toUpperCase() as RosaManifestMethod,
          path,
          description,
          columns: responseColumns(document, operation),
          source: 0,
        });
      }
    }
  }
  return endpoints;
}

function pluralize(value: string): string {
  if (/[^aeiou]y$/i.test(value)) return `${value.slice(0, -1)}ies`;
  if (/(?:s|x|z|ch|sh)$/i.test(value)) return `${value}es`;
  return `${value}s`;
}

function scanPrisma(cwd: string): PrismaModel[] {
  const raw = readText(join(cwd, "prisma", "schema.prisma"));
  if (!raw) return [];
  const scalars = new Set([
    "String",
    "Int",
    "BigInt",
    "Float",
    "Decimal",
    "Boolean",
    "DateTime",
    "Json",
    "Bytes",
  ]);
  const models: PrismaModel[] = [];
  const modelPattern = /\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}]*)\}/g;
  for (const match of raw.matchAll(modelPattern)) {
    const name = match[1];
    const body = match[2];
    if (name === undefined || body === undefined) continue;
    const columns: string[] = [];
    for (const sourceLine of body.split(/\r?\n/)) {
      const line = sourceLine.replace(/\/\/.*$/, "").trim();
      if (!line || line.startsWith("@@") || line.startsWith("@")) continue;
      const field = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        line,
      );
      if (!field || field[1] === undefined || field[2] === undefined) continue;
      if (scalars.has(field[2])) columns.push(field[1]);
    }
    models.push({ name, columns });
  }
  return models;
}

function nextMethods(source: string): RosaManifestMethod[] {
  const methods: RosaManifestMethod[] = [];
  const direct =
    /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE)\b/g;
  for (const match of source.matchAll(direct)) {
    if (match[1]) methods.push(match[1] as RosaManifestMethod);
  }
  const exported = /\bexport\s*\{([^}]*)\}/g;
  for (const match of source.matchAll(exported)) {
    const body = match[1];
    if (!body) continue;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (new RegExp(`\\b${method}\\b`).test(body)) {
        methods.push(method as RosaManifestMethod);
      }
    }
  }
  return [...new Set(methods)];
}

function scanNext(cwd: string): ScannedEndpoint[] {
  const endpoints: ScannedEndpoint[] = [];
  const groups = [
    { directory: join(cwd, "src", "app", "api"), kind: "app" },
    { directory: join(cwd, "app", "api"), kind: "app" },
    { directory: join(cwd, "src", "pages", "api"), kind: "pages" },
    { directory: join(cwd, "pages", "api"), kind: "pages" },
  ] as const;

  for (const group of groups) {
    const extensions =
      group.kind === "app"
        ? new Set([".ts", ".js", ".mjs"])
        : new Set([".ts", ".js"]);
    for (const file of walkFiles(group.directory, extensions)) {
      let route = relative(group.directory, file).split(sep).join("/");
      if (group.kind === "app") {
        if (!/(?:^|\/)route\.(?:ts|js|mjs)$/.test(route)) continue;
        route = route.replace(/(?:^|\/)route\.(?:ts|js|mjs)$/, "");
      } else {
        route = route.replace(/\.(?:ts|js)$/, "");
        route = route.replace(/(?:^|\/)index$/, "");
      }
      const path = normalizePath(`/api/${route}`);
      if (isSensitive(path)) continue;
      const source = readText(file);
      if (!source) continue;
      for (const method of nextMethods(source)) {
        endpoints.push({
          method,
          path,
          description: `${method} ${path}`,
          columns: [],
          source: 1,
        });
      }
    }
  }
  return endpoints;
}

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function resolveLocalImport(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(file), specifier);
  const withoutExtension = base.replace(/\.(?:ts|js|mjs|cjs)$/, "");
  const candidates = [
    base,
    `${withoutExtension}.ts`,
    `${withoutExtension}.js`,
    `${withoutExtension}.mjs`,
    `${withoutExtension}.cjs`,
    join(withoutExtension, "index.ts"),
    join(withoutExtension, "index.js"),
    join(withoutExtension, "index.mjs"),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function importMap(source: string, file: string): Map<string, string> {
  const imports = new Map<string, string>();
  const defaults =
    /\bimport\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:,\s*\{[^}]*\})?\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(defaults)) {
    const local = match[1];
    const specifier = match[2];
    if (!local || !specifier) continue;
    const resolved = resolveLocalImport(file, specifier);
    if (resolved) imports.set(local, resolved);
  }
  const named =
    /\bimport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(named)) {
    const body = match[1];
    const specifier = match[2];
    if (!body || !specifier) continue;
    const resolved = resolveLocalImport(file, specifier);
    if (!resolved) continue;
    for (const entry of body.split(",")) {
      const cleaned = entry.replace(/^\s*type\s+/, "").trim();
      const parts = cleaned.split(/\s+as\s+/);
      const local = parts[1] ?? parts[0];
      if (local) imports.set(local.trim(), resolved);
    }
  }
  const required =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(required)) {
    const local = match[1];
    const specifier = match[2];
    if (!local || !specifier) continue;
    const resolved = resolveLocalImport(file, specifier);
    if (resolved) imports.set(local, resolved);
  }
  return imports;
}

interface ExpressFile {
  routes: Array<{
    receiver: string;
    method: RosaManifestActionMethod | "GET";
    path: string;
  }>;
  imports: Map<string, string>;
  mounts: Array<{ parent: string; prefix: string; target: string }>;
  defaultExport?: string;
}

function fileStem(file: string): string {
  const name = file.split(/[\\/]/).pop() ?? file;
  return name.replace(/\.[^.]+$/, "");
}

function kebab(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function defaultExportName(source: string): string | undefined {
  let name: string | undefined;
  const patterns = [
    /\bexport\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
    /\bmodule\.exports\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
    /\bexports\.default\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g,
    /\bexport\s*\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+default\s*\}/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) name = match[1];
    }
  }
  return name;
}

function primaryReceiver(entry: ExpressFile): string | undefined {
  if (entry.defaultExport) return entry.defaultExport;
  const receivers = new Set<string>();
  for (const route of entry.routes) receivers.add(route.receiver);
  for (const mount of entry.mounts) receivers.add(mount.parent);
  if (receivers.has("router")) return "router";
  if (receivers.size === 1) return [...receivers][0];
  return undefined;
}

function fallbackRoutePath(file: string, routePath: string): string {
  if (routePath.startsWith("/api")) return normalizePath(routePath);
  const base = `/api/${kebab(fileStem(file)) || "records"}`;
  return routePath === "/" || routePath === ""
    ? normalizePath(base)
    : joinPath(base, routePath);
}

function scanExpress(cwd: string): ScannedEndpoint[] {
  const extensions = new Set([".js", ".ts", ".mjs", ".cjs"]);
  const directories = [
    join(cwd, "routes"),
    join(cwd, "src", "routes"),
    join(cwd, "src", "controllers"),
  ];
  const entries = expressEntrypoints(cwd);
  const files = unique([
    ...directories.flatMap((directory) => walkFiles(directory, extensions)),
    ...entries,
  ]);
  const entrypoints = new Set(entries);

  const data = new Map<string, ExpressFile>();
  for (const file of files) {
    const source = readText(file);
    if (!source) continue;
    const clean = stripJsComments(source);
    const routes: ExpressFile["routes"] = [];
    const routePattern =
      /\b(app|router|server|api|[A-Za-z_$][A-Za-z0-9_$]*Router)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(['"`])([^'"`]+)\3/g;
    for (const match of clean.matchAll(routePattern)) {
      const receiver = match[1];
      const method = match[2];
      const path = match[4];
      if (!receiver || !method || !path) continue;
      routes.push({
        receiver,
        method: method.toUpperCase() as ExpressFile["routes"][number]["method"],
        path: normalizePath(path),
      });
    }
    const mounts: ExpressFile["mounts"] = [];
    const mountPattern =
      /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\.use\s*\(\s*(['"`])([^'"`]+)\2\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*)/g;
    for (const match of clean.matchAll(mountPattern)) {
      const parent = match[1];
      const prefix = match[3];
      const target = match[4];
      if (!parent || !prefix || !target) continue;
      mounts.push({ parent, prefix: normalizePath(prefix), target });
    }
    const exported = defaultExportName(clean);
    data.set(file, {
      routes,
      imports: importMap(clean, file),
      mounts,
      ...(exported === undefined ? {} : { defaultExport: exported }),
    });
  }

  const nodeId = (file: string, receiver: string): string =>
    `${file}\0${receiver}`;
  const known = new Set<string>();
  const edges = new Map<string, Array<{ to: string; prefix: string }>>();

  for (const [file, entry] of data) {
    for (const route of entry.routes) known.add(nodeId(file, route.receiver));
    for (const mount of entry.mounts) {
      known.add(nodeId(file, mount.parent));
      const imported = entry.imports.get(mount.target);
      let to: string;
      if (imported && data.has(imported)) {
        const importedEntry = data.get(imported);
        const receiver = importedEntry
          ? primaryReceiver(importedEntry)
          : undefined;
        to = nodeId(imported, receiver ?? "*");
      } else {
        to = nodeId(file, mount.target);
      }
      known.add(to);
      const outgoing = edges.get(nodeId(file, mount.parent)) ?? [];
      if (
        !outgoing.some(
          (edge) => edge.to === to && edge.prefix === mount.prefix,
        )
      ) {
        outgoing.push({ to, prefix: mount.prefix });
      }
      edges.set(nodeId(file, mount.parent), outgoing);
    }
  }

  const incoming = new Set<string>();
  for (const outgoing of edges.values()) {
    for (const edge of outgoing) incoming.add(edge.to);
  }

  const prefixes = new Map<string, Set<string>>();
  const queue: Array<{ node: string; prefix: string; depth: number }> = [];
  for (const node of known) {
    if (incoming.has(node)) continue;
    const file = node.slice(0, node.indexOf("\0"));
    if (!entrypoints.has(file)) continue;
    queue.push({ node, prefix: "", depth: 0 });
  }
  const maxDepth = Math.max(known.size, 1);
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    if (!current || current.depth > maxDepth) continue;
    const currentPrefixes = prefixes.get(current.node) ?? new Set<string>();
    if (currentPrefixes.has(current.prefix)) continue;
    currentPrefixes.add(current.prefix);
    prefixes.set(current.node, currentPrefixes);
    for (const edge of edges.get(current.node) ?? []) {
      const prefix = current.prefix
        ? joinPath(current.prefix, edge.prefix)
        : edge.prefix;
      queue.push({ node: edge.to, prefix, depth: current.depth + 1 });
    }
  }

  const endpoints: ScannedEndpoint[] = [];
  for (const [file, entry] of data) {
    for (const route of entry.routes) {
      if (isSensitive(route.path)) continue;
      const node = nodeId(file, route.receiver);
      const mounted = prefixes.get(node) ?? prefixes.get(nodeId(file, "*"));
      const fullPrefixes = mounted ? [...mounted] : [];
      if (fullPrefixes.length === 0) {
        const path = fallbackRoutePath(file, route.path);
        if (isSensitive(path)) continue;
        endpoints.push({
          method: route.method,
          path,
          description: `${route.method} ${path}`,
          columns: [],
          source: 2,
        });
        continue;
      }
      for (const prefix of fullPrefixes) {
        const path = prefix ? joinPath(prefix, route.path) : route.path;
        if (isSensitive(path)) continue;
        endpoints.push({
          method: route.method,
          path,
          description: `${route.method} ${path}`,
          columns: [],
          source: 2,
        });
      }
    }
  }
  return endpoints;
}

function findMatchingBrace(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function scanLaravelBlock(
  source: string,
  prefix: string,
): ScannedEndpoint[] {
  const endpoints: ScannedEndpoint[] = [];
  const spans: Array<{ start: number; end: number }> = [];
  const prefixPattern =
    /Route::prefix\s*\(\s*(['"])([^'"]*)\1\s*\)\s*->\s*group\s*\(\s*function\s*\([^)]*\)\s*\{/g;
  for (const match of source.matchAll(prefixPattern)) {
    const value = match[2];
    const start = match.index;
    const open = source.indexOf("{", start);
    if (value === undefined || start === undefined || open === -1) continue;
    const close = findMatchingBrace(source, open);
    if (close === -1) continue;
    spans.push({ start, end: close + 1 });
    endpoints.push(
      ...scanLaravelBlock(
        source.slice(open + 1, close),
        joinPath(prefix, value),
      ),
    );
  }

  let masked = source;
  for (const span of spans) {
    masked =
      masked.slice(0, span.start) +
      " ".repeat(span.end - span.start) +
      masked.slice(span.end);
  }

  const add = (
    method: RosaManifestMethod,
    path: string,
    description: string,
  ): void => {
    const normalized = joinPath(prefix, path);
    if (isSensitive(normalized)) return;
    endpoints.push({
      method,
      path: normalized,
      description,
      columns: [],
      source: 3,
    });
  };

  const routePattern =
    /\bRoute::(get|post|put|patch|delete)\s*\(\s*(['"])([^'"]*)\2/g;
  for (const match of masked.matchAll(routePattern)) {
    const method = match[1];
    const path = match[3];
    if (!method || path === undefined) continue;
    const upper = method.toUpperCase() as RosaManifestMethod;
    add(upper, path, `${upper} ${joinPath(prefix, path)}`);
  }

  const resourcePattern =
    /\bRoute::apiResource\s*\(\s*(['"])([^'"]*)\1/g;
  for (const match of masked.matchAll(resourcePattern)) {
    const resource = match[2];
    if (resource === undefined) continue;
    const base = joinPath(prefix, resource);
    const item = joinPath(resource, ":id");
    add("GET", resource, `GET ${base}`);
    add("POST", resource, `POST ${base}`);
    add("GET", item, `GET ${joinPath(prefix, item)}`);
    add("PUT", item, `PUT ${joinPath(prefix, item)}`);
    add("PATCH", item, `PATCH ${joinPath(prefix, item)}`);
    add("DELETE", item, `DELETE ${joinPath(prefix, item)}`);
  }
  return endpoints;
}

function scanLaravel(cwd: string): ScannedEndpoint[] {
  const source = readText(join(cwd, "routes", "api.php"));
  if (!source) return [];
  const clean = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/#.*$/gm, "");
  return scanLaravelBlock(clean, "/api");
}

function tableNameFromSegments(segments: string[]): string {
  const clean = segments.filter(
    (segment) =>
      segment &&
      !isParam(segment) &&
      !/^v\d+$/i.test(segment) &&
      segment.toLowerCase() !== "api",
  );
  const last = clean[clean.length - 1] ?? "records";
  return (
    last
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "records"
  );
}

function tableName(path: string): string {
  return tableNameFromSegments(normalizePath(path).split("/"));
}

function titleCase(value: string): string {
  return value
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function actionParts(
  path: string,
  method: RosaManifestActionMethod,
): { target: string; name: string } {
  const segments = normalizePath(path).split("/").filter(Boolean);
  const param = segments.findIndex((segment) => isParam(segment));
  const targetSegments = param === -1 ? segments : segments.slice(0, param);
  const trailing = param === -1 ? [] : segments.slice(param + 1);
  const target = tableNameFromSegments(targetSegments);
  if (trailing.length > 0) {
    return { target, name: tableNameFromSegments(trailing) };
  }
  if (method === "DELETE") return { target, name: "delete" };
  if (method === "POST") return { target, name: "create" };
  return { target, name: "update" };
}

function actionLabel(name: string, target: string): string {
  if (name === "create" || name === "update" || name === "delete") {
    return `${titleCase(name)} ${titleCase(target)}`;
  }
  return titleCase(name);
}

function readPackageMeta(cwd: string): {
  name?: string;
  description?: string;
  type?: string;
} {
  const raw = readText(join(cwd, "package.json"));
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return {};
    return {
      ...(typeof value.name === "string" ? { name: value.name } : {}),
      ...(typeof value.description === "string"
        ? { description: value.description }
        : {}),
      ...(typeof value.type === "string" ? { type: value.type } : {}),
    };
  } catch {
    return {};
  }
}

function mergeEndpoints(endpoints: ScannedEndpoint[]): ScannedEndpoint[] {
  const sorted = [...endpoints].sort((a, b) => a.source - b.source);
  const merged = new Map<string, ScannedEndpoint>();
  for (const endpoint of sorted) {
    const key = `${endpoint.method} ${endpoint.path.toLowerCase()}`;
    const current = merged.get(key);
    if (!current) {
      merged.set(key, { ...endpoint, columns: unique(endpoint.columns) });
      continue;
    }
    current.columns = unique([...current.columns, ...endpoint.columns]);
  }
  return [...merged.values()];
}

export function scanProject(cwd: string = process.cwd()): RosaScanResult {
  const mergedEndpoints = mergeEndpoints([
    ...scanOpenApi(cwd),
    ...scanNext(cwd),
    ...scanExpress(cwd),
    ...scanLaravel(cwd),
  ]);
  const hasSpecificGet = mergedEndpoints.some(
    (entry) => entry.method === "GET" && entry.path !== "/",
  );
  const endpoints = hasSpecificGet
    ? mergedEndpoints.filter(
        (entry) => !(entry.method === "GET" && entry.path === "/"),
      )
    : mergedEndpoints;
  const prisma = scanPrisma(cwd);
  const tables = new Map<string, RosaManifestTable>();

  for (const endpoint of endpoints.filter(
    (entry) =>
      entry.method === "GET" && !isParam(endpointLast(entry.path)),
  )) {
    const name = tableName(endpoint.path);
    const current = tables.get(name);
    if (current) {
      current.columns = unique([...(current.columns ?? []), ...endpoint.columns]);
      continue;
    }
    tables.set(name, {
      name,
      description: endpoint.description,
      path: endpoint.path,
      columns: unique(endpoint.columns),
    });
  }

  const items = endpoints.filter(
    (entry) => entry.method === "GET" && isParam(endpointLast(entry.path)),
  );
  for (const table of tables.values()) {
    const item = items.find((entry) => {
      if (!entry.path.startsWith(`${table.path}/`)) return false;
      const rest = entry.path.slice(table.path.length + 1);
      return /^:[^/]+$/.test(rest);
    });
    if (item) table.itemPath = item.path;
    if (table.columns?.length === 0) delete table.columns;
  }

  for (const model of prisma) {
    const singular = model.name.toLowerCase();
    const plural = pluralize(singular);
    const name = [singular, plural].find((candidate) =>
      tables.has(candidate),
    );
    if (name) {
      const table = tables.get(name);
      if (table) {
        table.columns = unique([...(table.columns ?? []), ...model.columns]);
      }
      continue;
    }
    tables.set(plural, {
      name: plural,
      description: `${titleCase(model.name)} records`,
      path: `/api/${plural}`,
      columns: model.columns,
    });
  }

  const actions = new Map<string, RosaManifestAction>();
  for (const endpoint of endpoints) {
    if (endpoint.method === "GET") continue;
    const method = endpoint.method as RosaManifestActionMethod;
    const parts = actionParts(endpoint.path, method);
    const key = `${parts.target}\0${parts.name}`;
    const destructive =
      method === "DELETE" || DESTRUCTIVE.test(parts.name);
    const existing = actions.get(key);
    if (existing) {
      if (
        !existing.path.includes(":") &&
        endpoint.path.includes(":")
      ) {
        existing.path = endpoint.path;
        existing.method = method;
        existing.description = endpoint.description;
      }
      if (destructive) existing.requiresConfirmation = true;
      continue;
    }
    actions.set(key, {
      name: parts.name,
      target: parts.target,
      label: actionLabel(parts.name, parts.target),
      description: endpoint.description,
      method,
      path: endpoint.path,
      ...(destructive ? { requiresConfirmation: true } : {}),
    });
  }

  const packageMeta = readPackageMeta(cwd);
  const tableList = [...tables.values()];
  const actionList = [...actions.values()];
  const metadata = detectProjectMetadata(cwd, packageMeta.type);
  return {
    systemName: packageMeta.name ?? "ROSA Auto-Scan",
    systemDescription:
      packageMeta.description ??
      `Auto-discovered API surface with ${tableList.length} tables and ${actionList.length} actions`,
    ...(tableList.length === 0
      ? {}
      : { monitoredAssets: tableList.map((table) => titleCase(table.name)) }),
    tables: tableList,
    actions: actionList,
    ...metadata,
  };
}

function endpointLast(path: string): string | undefined {
  const segments = normalizePath(path).split("/").filter(Boolean);
  return segments[segments.length - 1];
}
