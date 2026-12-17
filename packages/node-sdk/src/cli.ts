#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { RosaManifest, RosaScanResult } from "./manifest.ts";
import { scanProject } from "./scanner.ts";

type Framework = "next" | "express" | "node";
type TargetFormat = "esm" | "cjs";

const GUIDE_FILE = "ROSA_SDK.md";
const MANIFEST_FILE = "rosa.manifest.json";
const DEFAULT_PORT = 3000;

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  type?: string;
}

export interface InitOptions {
  cwd?: string;
  force?: boolean;
  noPatch?: boolean;
}

export interface InitResult {
  entry: string;
  framework: Framework;
  files: string[];
  skipped: string[];
  apiKey?: string;
  manifest: RosaManifest;
  scan: RosaScanResult;
  mode: "manifest" | "starter";
  envPort: number;
  internalTokenDetected: boolean;
  entrypointFile?: string;
  patchedEntrypoint?: string;
  patchSkipped: boolean;
}

export interface SyncResult {
  file: string;
  manifest: RosaManifest;
  scan: RosaScanResult;
  written: boolean;
}

function displayPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function readPackage(root: string): PackageJson {
  try {
    return JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as PackageJson;
  } catch {
    return {};
  }
}

function dependencies(pkg: PackageJson): Record<string, string> {
  return { ...pkg.dependencies, ...pkg.devDependencies };
}

function detectFramework(pkg: PackageJson): Framework {
  const deps = dependencies(pkg);
  if (deps.next) return "next";
  if (deps.express) return "express";
  return "node";
}

function manifestFromScan(scan: RosaScanResult): RosaManifest {
  return {
    systemName: scan.systemName,
    systemDescription: scan.systemDescription,
    ...(scan.monitoredAssets === undefined
      ? {}
      : { monitoredAssets: [...scan.monitoredAssets] }),
    tables: scan.tables,
    actions: scan.actions,
  };
}

function targetPath(
  root: string,
  framework: Framework,
  pkg: PackageJson,
  scan: RosaScanResult,
): string {
  if (framework === "next") {
    const dir = existsSync(join(root, "src", "app")) ? "src/app" : "app";
    return join(root, dir, "rosa", "route.ts");
  }
  if (framework === "express") {
    const typescript =
      Boolean(dependencies(pkg).typescript) ||
      existsSync(join(root, "tsconfig.json"));
    if (typescript) return join(root, "rosa.ts");
    const entryExtension = scan.entrypointFile
      ? extname(scan.entrypointFile).toLowerCase()
      : "";
    if (scan.moduleType === "cjs" && entryExtension === ".cjs") {
      return join(root, "rosa.cjs");
    }
    return join(root, "rosa.js");
  }
  return join(root, "rosa-server.mjs");
}

function targetFormat(
  framework: Framework,
  target: string,
  moduleType: RosaScanResult["moduleType"],
): TargetFormat {
  if (framework !== "express") return "esm";
  if (target.endsWith(".ts")) return "esm";
  if (target.endsWith(".cjs")) return "cjs";
  return moduleType === "cjs" ? "cjs" : "esm";
}

function starterConfig(): string {
  return `createRosaConnector({
  apiKey: process.env.ROSA_API_KEY ?? "",
  systemName: "My System",
  systemDescription: "Describe your system",
  tables: [],
})`;
}

function starterTemplate(
  framework: Framework,
  format: TargetFormat,
): string {
  if (framework === "next") {
    return `import { createRosaConnector } from "rosa-sdk";

const rosa = ${starterConfig()};

export const { GET, POST } = rosa.fetch();
`;
  }
  if (framework === "express") {
    if (format === "cjs") {
      return `const { createRosaConnector } = require("rosa-sdk");

const rosa = ${starterConfig()};

module.exports = rosa;
module.exports.rosa = rosa;
`;
    }
    return `import { createRosaConnector } from "rosa-sdk";

const rosa = ${starterConfig()};

export { rosa };
export default rosa;
`;
  }
  return `import { createRosaConnector } from "rosa-sdk";
import { createServer } from "node:http";

const rosa = ${starterConfig()};

createServer(rosa.node()).listen(3005, () => {
  console.log("ROSA SDK listening on http://localhost:3005/rosa");
});
`;
}

function manifestEsmPrelude(): string {
  return `import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRosaFromManifest } from "rosa-sdk";

const manifest = JSON.parse(
  readFileSync(join(process.cwd(), "rosa.manifest.json"), "utf8"),
);

const rosa = createRosaFromManifest(manifest, {
  apiKey: process.env.ROSA_API_KEY ?? "",
  baseUrl: process.env.APP_BASE_URL ?? "",
  ...(process.env.APP_INTERNAL_TOKEN
    ? { internalToken: process.env.APP_INTERNAL_TOKEN }
    : {}),
});
`;
}

function manifestCjsPrelude(): string {
  return `const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createRosaFromManifest } = require("rosa-sdk");

const manifest = JSON.parse(
  readFileSync(join(process.cwd(), "rosa.manifest.json"), "utf8"),
);

const rosa = createRosaFromManifest(manifest, {
  apiKey: process.env.ROSA_API_KEY ?? "",
  baseUrl: process.env.APP_BASE_URL ?? "",
  ...(process.env.APP_INTERNAL_TOKEN
    ? { internalToken: process.env.APP_INTERNAL_TOKEN }
    : {}),
});
`;
}

function manifestTemplate(
  framework: Framework,
  format: TargetFormat,
): string {
  if (framework === "next") {
    return `${manifestEsmPrelude()}
export const { GET, POST } = rosa.fetch();
`;
  }
  if (framework === "express") {
    if (format === "cjs") {
      return `${manifestCjsPrelude()}
module.exports = rosa;
module.exports.rosa = rosa;
`;
    }
    return `${manifestEsmPrelude()}
export { rosa };
export default rosa;
`;
  }
  return `import { createServer } from "node:http";
${manifestEsmPrelude()}
createServer(rosa.node()).listen(3005, () => {
  console.log("ROSA SDK listening on http://localhost:3005/rosa");
});
`;
}

function detectedSummary(manifest: RosaManifest): string {
  if (manifest.tables.length === 0 && manifest.actions.length === 0) {
    return `## No API endpoints detected

The starter template uses createRosaConnector with empty tables. Add tables and actions manually, or run rosa-sdk sync after adding API routes.`;
  }
  const tables = manifest.tables.map(
    (table) =>
      `| ${table.name} | ${table.path} | ${table.itemPath ?? "-"} |`,
  );
  const actions = manifest.actions.map(
    (action) =>
      `| ${action.name} | ${action.target} | ${action.method} | ${action.path} | ${action.requiresConfirmation === true ? "yes" : "no"} |`,
  );
  return `## Auto-detected API

rosa-sdk init found these endpoints. Review them before going live.

### Tables

| Name | Collection path | Item path |
| --- | --- | --- |
${tables.join("\n")}

### Actions

| Name | Target | Method | Path | Confirmation |
| --- | --- | --- | --- | --- |
${actions.join("\n")}`;
}

function guideSource(
  entry: string,
  manifest: RosaManifest,
  mode: "manifest" | "starter",
  scan: RosaScanResult,
  framework: Framework,
  patchedEntrypoint: string | undefined,
  mountAlreadyPresent: boolean,
): string {
  const exampleTable = manifest.tables[0]?.name ?? "devices";
  const exampleAction = manifest.actions[0];
  const actionExample = exampleAction
    ? `-d '{"action":"${exampleAction.name}","target":"${exampleAction.target}","id":"ITEM-1"}'`
    : `-d '{"action":"example","target":"system","id":"ITEM-1"}'`;
  const port = framework === "node" ? 3005 : (scan.detectedPort ?? DEFAULT_PORT);
  const rosaUrl = `http://localhost:${port}/rosa`;
  const runCommand =
    framework === "express"
      ? patchedEntrypoint
        ? `node ${patchedEntrypoint}`
        : "npm start"
      : framework === "next"
        ? "npm run dev"
        : `node ${entry}`;
  const configNote =
    mode === "manifest"
      ? `The generated endpoint reads ${MANIFEST_FILE} with createRosaFromManifest. Run rosa-sdk sync after changing API routes to refresh it.`
      : "No API endpoints were detected during scan. The generated starter uses createRosaConnector; add tables and actions manually, then run rosa-sdk sync if route files appear later.";
  const patchNote =
    framework === "express"
      ? patchedEntrypoint
        ? `The entrypoint ${patchedEntrypoint} was patched with ${scan.expressVarName ?? "app"}.all("/rosa", rosa.express()); before listen().`
        : mountAlreadyPresent && scan.entrypointFile
          ? `The entrypoint ${scan.entrypointFile} already contains ${scan.expressVarName ?? "app"}.all("/rosa", rosa.express()); nothing to patch.`
          : `The entrypoint was not patched. Mount /rosa with ${scan.expressVarName ?? "app"}.all("/rosa", rosa.express()); or rerun init.`
      : "Use the generated endpoint with the framework adapter below.";
  const tokenNote = scan.detectedInternalToken
    ? "An internal token was detected and written to APP_INTERNAL_TOKEN automatically."
    : "No internal token was detected. APP_INTERNAL_TOKEN stays empty unless your backend needs Bearer auth.";
  return `# ROSA SDK Quick Guide

Generated by rosa-sdk for ROSA AI by Halcom Padang.

## 1. Zero-touch setup

rosa-sdk init wrote .env automatically. The SDK calls process.loadEnvFile or a local fallback whenever ROSA_API_KEY, APP_BASE_URL, or APP_INTERNAL_TOKEN is missing, so no extra env flag is required.

- ROSA_API_KEY is the key ROSA sends to this connector as x-api-key.
- APP_BASE_URL is the backend base URL: http://localhost:${port}.
- APP_INTERNAL_TOKEN is optional; the SDK sends it as Authorization: Bearer plus the token.
- ${tokenNote}

## 2. Review the generated endpoint

${configNote}

Open ${entry}.

${patchNote}

${detectedSummary(manifest)}

## 3. Run the server

~~~bash
${runCommand}
~~~

No extra env flag is needed. The generated endpoint loads .env when process.env values are absent.

## 4. Test with curl

On macOS or Linux, load the key from .env. On Windows, set KEY manually.

~~~bash
KEY=$(grep '^ROSA_API_KEY=' .env | cut -d= -f2)
~~~

Missing or invalid key returns 401:

~~~bash
curl -i ${rosaUrl}
~~~

System context:

~~~bash
curl -i -H "x-api-key: $KEY" ${rosaUrl}
~~~

Table query:

~~~bash
curl -i -H "x-api-key: $KEY" "${rosaUrl}?table=${exampleTable}&q=search&page=1&pageSize=20"
~~~

Action:

~~~bash
curl -i -X POST \\
  -H "x-api-key: $KEY" \\
  -H "content-type: application/json" \\
  ${actionExample} \\
  ${rosaUrl}
~~~

## 5. Go-Live Checklist

- [ ] ROSA_API_KEY is stored as a secret and .env is gitignored.
- [ ] APP_BASE_URL points to the correct backend.
- [ ] APP_INTERNAL_TOKEN is set when the backend needs Bearer auth.
- [ ] /rosa is reachable over HTTPS.
- [ ] GET /rosa returns the expected context and auto-detected tables.
- [ ] GET /rosa?table=... returns rows with valid pagination.
- [ ] POST /rosa executes actions; confirmation returns 409 before retry.
- [ ] scheduledAt values are ISO 8601 with timezone.
- [ ] Invalid keys return 401 and errors use the standard envelope.
- [ ] Logs and monitoring are enabled for the endpoint.

Full documentation: https://www.npmjs.com/package/rosa-sdk
`;
}

export function secureEnvFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
  chmod: (path: string, mode: number) => void = chmodSync,
): void {
  if (platform !== "win32") chmod(path, 0o600);
}

function ensureEnv(
  root: string,
  port: number,
  internalToken: string | undefined,
): string | undefined {
  const path = join(root, ".env");
  let content = existsSync(path) ? readFileSync(path, "utf8") : "";
  const additions: string[] = [];
  let changed = false;
  let key: string | undefined;

  const setValue = (name: string, value: string, fillEmpty: boolean): void => {
    const pattern = new RegExp(`^\\s*${name}\\s*=.*$`, "m");
    const match = pattern.exec(content);
    if (!match) {
      additions.push(`${name}=${value}`);
      changed = true;
      return;
    }
    if (fillEmpty && /^\s*[^=]+=\s*$/.test(match[0])) {
      content = content.replace(pattern, `${name}=${value}`);
      changed = true;
    }
  };

  if (!/^\s*ROSA_API_KEY\s*=/m.test(content)) {
    key = `rosa_${randomBytes(20).toString("hex")}`;
    additions.push(`ROSA_API_KEY=${key}`);
    changed = true;
  } else if (/^\s*ROSA_API_KEY\s*=\s*$/m.test(content)) {
    key = `rosa_${randomBytes(20).toString("hex")}`;
    content = content.replace(
      /^\s*ROSA_API_KEY\s*=.*$/m,
      `ROSA_API_KEY=${key}`,
    );
    changed = true;
  }

  setValue("APP_BASE_URL", `http://localhost:${port}`, true);
  setValue("APP_INTERNAL_TOKEN", internalToken ?? "", true);

  if (additions.length > 0) {
    const newline = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
    content = `${content}${newline}${additions.join("\n")}\n`;
    changed = true;
  }
  if (changed) {
    writeFileSync(path, content);
    secureEnvFile(path);
  }
  return key;
}

function ensureGitignore(root: string): void {
  const path = join(root, ".gitignore");
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (/^\s*\.env\s*$/m.test(current)) return;

  const newline = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  writeFileSync(path, `${current}${newline}.env\n`);
}

function writeScaffold(
  root: string,
  path: string,
  source: string,
  force: boolean,
  files: string[],
  skipped: string[],
): void {
  const name = displayPath(root, path);
  if (existsSync(path) && !force) {
    skipped.push(name);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  files.push(name);
}

function hasEndpoints(manifest: RosaManifest): boolean {
  return manifest.tables.length > 0 || manifest.actions.length > 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertAtTop(source: string, line: string): string {
  let index = 0;
  if (source.startsWith("#!")) {
    const newline = source.indexOf("\n");
    index = newline === -1 ? source.length : newline + 1;
  }
  const strict = /^\s*(["'])use strict\1;?\s*/.exec(source.slice(index));
  if (strict) index += strict[0].length;
  return `${source.slice(0, index)}${line}\n${source.slice(index)}`;
}

// Blanks out comments and string literals while keeping offsets and newlines
// intact, so route detection never matches commented-out or quoted code.
function maskNonCode(source: string): string {
  const chars = source.split("");
  let mode: "code" | "line" | "block" | "single" | "double" | "template" =
    "code";

  for (let i = 0; i < source.length; i += 1) {
    const char = chars[i];
    const next = chars[i + 1];

    if (mode === "line") {
      if (char === "\n") mode = "code";
      else chars[i] = " ";
      continue;
    }
    if (mode === "block") {
      if (char === "*" && next === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        mode = "code";
      } else if (char !== "\n") {
        chars[i] = " ";
      }
      continue;
    }
    if (mode !== "code") {
      const quote = mode === "single" ? "'" : mode === "double" ? '"' : "`";
      if (char === "\\" && i + 1 < source.length) {
        chars[i] = " ";
        if (chars[i + 1] !== "\n") chars[i + 1] = " ";
        i += 1;
        continue;
      }
      if (char === quote) mode = "code";
      if (char !== "\n") chars[i] = " ";
      continue;
    }
    if (char === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 1;
      mode = "line";
      continue;
    }
    if (char === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      i += 1;
      mode = "block";
      continue;
    }
    if (char === "'") {
      chars[i] = " ";
      mode = "single";
      continue;
    }
    if (char === '"') {
      chars[i] = " ";
      mode = "double";
      continue;
    }
    if (char === "`") {
      chars[i] = " ";
      mode = "template";
    }
  }

  return chars.join("");
}

// Walks above contiguous comment lines so an existing comment describing the
// closing middleware is not left attached to the injected /rosa mount.
function shiftAboveComments(source: string, index: number): number {
  let start = index;
  while (start > 0) {
    const previousStart = source.lastIndexOf("\n", start - 2) + 1;
    const line = source.slice(previousStart, start).trim();
    if (!/^(?:\/\/|\/\*|\*|\*\/)/.test(line)) return start;
    start = previousStart;
  }
  return start;
}

function findMountPoint(
  source: string,
  expressVarName: string,
): { index: number; indent: string } | undefined {
  const name = escapeRegExp(expressVarName);
  const masked = maskNonCode(source);
  const pathStarPattern = new RegExp(
    `\\b${name}\\s*\\.\\s*(?:use|all)\\s*\\(\\s*["'\`](?:\\*|\\/\\*)["'\`]`,
    "m",
  );
  const callbackPattern = new RegExp(
    `\\b${name}\\s*\\.\\s*use\\s*\\(\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\\s*=>)`,
    "m",
  );
  const listenPattern = new RegExp(`^[ \\t]*${name}\\s*\\.\\s*listen\\s*\\(`, "m");

  const candidates: number[] = [];
  const isCode = (index: number): boolean =>
    masked.startsWith(expressVarName, index);

  // Path literals are blanked by the mask, so match them on the raw source and
  // keep the hit only when the statement itself is real code.
  const pathStar = pathStarPattern.exec(source);
  if (pathStar?.index !== undefined && isCode(pathStar.index)) {
    candidates.push(pathStar.index);
  }
  for (const pattern of [callbackPattern, listenPattern]) {
    const match = pattern.exec(masked);
    if (match?.index !== undefined) candidates.push(match.index);
  }
  if (candidates.length === 0) return undefined;

  const index = Math.min(...candidates);
  const lineStart = source.lastIndexOf("\n", index - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? "";
  return { index: shiftAboveComments(source, lineStart), indent };
}

function patchExpressEntrypoint(
  root: string,
  entrypointFile: string,
  target: string,
  moduleType: RosaScanResult["moduleType"],
  expressVarName: string,
): boolean {
  const entrypoint = join(root, entrypointFile);
  const source = readFileSync(entrypoint, "utf8");
  let relativeImport = relative(dirname(entrypoint), target)
    .split(sep)
    .join("/");
  if (!relativeImport.startsWith(".")) relativeImport = `./${relativeImport}`;

  const extension = extname(entrypoint).toLowerCase();
  const esm =
    extension === ".ts" ||
    extension === ".mts" ||
    moduleType === "esm" ||
    target.endsWith(".ts");
  const hasBinding =
    /\b(?:import\s+rosa\b|(?:const|let|var)\s+rosa\s*=)/.test(source);
  const hasImport =
    source.includes(`"${relativeImport}"`) ||
    source.includes(`'${relativeImport}'`);
  const mountPattern = new RegExp(
    `\\b${escapeRegExp(expressVarName)}\\s*\\.\\s*(?:all|use)\\s*\\(\\s*["'\`]\\/rosa["'\`]`,
  );

  let patched = source;
  let changed = false;
  if (!hasBinding && !hasImport) {
    patched = insertAtTop(
      patched,
      esm
        ? `import rosa from "${relativeImport}";`
        : `const rosa = require("${relativeImport}");`,
    );
    changed = true;
  }

  if (!mountPattern.test(patched)) {
    const mountLine = `${expressVarName}.all("/rosa", rosa.express());`;
    const mountPoint = findMountPoint(patched, expressVarName);
    if (mountPoint) {
      patched = `${patched.slice(0, mountPoint.index)}${mountPoint.indent}${mountLine}\n${patched.slice(mountPoint.index)}`;
    } else {
      patched = `${patched.replace(/\s*$/, "")}\n\n${mountLine}\n`;
    }
    changed = true;
  }

  if (!changed) return false;
  writeFileSync(entrypoint, patched);
  return true;
}

export function initProject(options: InitOptions = {}): InitResult {
  const root = options.cwd ?? process.cwd();
  const pkg = readPackage(root);
  const framework = detectFramework(pkg);
  const scan = scanProject(root);
  const manifest = manifestFromScan(scan);
  const target = targetPath(root, framework, pkg, scan);
  const entry = displayPath(root, target);
  const format = targetFormat(framework, target, scan.moduleType);
  const mode = hasEndpoints(manifest) ? "manifest" : "starter";
  const force = options.force === true;
  const envPort = scan.detectedPort ?? DEFAULT_PORT;
  const files: string[] = [];
  const skipped: string[] = [];

  if (mode === "manifest") {
    writeScaffold(
      root,
      join(root, MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      force,
      files,
      skipped,
    );
  }
  writeScaffold(
    root,
    target,
    mode === "manifest"
      ? manifestTemplate(framework, format)
      : starterTemplate(framework, format),
    force,
    files,
    skipped,
  );

  let patchedEntrypoint: string | undefined;
  if (
    framework === "express" &&
    options.noPatch !== true &&
    scan.entrypointFile !== undefined
  ) {
    const patched = patchExpressEntrypoint(
      root,
      scan.entrypointFile,
      target,
      scan.moduleType,
      scan.expressVarName ?? "app",
    );
    if (patched) patchedEntrypoint = scan.entrypointFile;
  }
  const mountAlreadyPresent =
    framework === "express" &&
    options.noPatch !== true &&
    scan.entrypointFile !== undefined &&
    patchedEntrypoint === undefined;

  const apiKey = ensureEnv(root, envPort, scan.detectedInternalToken);
  ensureGitignore(root);
  writeScaffold(
    root,
    join(root, GUIDE_FILE),
    guideSource(
      entry,
      manifest,
      mode,
      scan,
      framework,
      patchedEntrypoint,
      mountAlreadyPresent,
    ),
    force,
    files,
    skipped,
  );

  return {
    entry,
    framework,
    files,
    skipped,
    manifest,
    scan,
    mode,
    envPort,
    internalTokenDetected: scan.detectedInternalToken !== undefined,
    patchSkipped:
      options.noPatch === true &&
      framework === "express" &&
      scan.entrypointFile !== undefined,
    ...(scan.entrypointFile === undefined
      ? {}
      : { entrypointFile: scan.entrypointFile }),
    ...(patchedEntrypoint === undefined ? {} : { patchedEntrypoint }),
    ...(apiKey === undefined ? {} : { apiKey }),
  };
}

export function syncProject(options: { cwd?: string } = {}): SyncResult {
  const root = options.cwd ?? process.cwd();
  const scan = scanProject(root);
  const manifest = manifestFromScan(scan);
  if (!hasEndpoints(manifest)) {
    return { file: MANIFEST_FILE, manifest, scan, written: false };
  }
  const path = join(root, MANIFEST_FILE);
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return { file: MANIFEST_FILE, manifest, scan, written: true };
}

function reportScan(manifest: RosaManifest): void {
  console.log(
    `tables (${manifest.tables.length}): ${manifest.tables.map((table) => table.name).join(", ") || "-"}`,
  );
  console.log(
    `actions (${manifest.actions.length}): ${manifest.actions.map((action) => action.name).join(", ") || "-"}`,
  );
}

function report(result: InitResult): void {
  for (const file of result.files) console.log(`created ${file}`);
  for (const file of result.skipped) {
    console.log(`skipped ${file} (already exists; use --force)`);
  }
  if (result.patchedEntrypoint) {
    console.log(`patched ${result.patchedEntrypoint} (mounted /rosa)`);
  } else if (result.patchSkipped) {
    console.log(`skipped entrypoint patch: ${result.entrypointFile} (--no-patch)`);
  } else if (
    result.framework === "express" &&
    result.entrypointFile !== undefined
  ) {
    console.log(`entrypoint already mounted: ${result.entrypointFile}`);
  }
  console.log();
  console.log(
    result.apiKey
      ? `ROSA_API_KEY=${result.apiKey}`
      : "ROSA_API_KEY already present in .env",
  );
  console.log(`APP_BASE_URL=http://localhost:${result.envPort}`);
  console.log(
    `APP_INTERNAL_TOKEN: ${result.internalTokenDetected ? "detected and written to .env" : "not detected"}`,
  );
  console.log(`port: ${result.envPort}`);
  reportScan(result.manifest);
  console.log(`\nOpen ${GUIDE_FILE} for setup, curl examples, and go-live checks.`);
  if (result.framework === "next") {
    console.log(
      `\nNext: edit ${result.entry}; Next.js serves /rosa from the exported GET and POST.`,
    );
  } else if (result.framework === "express") {
    const mounted =
      result.patchedEntrypoint !== undefined ||
      (result.patchSkipped !== true && result.entrypointFile !== undefined);
    if (mounted) {
      console.log(
        `\nNext: run npm start (or your server start command) — /rosa is already mounted.`,
      );
    } else {
      console.log(
        `\nNext: run npm start; mount /rosa with ${result.scan.expressVarName ?? "app"}.all("/rosa", rosa.express()); before listen().`,
      );
    }
  } else {
    console.log(
      `\nReady: run node ${result.entry}; .env loads automatically and it listens on http://localhost:3005/rosa.`,
    );
  }
  console.log("Then add the key in ROSA and send it as x-api-key.");
}

function reportSync(result: SyncResult): void {
  if (!result.written) {
    console.log(`No API endpoints detected; ${result.file} was not changed.`);
    return;
  }
  console.log(`updated ${result.file}`);
  reportScan(result.manifest);
}

function main(args: string[]): void {
  const [command, ...flags] = args;
  const usage =
    "Usage: rosa-sdk init [--force] [--no-patch] | rosa-sdk sync [--force]";
  if (command === "--help" || command === "-h") {
    console.log(usage);
    return;
  }
  const allowed =
    command === "init"
      ? new Set(["--force", "--no-patch"])
      : command === "sync"
        ? new Set(["--force"])
        : new Set<string>();
  if (
    (command !== "init" && command !== "sync") ||
    flags.some((flag) => !allowed.has(flag))
  ) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  try {
    if (command === "init") {
      report(
        initProject({
          force: flags.includes("--force"),
          noPatch: flags.includes("--no-patch"),
        }),
      );
    } else {
      reportSync(syncProject());
    }
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : "Unknown error"}`);
    process.exitCode = 1;
  }
}

function canonicalPath(value: string): string {
  let path: string;
  try {
    path = realpathSync(value);
  } catch {
    path = resolve(value);
  }
  return process.platform === "win32" ? path.toLowerCase() : path;
}

if (process.argv[1]) {
  const invoked = canonicalPath(process.argv[1]);
  const cli = canonicalPath(fileURLToPath(import.meta.url));
  if (invoked === cli) main(process.argv.slice(2));
}
