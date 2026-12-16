import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(packageRoot, "src", "cli.ts");
const KEY_PATTERN = /^ROSA_API_KEY=rosa_[0-9a-f]{40}$/m;
const roots: string[] = [];

interface RunningServer {
  url: string;
  stop: () => Promise<void>;
}

function makeProject(pkg?: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "rosa-cli-int-"));
  roots.push(root);
  if (pkg) {
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  }
  return root;
}

function runCli(root: string, args: string[] = []): string {
  return execFileSync(process.execPath, [cliPath, "init", ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

function readApiKey(root: string): string {
  const match = /^ROSA_API_KEY=(.+)$/m.exec(
    readFileSync(join(root, ".env"), "utf8"),
  );
  if (!match?.[1]) throw new Error("ROSA_API_KEY was not generated");
  return match[1];
}

function linkPackage(root: string): void {
  const scope = join(root, "node_modules", "@hydtech");
  mkdirSync(scope, { recursive: true });
  symlinkSync(
    packageRoot,
    join(scope, "rosa-sdk"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function startServer(root: string, apiKey: string): Promise<RunningServer> {
  const child = spawn(process.execPath, [join(root, "serve.ts")], {
    cwd: root,
    env: { ...process.env, ROSA_API_KEY: apiKey },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      child.kill();
    });
  };

  return new Promise((resolveStart, rejectStart) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectStart(new Error(`Server did not start: ${stderr}`));
    }, 15000);

    const fail = (error: Error) => {
      clearTimeout(timer);
      rejectStart(error);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /^(\d+)\s*$/m.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        resolveStart({
          url: `http://127.0.0.1:${match[1]}/rosa`,
          stop,
        });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", fail);
    child.once("exit", (code) => {
      if (code !== 0) fail(new Error(`Server exited with ${code}: ${stderr}`));
    });
  });
}

function writeExpressShim(root: string): void {
  const directory = join(root, "node_modules", "express");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name: "express",
      version: "4.21.0",
      type: "module",
      main: "index.js",
    }),
  );
  writeFileSync(
    join(directory, "index.js"),
    `import { createServer } from "node:http";

function match(routePath, requestPath) {
  const normalized = routePath.replace(/\\/+$/, "") || "/";
  if (normalized === requestPath) return true;
  const routeParts = normalized.split("/").filter(Boolean);
  const requestParts = requestPath.split("/").filter(Boolean);
  if (routeParts.length !== requestParts.length) return false;
  return routeParts.every(
    (part, index) => part.startsWith(":") || part === requestParts[index],
  );
}

function express() {
  const stack = [];
  const app = {
    get(path, handler) {
      stack.push({ type: "route", method: "GET", path, handler });
      return app;
    },
    all(path, handler) {
      stack.push({ type: "route", method: "ALL", path, handler });
      return app;
    },
    use(first, second) {
      if (typeof first === "function") {
        stack.push({ type: "middleware", handler: first });
      } else if (typeof first === "string" && typeof second === "function") {
        stack.push({ type: "route", method: "ALL", path: first, handler: second });
      }
      return app;
    },
    listen(port, callback) {
      const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://localhost");
        const pathname = url.pathname.replace(/\\/+$/, "") || "/";
        response.status = (code) => {
          response.statusCode = code;
          return response;
        };
        response.json = (body) => {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(body));
          return response;
        };
        response.send = (body) => {
          response.end(typeof body === "string" ? body : JSON.stringify(body));
          return response;
        };

        let index = 0;
        const next = (error) => {
          while (index < stack.length) {
            const layer = stack[index];
            index += 1;
            if (layer.type === "middleware") {
              const isErrorHandler = layer.handler.length >= 4;
              if (isErrorHandler !== Boolean(error)) continue;
              return isErrorHandler
                ? layer.handler(error, request, response, next)
                : layer.handler(request, response, next);
            }
            if (error) continue;
            if (layer.method !== "ALL" && layer.method !== (request.method ?? "GET")) {
              continue;
            }
            if (!match(layer.path, pathname)) continue;
            return layer.handler(request, response, next);
          }
          if (error) {
            response.statusCode = 500;
            response.end("Internal Server Error");
            return;
          }
          response.statusCode = 404;
          response.end("Not found");
        };
        next();
      });
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address !== "string") console.log(address.port);
        callback?.();
      });
      return server;
    },
  };
  return app;
}

export default express;
`,
  );
}

function startEntrypoint(root: string): Promise<RunningServer> {
  const env = { ...process.env };
  delete env.ROSA_API_KEY;
  delete env.APP_BASE_URL;
  delete env.APP_INTERNAL_TOKEN;
  delete env.PORT;
  const child = spawn(process.execPath, [join(root, "src", "server.mjs")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      child.kill();
    });
  };

  return new Promise((resolveStart, rejectStart) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectStart(new Error(`Entrypoint did not start: ${stderr}`));
    }, 15000);

    const fail = (error: Error) => {
      clearTimeout(timer);
      rejectStart(error);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const match = /^(\d+)\s*$/m.exec(stdout);
      if (match?.[1]) {
        clearTimeout(timer);
        resolveStart({
          url: `http://127.0.0.1:${match[1]}/rosa`,
          stop,
        });
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", fail);
    child.once("exit", (code) => {
      if (code !== 0) fail(new Error(`Entrypoint exited with ${code}: ${stderr}`));
    });
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

beforeAll(() => {
  if (!existsSync(join(packageRoot, "dist", "index.js"))) {
    execFileSync(
      process.execPath,
      [join(packageRoot, "node_modules", "tsup", "dist", "cli-default.js")],
      {
        cwd: packageRoot,
        stdio: "ignore",
      },
    );
  }
});

describe("rosa-sdk CLI integration", () => {
  it("initializes an empty directory with endpoint, .env, and .gitignore", () => {
    const root = makeProject();
    const output = runCli(root);

    const endpoint = readFileSync(join(root, "rosa-server.mjs"), "utf8");
    expect(endpoint).toContain(
      'import { createRosaConnector } from "@hydtech/rosa-sdk";',
    );
    expect(endpoint).toContain("createServer(rosa.node())");
    expect(readFileSync(join(root, ".env"), "utf8")).toMatch(KEY_PATTERN);

    const manifest = JSON.parse(
      readFileSync(join(packageRoot, "package.json"), "utf8"),
    ) as {
      name: string;
      version: string;
      bin: Record<string, string>;
      files: string[];
    };
    expect(manifest.name).toBe("@hydtech/rosa-sdk");
    expect(manifest.version).toBe("1.2.2");
    expect(manifest.bin).toEqual({
      "rosa-sdk": "dist/cli.js",
      "rosa-connector": "dist/cli.js",
    });
    expect(manifest.files).toEqual(["dist", "README.md", "LICENSE"]);

    const ignore = readFileSync(join(root, ".gitignore"), "utf8");
    expect(ignore.split(/\r?\n/)).toContain(".env");
    const guide = readFileSync(join(root, "ROSA_SDK.md"), "utf8");
    expect(guide).toContain("@hydtech/rosa-sdk");
    expect(guide).toContain("Go-Live Checklist");
    expect(guide).toContain("401");
    expect(output).toContain("created ROSA_SDK.md");
    expect(output).toContain("Ready:");
    expect(output).toContain("node rosa-server.mjs");
    expect(output).not.toContain("--env-file");
  });

  it("preserves an existing endpoint, guide, .env values, and .gitignore entries", () => {
    const root = makeProject({ dependencies: { express: "4.21.0" } });
    writeFileSync(join(root, "tsconfig.json"), "{}");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "rosa.ts"), "custom endpoint\n");
    writeFileSync(join(root, "ROSA_SDK.md"), "custom guide\n");
    const env = "ROSA_API_KEY=manual-key\nKEEP=1\n";
    const envAfter =
      "ROSA_API_KEY=manual-key\nKEEP=1\nAPP_BASE_URL=http://localhost:3000\nAPP_INTERNAL_TOKEN=\n";
    writeFileSync(join(root, ".env"), env);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    const output = runCli(root);

    expect(readFileSync(join(root, "rosa.ts"), "utf8")).toBe(
      "custom endpoint\n",
    );
    expect(readFileSync(join(root, "ROSA_SDK.md"), "utf8")).toBe(
      "custom guide\n",
    );
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(envAfter);
    const ignore = readFileSync(join(root, ".gitignore"), "utf8");
    expect(ignore).toContain("node_modules/");
    expect(ignore.split(/\r?\n/)).toContain(".env");
    expect(output).toContain("skipped rosa.ts");
    expect(output).toContain("skipped ROSA_SDK.md");
    expect(output).toContain('app.all("/rosa", rosa.express())');

    const forced = runCli(root, ["--force"]);
    expect(readFileSync(join(root, "rosa.ts"), "utf8")).toContain(
      "createRosaConnector",
    );
    expect(readFileSync(join(root, "ROSA_SDK.md"), "utf8")).toContain(
      "@hydtech/rosa-sdk",
    );
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(envAfter);
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(ignore);
    expect(forced).toContain("created rosa.ts");
    expect(forced).toContain("created ROSA_SDK.md");
  });

  it("runs the generated Express template for context, table, action, and 401", async () => {
    const root = makeProject({
      type: "module",
      dependencies: { express: "4.21.0" },
    });
    writeFileSync(join(root, "tsconfig.json"), "{}");
    runCli(root);
    linkPackage(root);

    const rosaPath = join(root, "rosa.ts");
    const source = readFileSync(rosaPath, "utf8");
    const filled = source.replace(
      "  tables: [],",
      `  tables: [
    {
      name: "items",
      description: "Items",
      columns: ["id", "name"],
      query: () => [{ id: 1, name: "Alpha" }],
    },
  ],
  actions: [
    {
      name: "ping",
      target: "system",
      label: "Ping",
      description: "Ping",
      handler: () => ({ pong: true }),
    },
  ],`,
    );
    expect(filled).not.toBe(source);
    writeFileSync(rosaPath, filled);
    writeFileSync(
      join(root, "serve.ts"),
      `import { createServer } from "node:http";
import { rosa } from "./rosa.ts";

const server = createServer(rosa.node());
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(address.port);
});
`,
    );

    const apiKey = readApiKey(root);
    const server = await startServer(root, apiKey);
    try {
      const context = await fetch(server.url, {
        headers: { "x-api-key": apiKey },
      });
      expect(context.status).toBe(200);
      expect(await context.json()).toMatchObject({
        systemName: "My System",
        tables: [{ name: "items", description: "Items" }],
        actions: [
          {
            name: "ping",
            target: "system",
            label: "Ping",
            description: "Ping",
          },
        ],
      });

      const rows = await fetch(`${server.url}?table=items`, {
        headers: { "x-api-key": apiKey },
      });
      expect(rows.status).toBe(200);
      expect(await rows.json()).toMatchObject({
        table: "items",
        columns: ["id", "name"],
        rows: [{ id: 1, name: "Alpha" }],
        total: 1,
        totalPages: 1,
      });

      const action = await fetch(server.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "ping", target: "system" }),
      });
      expect(action.status).toBe(200);
      expect(await action.json()).toMatchObject({
        ok: true,
        action: "ping",
        target: "system",
        result: { pong: true },
      });

      const denied = await fetch(server.url, {
        headers: { "x-api-key": "wrong" },
      });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({
        error: true,
        code: "UNAUTHORIZED",
      });
    } finally {
      await server.stop();
    }
  });

  it("mounts /rosa before catch-all 404 and error middleware", async () => {
    const root = makeProject({
      type: "module",
      dependencies: { express: "4.21.0" },
    });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "server.mjs"),
      `import express from "express";

const app = express();
app.get("/api/devices", (_request, response) => response.json({ data: [] }));
app.use((request, response) => {
  response.status(404).json({ error: "Not found" });
});
app.use((error, request, response, next) => {
  response.status(500).json({ error: String(error) });
});
app.listen(0);
`,
    );

    const output = runCli(root);
    const patched = readFileSync(join(root, "src", "server.mjs"), "utf8");
    const mount = patched.indexOf('app.all("/rosa", rosa.express());');

    expect(output).toContain("patched src/server.mjs (mounted /rosa)");
    expect(mount).toBeGreaterThan(-1);
    expect(mount).toBeLessThan(patched.indexOf("app.use((request, response)"));
    expect(mount).toBeLessThan(
      patched.indexOf("app.use((error, request, response, next)"),
    );
    expect(mount).toBeLessThan(patched.indexOf("app.listen(0)"));

    linkPackage(root);
    writeExpressShim(root);

    const server = await startEntrypoint(root);
    try {
      const denied = await fetch(server.url);
      expect(denied.status).toBe(401);

      const context = await fetch(server.url, {
        headers: { "x-api-key": readApiKey(root) },
      });
      expect(context.status).toBe(200);
      expect(await context.json()).toMatchObject({
        tables: [expect.objectContaining({ name: "devices" })],
      });

      const missing = await fetch(
        server.url.replace(/\/rosa$/, "/does-not-exist"),
      );
      expect(missing.status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it("reports the mount on repeat init without suggesting a manual mount", () => {
    const root = makeProject({
      type: "module",
      dependencies: { express: "4.21.0" },
    });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "server.mjs"),
      `import express from "express";

const app = express();
app.get("/api/devices", (_request, response) => response.json({ data: [] }));
app.listen(0);
`,
    );

    const first = runCli(root);
    expect(first).toContain("patched src/server.mjs (mounted /rosa)");
    expect(first).toContain("/rosa is already mounted.");

    const second = runCli(root);
    expect(second).toContain("entrypoint already mounted: src/server.mjs");
    expect(second).toContain("/rosa is already mounted.");
    expect(second).not.toContain("mount /rosa with app.all");

    const patched = readFileSync(join(root, "src", "server.mjs"), "utf8");
    expect(patched.match(/import rosa from/g)).toHaveLength(1);
    expect(
      patched.match(/app\.all\("\/rosa", rosa\.express\(\)\);/g),
    ).toHaveLength(1);
  });

  it.each([
    [
      "commented arrow 404",
      `// fallback\napp.use((request, response) => response.status(404).json({ error: "Not found" }));`,
    ],
    [
      "multiline async 404",
      `app.use(\n  async (request, response) => {\n    response.status(404).json({ error: "Not found" });\n  }\n);`,
    ],
    [
      "string-path catch-all",
      `app.use("*", (request, response) => response.status(404).json({ error: "Not found" }));`,
    ],
    [
      "app.all catch-all",
      `app.all("*", (request, response) => response.status(404).json({ error: "Not found" }));`,
    ],
    [
      "commented error handler",
      `// error boundary\napp.use((error, request, response, next) => {\n  response.status(500).json({ error: String(error) });\n});`,
    ],
  ])("mounts /rosa above the %s", (_name, closing) => {
    const root = makeProject({
      type: "module",
      dependencies: { express: "4.21.0" },
    });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "server.mjs"),
      `import express from "express";

const app = express();
app.get("/api/devices", (_request, response) => response.json({ data: [] }));
${closing}
app.listen(0);
`,
    );

    runCli(root);
    const patched = readFileSync(join(root, "src", "server.mjs"), "utf8");
    const mount = patched.indexOf('app.all("/rosa", rosa.express());');
    const closingLine = closing.split("\n")[0] ?? closing;

    expect(mount).toBeGreaterThan(-1);
    expect(mount).toBeLessThan(patched.indexOf(closingLine));
    expect(mount).toBeLessThan(patched.indexOf("app.listen(0)"));
  });

  it("syncs the manifest without touching .env or the generated endpoint", () => {
    const root = makeProject();
    const openapi = (paths: Record<string, unknown>): string =>
      JSON.stringify({ openapi: "3.0.0", paths });
    writeFileSync(
      join(root, "openapi.json"),
      openapi({
        "/api/devices": { get: { summary: "List devices" } },
      }),
    );

    runCli(root);
    const env = readFileSync(join(root, ".env"), "utf8");
    const endpoint = readFileSync(join(root, "rosa-server.mjs"), "utf8");

    writeFileSync(
      join(root, "openapi.json"),
      openapi({
        "/api/devices": { get: { summary: "List devices" } },
        "/api/inventory": { get: { summary: "List inventory" } },
      }),
    );
    const output = execFileSync(process.execPath, [cliPath, "sync"], {
      cwd: root,
      encoding: "utf8",
    });

    const manifest = JSON.parse(
      readFileSync(join(root, "rosa.manifest.json"), "utf8"),
    ) as { tables: Array<{ name: string }> };
    expect(manifest.tables.map((table) => table.name)).toEqual(
      expect.arrayContaining(["devices", "inventory"]),
    );
    expect(output).toContain("updated rosa.manifest.json");
    expect(output).toContain("tables (2): devices, inventory");
    expect(readFileSync(join(root, ".env"), "utf8")).toBe(env);
    expect(readFileSync(join(root, "rosa-server.mjs"), "utf8")).toBe(endpoint);
  });
});
