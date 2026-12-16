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
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RosaManifest } from "../src/manifest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(packageRoot, "src", "cli.ts");
const roots: string[] = [];

interface Device {
  id: string;
  name: string;
  location: string;
  state: string;
  deleted: boolean;
}

interface Running {
  url: string;
  stop: () => Promise<void>;
}

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "rosa-complex-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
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

function send(
  response: import("node:http").ServerResponse,
  status: number,
  body: unknown,
): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function readBody(
  request: import("node:http").IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function startBackend(): Promise<Running & { internalToken: string }> {
  const devices: Device[] = [
    { id: "D1", name: "Thermostat", location: "Lobby", state: "ON", deleted: false },
    { id: "D2", name: "Humidity Sensor", location: "Lab", state: "OFF", deleted: false },
  ];
  const inventory = [
    { id: "I1", name: "Cable", quantity: 4 },
    { id: "I2", name: "Filter", quantity: 2 },
  ];
  const internalToken = "internal-secret";
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${internalToken}`) {
      send(response, 401, { message: "Backend unauthorized" });
      return;
    }
    const url = new URL(request.url ?? "/", "http://backend.local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method ?? "GET";

    if (method === "GET" && path === "/api/devices") {
      const q = url.searchParams.get("q")?.toLowerCase();
      const page = Number(url.searchParams.get("page") ?? "1");
      const pageSize = Number(url.searchParams.get("pageSize") ?? "20");
      const filtered = devices.filter(
        (device) =>
          !device.deleted &&
          (!q || JSON.stringify(device).toLowerCase().includes(q)),
      );
      const rows = filtered.slice((page - 1) * pageSize, page * pageSize);
      send(response, 200, { data: rows, total: filtered.length });
      return;
    }

    const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(path);
    if (method === "GET" && deviceMatch?.[1]) {
      const device = devices.find(
        (entry) => entry.id === decodeURIComponent(deviceMatch[1] ?? "") && !entry.deleted,
      );
      send(response, device ? 200 : 404, device ? { data: device } : { message: "Not found" });
      return;
    }

    const toggleMatch = /^\/api\/devices\/([^/]+)\/toggle$/.exec(path);
    if (method === "POST" && toggleMatch?.[1]) {
      const device = devices.find(
        (entry) => entry.id === decodeURIComponent(toggleMatch[1] ?? ""),
      );
      if (!device) {
        send(response, 404, { message: "Not found" });
        return;
      }
      const body = await readBody(request);
      device.state =
        typeof body.state === "string"
          ? body.state
          : device.state === "ON"
            ? "OFF"
            : "ON";
      send(response, 200, { ok: true, id: device.id, state: device.state });
      return;
    }

    if (method === "DELETE" && deviceMatch?.[1]) {
      const device = devices.find(
        (entry) => entry.id === decodeURIComponent(deviceMatch[1] ?? ""),
      );
      if (!device) {
        send(response, 404, { message: "Not found" });
        return;
      }
      device.deleted = true;
      send(response, 200, { deleted: true, id: device.id });
      return;
    }

    if (method === "GET" && path === "/api/inventory") {
      send(response, 200, inventory);
      return;
    }

    if (method === "POST" && path === "/api/auth/login") {
      send(response, 200, { token: "not-used" });
      return;
    }

    send(response, 404, { message: "Not found" });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Backend did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    internalToken,
    stop: () => closeServer(server),
  };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

function readApiKey(root: string): string {
  const match = /^ROSA_API_KEY=(.+)$/m.exec(
    readFileSync(join(root, ".env"), "utf8"),
  );
  if (!match?.[1]) throw new Error("ROSA_API_KEY was not generated");
  return match[1];
}

function startRosa(
  root: string,
  apiKey: string,
  backendUrl: string,
  internalToken: string,
): Promise<Running> {
  const child = spawn(process.execPath, [join(root, "serve.ts")], {
    cwd: root,
    env: {
      ...process.env,
      ROSA_API_KEY: apiKey,
      APP_BASE_URL: backendUrl,
      APP_INTERNAL_TOKEN: internalToken,
    },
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
      rejectStart(new Error(`ROSA server did not start: ${stderr}`));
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
      if (code !== 0) fail(new Error(`ROSA server exited with ${code}: ${stderr}`));
    });
  });
}

function writeExpressShim(root: string): void {
  write(
    root,
    "node_modules/express/package.json",
    JSON.stringify({
      name: "express",
      version: "4.21.0",
      type: "module",
      main: "index.js",
    }),
  );
  write(
    root,
    "node_modules/express/index.js",
    `import { createServer } from "node:http";

function joinPath(prefix, path) {
  const joined = \`/\${prefix}/\${path}\`.replace(/\\/+/g, "/").replace(/\\/+$/, "");
  return joined || "/";
}

function makeRouter() {
  const router = {
    __routes: [],
    use(path, handler) {
      if (typeof path === "string" && handler && Array.isArray(handler.__routes)) {
        for (const route of handler.__routes) {
          router.__routes.push({ ...route, path: joinPath(path, route.path) });
        }
      }
      return router;
    },
    all(path, handler) {
      router.__routes.push({ method: "ALL", path, handler });
      return router;
    },
    get(path, handler) {
      router.__routes.push({ method: "GET", path, handler });
      return router;
    },
    post(path, handler) {
      router.__routes.push({ method: "POST", path, handler });
      return router;
    },
    put(path, handler) {
      router.__routes.push({ method: "PUT", path, handler });
      return router;
    },
    patch(path, handler) {
      router.__routes.push({ method: "PATCH", path, handler });
      return router;
    },
    delete(path, handler) {
      router.__routes.push({ method: "DELETE", path, handler });
      return router;
    },
  };
  return router;
}

function match(routePath, requestPath) {
  const normalized = routePath.replace(/\\/+$/, "") || "/";
  if (normalized === requestPath) return {};
  const routeParts = normalized.split("/").filter(Boolean);
  const requestParts = requestPath.split("/").filter(Boolean);
  if (routeParts.length !== requestParts.length) return null;
  const params = {};
  for (let index = 0; index < routeParts.length; index += 1) {
    const routePart = routeParts[index];
    const requestPart = requestParts[index];
    if (routePart.startsWith(":")) {
      params[routePart.slice(1)] = decodeURIComponent(requestPart);
    } else if (routePart !== requestPart) {
      return null;
    }
  }
  return params;
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function express() {
  const app = makeRouter();
  app.listen = (port, callback) => {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const pathname = url.pathname.replace(/\\/+$/, "") || "/";
      request.query = Object.fromEntries(url.searchParams);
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

      if (pathname !== "/rosa") {
        request.body = await readJson(request);
      }

      for (const route of app.__routes) {
        if (route.method !== "ALL" && route.method !== (request.method ?? "GET")) {
          continue;
        }
        const params = match(route.path, pathname);
        if (!params) continue;
        request.params = params;
        try {
          await route.handler(request, response, () => {
            response.statusCode = 404;
            response.end("Not found");
          });
        } catch (error) {
          response.statusCode = 500;
          response.end(error instanceof Error ? error.message : "Server error");
        }
        return;
      }
      response.statusCode = 404;
      response.end("Not found");
    });
    server.listen(port, callback);
    return server;
  };
  return app;
}

express.Router = () => makeRouter();
export const Router = express.Router;
export default express;
`,
  );
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("No free port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function startClient(root: string, port: number): Promise<Running> {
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

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 15000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Client server exited with ${child.exitCode}: ${stderr}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/rosa`);
      if (response.status === 401 || response.status === 200) {
        return { url: `http://127.0.0.1:${port}/rosa`, stop };
      }
      lastError = new Error(`Unexpected status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  await stop();
  throw new Error(
    `Client server did not start: ${stderr || String(lastError ?? "timeout")}`,
  );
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

describe("auto-scan against a complex backend", () => {
  it("generates a manifest and proxies context, tables, and actions end to end", async () => {
    const root = makeProject();
    write(
      root,
      "package.json",
      JSON.stringify({
        type: "module",
        name: "complex-backend",
        description: "Complex facility backend",
        dependencies: { express: "4.21.0" },
      }),
    );
    write(root, "tsconfig.json", "{}");
    write(
      root,
      "src/routes/devices.ts",
      `import { Router } from "express";
const deviceRouter = Router();
deviceRouter.get("/", () => {});
deviceRouter.get("/:id", () => {});
deviceRouter.post("/:id/toggle", () => {});
deviceRouter.delete("/:id", () => {});
export default deviceRouter;
`,
    );
    write(
      root,
      "src/routes/inventory.ts",
      `import { Router } from "express";
const inventoryRouter = Router();
inventoryRouter.get("/", () => {});
export default inventoryRouter;
`,
    );
    write(
      root,
      "server.ts",
      `import deviceRouter from "./src/routes/devices";
import inventoryRouter from "./src/routes/inventory";
app.use("/api/devices", deviceRouter);
app.use("/api/inventory", inventoryRouter);
app.post("/api/auth/login", () => {});
`,
    );

    const output = execFileSync(process.execPath, [cliPath, "init"], {
      cwd: root,
      encoding: "utf8",
    });
    const manifest = JSON.parse(
      readFileSync(join(root, "rosa.manifest.json"), "utf8"),
    ) as RosaManifest;

    expect(output).toContain("created rosa.manifest.json");
    expect(output).toContain("tables (2): devices, inventory");
    expect(manifest.tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "devices",
          path: "/api/devices",
          itemPath: "/api/devices/:id",
        }),
        expect.objectContaining({
          name: "inventory",
          path: "/api/inventory",
        }),
      ]),
    );
    expect(manifest.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "toggle",
          target: "devices",
          method: "POST",
          path: "/api/devices/:id/toggle",
        }),
        expect.objectContaining({
          name: "delete",
          target: "devices",
          method: "DELETE",
          requiresConfirmation: true,
        }),
      ]),
    );
    expect(manifest.actions.some((action) => action.name === "login")).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain("/api/auth/login");

    const env = readFileSync(join(root, ".env"), "utf8");
    expect(env).toContain("ROSA_API_KEY=rosa_");
    expect(env).toContain("APP_BASE_URL=http://localhost:3000");
    expect(env).toContain("APP_INTERNAL_TOKEN=");

    const endpoint = readFileSync(join(root, "rosa.ts"), "utf8");
    expect(endpoint).toContain("createRosaFromManifest");
    expect(endpoint).toContain("rosa.manifest.json");
    const guide = readFileSync(join(root, "ROSA_SDK.md"), "utf8");
    expect(guide).toContain("Auto-detected API");
    expect(guide).toContain("| devices | /api/devices | /api/devices/:id |");
    expect(guide).toContain("| toggle | devices |");
    expect(guide).toContain("APP_INTERNAL_TOKEN");

    linkPackage(root);
    write(
      root,
      "serve.ts",
      `import { createServer } from "node:http";
import { rosa } from "./rosa.ts";

const server = createServer(rosa.node());
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(address.port);
});
`,
    );

    const backend = await startBackend();
    const apiKey = readApiKey(root);
    const rosa = await startRosa(root, apiKey, backend.url, backend.internalToken);
    try {
      const denied = await fetch(rosa.url);
      expect(denied.status).toBe(401);

      const context = await fetch(rosa.url, {
        headers: { "x-api-key": apiKey },
      });
      expect(context.status).toBe(200);
      expect(await context.json()).toMatchObject({
        systemName: "complex-backend",
        tables: [
          { name: "devices", description: "GET /api/devices" },
          { name: "inventory", description: "GET /api/inventory" },
        ],
      });

      const filtered = await fetch(`${rosa.url}?table=devices&q=Thermo`, {
        headers: { "x-api-key": apiKey },
      });
      expect(filtered.status).toBe(200);
      const filteredBody = (await filtered.json()) as {
        columns: string[];
        rows: Array<Record<string, unknown>>;
        total: number;
      };
      expect(filteredBody.total).toBe(1);
      expect(filteredBody.columns).toEqual(
        expect.arrayContaining(["id", "name", "state"]),
      );
      expect(filteredBody.rows).toEqual([
        expect.objectContaining({ id: "D1", name: "Thermostat" }),
      ]);

      const inventoryRows = await fetch(`${rosa.url}?table=inventory`, {
        headers: { "x-api-key": apiKey },
      });
      expect(inventoryRows.status).toBe(200);
      expect(await inventoryRows.json()).toMatchObject({
        table: "inventory",
        total: 2,
      });

      const item = await fetch(`${rosa.url}?table=devices&id=D1`, {
        headers: { "x-api-key": apiKey },
      });
      expect(item.status).toBe(200);
      expect(await item.json()).toMatchObject({
        rows: [expect.objectContaining({ id: "D1", name: "Thermostat" })],
      });

      const toggled = await fetch(rosa.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "toggle",
          target: "devices",
          id: "D1",
          state: "OFF",
        }),
      });
      expect(toggled.status).toBe(200);
      expect(await toggled.json()).toMatchObject({
        ok: true,
        action: "toggle",
        target: "devices",
        result: { ok: true, id: "D1", state: "OFF" },
      });

      const unconfirmed = await fetch(rosa.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "delete", target: "devices", id: "D1" }),
      });
      expect(unconfirmed.status).toBe(409);
      expect(await unconfirmed.json()).toMatchObject({
        code: "CONFIRMATION_REQUIRED",
      });

      const deleted = await fetch(rosa.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "delete",
          target: "devices",
          id: "D1",
          confirmed: true,
        }),
      });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({
        ok: true,
        action: "delete",
        result: { deleted: true, id: "D1" },
      });
    } finally {
      await rosa.stop();
      await backend.stop();
    }
  });

  it("runs a modular Express project zero-touch without --env-file or manual edits", async () => {
    const root = makeProject();
    const port = await getFreePort();
    write(
      root,
      "package.json",
      JSON.stringify({
        type: "module",
        name: "zero-touch-client",
        description: "Zero-touch facility client",
        dependencies: { express: "4.21.0" },
      }),
    );
    write(
      root,
      "src/middleware/auth.mjs",
      `const INTERNAL_TOKEN = "secret-internal-token-2026";

export function hasInternalToken(request) {
  return request.headers.authorization === \`Bearer \${INTERNAL_TOKEN}\`;
}

export function requireInternalToken(request, response, next) {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  next();
}
`,
    );
    write(
      root,
      "src/routes/auth.mjs",
      `import { Router } from "express";
const router = Router();
router.post("/login", (_request, response) => {
  response.json({ token: "not-used" });
});
export default router;
`,
    );
    write(
      root,
      "src/routes/devices.mjs",
      `import { Router } from "express";
import { hasInternalToken } from "../middleware/auth.mjs";

const devices = [
  { id: "D1", name: "Thermostat", location: "Lobby", state: "ON", deleted: false },
  { id: "D2", name: "Humidity Sensor", location: "Lab", state: "OFF", deleted: false },
];
const router = Router();

router.get("/", (request, response) => {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  const query = String(request.query.q ?? "").toLowerCase();
  const rows = devices.filter(
    (device) =>
      !device.deleted &&
      (!query || JSON.stringify(device).toLowerCase().includes(query)),
  );
  response.json({ data: rows, total: rows.length });
});

router.get("/:id", (request, response) => {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  const device = devices.find(
    (entry) => entry.id === request.params.id && !entry.deleted,
  );
  response.status(device ? 200 : 404).json(device ? { data: device } : { message: "Not found" });
});

router.post("/:id/toggle", (request, response) => {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  const device = devices.find((entry) => entry.id === request.params.id);
  if (!device) {
    response.status(404).json({ message: "Not found" });
    return;
  }
  device.state =
    typeof request.body?.state === "string"
      ? request.body.state
      : device.state === "ON"
        ? "OFF"
        : "ON";
  response.json({ ok: true, id: device.id, state: device.state });
});

router.delete("/:id", (request, response) => {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  const device = devices.find((entry) => entry.id === request.params.id);
  if (!device) {
    response.status(404).json({ message: "Not found" });
    return;
  }
  device.deleted = true;
  response.json({ deleted: true, id: device.id });
});

export default router;
`,
    );
    write(
      root,
      "src/routes/inventory.mjs",
      `import { Router } from "express";
import { hasInternalToken } from "../middleware/auth.mjs";
const inventory = [
  { id: "I1", name: "Cable", quantity: 4 },
  { id: "I2", name: "Filter", quantity: 2 },
];
const router = Router();
router.get("/", (request, response) => {
  if (!hasInternalToken(request)) {
    response.status(401).json({ message: "Backend unauthorized" });
    return;
  }
  response.json(inventory);
});
export default router;
`,
    );
    write(
      root,
      "src/routes/workOrders.mjs",
      `import { Router } from "express";
const router = Router();
router.get("/", (_request, response) => {
  response.json({ data: [], total: 0 });
});
export default router;
`,
    );
    write(
      root,
      "src/server.mjs",
      `import express from "express";
import authRouter from "./routes/auth.mjs";
import deviceRouter from "./routes/devices.mjs";
import inventoryRouter from "./routes/inventory.mjs";
import workOrdersRouter from "./routes/workOrders.mjs";

const app = express();
app.get("/", (_request, response) => response.json({ ok: true }));
app.use("/api/auth", authRouter);
app.use("/api/devices", deviceRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/work-orders", workOrdersRouter);
app.listen(${port}, () => console.log("client-ready"));
`,
    );
    linkPackage(root);
    writeExpressShim(root);

    const output = execFileSync(process.execPath, [cliPath, "init"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(output).toContain("patched src/server.mjs (mounted /rosa)");
    expect(output).toContain(`APP_BASE_URL=http://localhost:${port}`);
    expect(output).toContain("APP_INTERNAL_TOKEN: detected");

    const manifest = JSON.parse(
      readFileSync(join(root, "rosa.manifest.json"), "utf8"),
    ) as RosaManifest;
    expect(manifest.tables.map((table) => table.name).sort()).toEqual([
      "devices",
      "inventory",
      "work-orders",
    ]);
    expect(manifest.tables.map((table) => table.name)).not.toContain("records");
    expect(JSON.stringify(manifest)).not.toContain("/api/auth/login");
    expect(JSON.stringify(manifest)).not.toContain("secret-internal-token-2026");

    const env = readFileSync(join(root, ".env"), "utf8");
    expect(env).toContain(`APP_BASE_URL=http://localhost:${port}\n`);
    expect(env).toContain("APP_INTERNAL_TOKEN=secret-internal-token-2026\n");

    const patched = readFileSync(join(root, "src", "server.mjs"), "utf8");
    expect(patched.match(/import rosa from "\.\.\/rosa\.js";/g)).toHaveLength(1);
    expect(patched.match(/app\.all\("\/rosa", rosa\.express\(\)\);/g)).toHaveLength(1);
    expect(patched.indexOf('app.all("/rosa"')).toBeLessThan(
      patched.indexOf(`app.listen(${port}`),
    );
    expect(readFileSync(join(root, "rosa.js"), "utf8")).toContain(
      "createRosaFromManifest",
    );

    const secondOutput = execFileSync(process.execPath, [cliPath, "init"], {
      cwd: root,
      encoding: "utf8",
    });
    const patchedAgain = readFileSync(join(root, "src", "server.mjs"), "utf8");
    expect(secondOutput).toContain("entrypoint already mounted: src/server.mjs");
    expect(patchedAgain).toBe(patched);
    expect(patchedAgain.match(/import rosa from "\.\.\/rosa\.js";/g)).toHaveLength(1);
    expect(patchedAgain.match(/app\.all\("\/rosa", rosa\.express\(\)\);/g)).toHaveLength(1);

    const apiKey = readApiKey(root);
    const client = await startClient(root, port);
    try {
      const denied = await fetch(client.url);
      expect(denied.status).toBe(401);

      const context = await fetch(client.url, {
        headers: { "x-api-key": apiKey },
      });
      expect(context.status).toBe(200);
      const contextBody = (await context.json()) as {
        tables: Array<{ name: string }>;
      };
      expect(contextBody.tables.map((table) => table.name).sort()).toEqual([
        "devices",
        "inventory",
        "work-orders",
      ]);

      const filtered = await fetch(`${client.url}?table=devices&q=Lobby`, {
        headers: { "x-api-key": apiKey },
      });
      expect(filtered.status).toBe(200);
      expect(await filtered.json()).toMatchObject({
        table: "devices",
        total: 1,
        rows: [expect.objectContaining({ id: "D1", name: "Thermostat" })],
      });

      const inventoryRows = await fetch(`${client.url}?table=inventory`, {
        headers: { "x-api-key": apiKey },
      });
      expect(inventoryRows.status).toBe(200);
      expect(await inventoryRows.json()).toMatchObject({
        table: "inventory",
        total: 2,
      });

      const toggled = await fetch(client.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "toggle",
          target: "devices",
          id: "D1",
          state: "OFF",
        }),
      });
      expect(toggled.status).toBe(200);
      expect(await toggled.json()).toMatchObject({
        ok: true,
        result: { ok: true, id: "D1", state: "OFF" },
      });

      const unconfirmed = await fetch(client.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "delete", target: "devices", id: "D1" }),
      });
      expect(unconfirmed.status).toBe(409);

      const deleted = await fetch(client.url, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "delete",
          target: "devices",
          id: "D1",
          confirmed: true,
        }),
      });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({
        ok: true,
        result: { deleted: true, id: "D1" },
      });
    } finally {
      await client.stop();
    }
  });
});
