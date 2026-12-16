import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanProject } from "../src/scanner";

const roots: string[] = [];

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "rosa-scan-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("scanProject", () => {
  it("merges OpenAPI tables, item paths, columns, and destructive actions", () => {
    const root = makeProject();
    write(
      root,
      "openapi.json",
      JSON.stringify({
        openapi: "3.0.0",
        paths: {
          "/api/devices": {
            get: {
              summary: "List devices",
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: {
                        type: "array",
                        items: { $ref: "#/components/schemas/Device" },
                      },
                    },
                  },
                },
              },
            },
            post: { summary: "Create device" },
          },
          "/api/devices/{id}": {
            get: { summary: "Read device" },
            delete: { summary: "Delete device" },
          },
          "/api/auth/login": {
            post: { summary: "Login" },
          },
        },
        components: {
          schemas: {
            Device: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                state: { type: "string" },
              },
            },
          },
        },
      }),
    );

    const manifest = scanProject(root);

    expect(manifest.tables).toEqual([
      {
        name: "devices",
        description: "List devices",
        path: "/api/devices",
        itemPath: "/api/devices/:id",
        columns: ["id", "name", "state"],
      },
    ]);
    expect(manifest.actions.map((action) => action.name)).toEqual([
      "create",
      "delete",
    ]);
    const remove = manifest.actions.find((action) => action.name === "delete");
    expect(remove?.method).toBe("DELETE");
    expect(remove?.requiresConfirmation).toBe(true);
    expect(JSON.stringify(manifest)).not.toContain("/api/auth/login");
  });

  it("extracts Prisma scalar fields and skips relations", () => {
    const root = makeProject();
    write(
      root,
      "prisma/schema.prisma",
      `model Device {
  id Int @id
  code String
  state String
  readings Reading[]
}

model Reading {
  id Int @id
  value Float
  device Device @relation(fields: [deviceId], references: [id])
  deviceId Int
}
`,
    );

    const manifest = scanProject(root);

    expect(manifest.tables.find((table) => table.name === "devices")).toEqual({
      name: "devices",
      description: "Device records",
      path: "/api/devices",
      columns: ["id", "code", "state"],
    });
    expect(
      manifest.tables.find((table) => table.name === "devices")?.columns,
    ).not.toContain("readings");
  });

  it("scans Next.js App Router exports and converts params", () => {
    const root = makeProject();
    write(
      root,
      "src/app/api/devices/route.ts",
      `export async function GET() {}
export async function POST() {}
export async function DELETE() {}
`,
    );
    write(
      root,
      "src/app/api/devices/[id]/route.ts",
      `export async function GET() {}
export async function PATCH() {}
`,
    );

    const manifest = scanProject(root);
    const table = manifest.tables.find((entry) => entry.name === "devices");

    expect(table?.path).toBe("/api/devices");
    expect(table?.itemPath).toBe("/api/devices/:id");
    expect(
      manifest.actions.map((action) => action.name),
    ).toEqual(expect.arrayContaining(["create", "delete", "update"]));
    expect(manifest.actions).toHaveLength(3);
    expect(
      manifest.actions.find((action) => action.name === "delete")
        ?.requiresConfirmation,
    ).toBe(true);
  });

  it("applies Express mount prefixes from imported routers", () => {
    const root = makeProject();
    write(
      root,
      "routes/devices.ts",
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
      "server.ts",
      `import deviceRouter from "./routes/devices";
app.use("/api/devices", deviceRouter);
`,
    );

    const manifest = scanProject(root);
    const table = manifest.tables.find((entry) => entry.name === "devices");

    expect(table?.path).toBe("/api/devices");
    expect(table?.itemPath).toBe("/api/devices/:id");
    expect(manifest.actions.find((action) => action.name === "toggle")).toMatchObject({
      target: "devices",
      method: "POST",
      path: "/api/devices/:id/toggle",
    });
    expect(
      manifest.actions.find((action) => action.name === "delete")
        ?.requiresConfirmation,
    ).toBe(true);
  });

  it("maps modular Express .mjs entry mounts without records fallback", () => {
    const root = makeProject();
    write(
      root,
      "package.json",
      JSON.stringify({ name: "modular-client", type: "module" }),
    );
    write(
      root,
      "src/middleware/auth.mjs",
      `const INTERNAL_TOKEN = "secret-internal-token-2026";\nexport function requireInternalToken() {}\n`,
    );
    write(
      root,
      "src/routes/auth.mjs",
      `import { Router } from "express";
const router = Router();
router.post("/login", () => {});
export default router;
`,
    );
    write(
      root,
      "src/routes/devices.mjs",
      `import { Router } from "express";
const router = Router();
router.get("/", () => {});
router.get("/:id", () => {});
export default router;
`,
    );
    write(
      root,
      "src/routes/inventory.mjs",
      `import { Router } from "express";
const router = Router();
router.get("/", () => {});
export default router;
`,
    );
    write(
      root,
      "src/routes/workOrders.mjs",
      `import { Router } from "express";
const router = Router();
router.get("/", () => {});
export default router;
`,
    );
    write(
      root,
      "src/server.mjs",
      `import express from "express";
import devicesRouter from "./routes/devices.mjs";
import inventoryRouter from "./routes/inventory.mjs";
import workOrdersRouter from "./routes/workOrders.mjs";
import authRouter from "./routes/auth.mjs";

const app = express();
const api = express.Router();
app.get("/", (_req, res) => res.json({ ok: true }));
app.get("/metrics", (_req, res) => res.type("text/plain").send("ok"));
app.post("/ops/webhooks/vendor-callback", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRouter);
app.use("/api/devices", devicesRouter);
api.use("/inventory", inventoryRouter);
app.use("/api", api);
app.use("/api/work-orders", workOrdersRouter);
app.listen(3000);
`,
    );

    const manifest = scanProject(root);
    const paths = Object.fromEntries(
      manifest.tables.map((table) => [table.name, table.path]),
    );

    expect(paths).toMatchObject({
      devices: "/api/devices",
      inventory: "/api/inventory",
      "work-orders": "/api/work-orders",
    });
    expect(manifest.tables.map((table) => table.name)).not.toContain("records");
    expect(
      manifest.tables.find((table) => table.name === "devices")?.itemPath,
    ).toBe("/api/devices/:id");
    expect(JSON.stringify(manifest.tables)).not.toContain("/api/auth/login");
    expect(manifest.tables.map((table) => table.path)).not.toContain(
      "/metrics",
    );
    expect(manifest.actions.map((action) => action.path)).not.toContain(
      "/ops/webhooks/vendor-callback",
    );
    expect(manifest).toMatchObject({
      detectedPort: 3000,
      detectedInternalToken: "secret-internal-token-2026",
      entrypointFile: "src/server.mjs",
      moduleType: "esm",
      expressVarName: "app",
    });
  });

  it("prefers .env port and token over source fallback", () => {
    const root = makeProject();
    write(root, ".env", "PORT=4100\nINTERNAL_TOKEN=env-token-2026\n");
    write(
      root,
      "server.js",
      `const express = require("express");
const app = express();
app.get("/api/devices", () => {});
app.listen(3000);
`,
    );

    const manifest = scanProject(root);

    expect(manifest).toMatchObject({
      detectedPort: 4100,
      detectedInternalToken: "env-token-2026",
      entrypointFile: "server.js",
      moduleType: "cjs",
      expressVarName: "app",
    });
  });

  it("uses the route file name when no mount prefix is found", () => {
    const root = makeProject();
    write(
      root,
      "src/routes/workOrders.mjs",
      `import { Router } from "express";
const router = Router();
router.get("/", () => {});
router.get("/:id", () => {});
export default router;
`,
    );

    const manifest = scanProject(root);
    const table = manifest.tables.find(
      (entry) => entry.name === "work-orders",
    );

    expect(table?.path).toBe("/api/work-orders");
    expect(table?.itemPath).toBe("/api/work-orders/:id");
    expect(manifest.tables.map((entry) => entry.name)).not.toContain("records");
  });

  it("scans Laravel prefixes and apiResource routes", () => {
    const root = makeProject();
    write(
      root,
      "routes/api.php",
      `<?php
Route::prefix('v1')->group(function () {
    Route::get('/devices', [DeviceController::class, 'index']);
    Route::post('/devices', [DeviceController::class, 'store']);
    Route::get('/devices/{device}', [DeviceController::class, 'show']);
    Route::delete('/devices/{device}', [DeviceController::class, 'destroy']);
});
Route::get('/inventory', [InventoryController::class, 'index']);
Route::apiResource('sensors', SensorController::class);
`,
    );

    const manifest = scanProject(root);

    expect(
      manifest.tables.find((entry) => entry.name === "devices"),
    ).toMatchObject({
      path: "/api/v1/devices",
      itemPath: "/api/v1/devices/:device",
    });
    expect(
      manifest.tables.find((entry) => entry.name === "sensors"),
    ).toMatchObject({
      path: "/api/sensors",
      itemPath: "/api/sensors/:id",
    });
    expect(
      manifest.tables.find((entry) => entry.name === "inventory")?.path,
    ).toBe("/api/inventory");
    expect(
      manifest.actions.find(
        (action) => action.target === "devices" && action.name === "delete",
      )?.requiresConfirmation,
    ).toBe(true);
    expect(
      manifest.actions.find((action) => action.target === "sensors" && action.name === "create"),
    ).toBeDefined();
  });

  it("returns an empty manifest for an empty project", () => {
    const root = makeProject();
    const manifest = scanProject(root);

    expect(manifest.tables).toEqual([]);
    expect(manifest.actions).toEqual([]);
    expect(manifest.systemName).toBe("ROSA Auto-Scan");
  });
});
