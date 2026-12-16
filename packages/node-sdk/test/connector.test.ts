import { describe, expect, it, beforeAll } from "vitest";
import { createServer, type Server } from "node:http";
import {
  RosaError,
  createRosaConnector,
  type RosaActionPayload,
  type RosaConnector,
  type RosaExpressResponse,
  type RosaTableDefinition,
} from "../src/index";
import type { RosaFetchHandlers } from "../src/types";

const API_KEY = "test-key-1";
const KEY_2 = "test-key-2";

interface Device {
  id: number;
  code: string;
  name: string;
  location: string;
  state: string;
  status: string;
}

function seedDevices(): Device[] {
  const devices: Device[] = [
    {
      id: 1,
      code: "LMP-001",
      name: "Light Lobby 1",
      location: "Lobby",
      state: "ON",
      status: "ACTIVE",
    },
    {
      id: 2,
      code: "AC-001",
      name: "AC Meeting Room",
      location: "Meeting Room",
      state: "ON",
      status: "ACTIVE",
    },
  ];
  for (let i = 3; i <= 55; i += 1) {
    devices.push({
      id: i,
      code: `LMP-${String(i).padStart(3, "0")}`,
      name: `Light ${i}`,
      location: i % 2 === 0 ? "Lobby" : "Warehouse",
      state: i % 2 === 0 ? "OFF" : "ON",
      status: "ACTIVE",
    });
  }
  return devices;
}

interface Harness {
  rosa: RosaConnector;
  devices: Device[];
  scheduled: Array<{ action: string; at: string | null | undefined }>;
}

function createHarness(): Harness {
  const devices = seedDevices();
  const scheduled: Harness["scheduled"] = [];

  const table = (
    def: RosaTableDefinition,
  ): RosaTableDefinition => def;

  const rosa = createRosaConnector({
    apiKey: [API_KEY, KEY_2],
    systemName: "Building Facility Monitoring",
    systemDescription: "Facility monitoring and control",
    monitoredAssets: ["Lamp", "AC", "Sparepart"],
    tables: [
      table({
        name: "devices",
        description: "Device list",
        columns: ["id", "code", "name", "location", "state", "status"],
        query: () => devices.map((device) => ({ ...device })),
      }),
      table({
        name: "inventory",
        description: "Spare part stock",
        columns: ["id", "code", "name", "quantity", "location"],
        query: () => [
          {
            id: 11,
            code: "SP-001",
            name: "Lamp Ballast",
            quantity: 8,
            location: "Warehouse",
          },
          {
            id: 12,
            code: "SP-002",
            name: "AC Filter",
            quantity: 3,
            location: "Warehouse",
          },
        ],
      }),
      table({
        name: "logs",
        description: "Pre-paginated history",
        columns: ["id", "message"],
        query: ({ page, pageSize }) => ({
          total: 3,
          rows: Array.from(
            { length: Math.min(pageSize, Math.max(0, 3 - (page - 1) * pageSize)) },
            (_, index) => ({
              id: (page - 1) * pageSize + index + 1,
              message: `event ${index + 1}`,
            }),
          ),
        }),
      }),
      table({
        name: "duplicates",
        description: "Duplicate ids",
        columns: ["id", "name"],
        query: () => [
          { id: "DUP", name: "A" },
          { id: "DUP", name: "B" },
        ],
      }),
    ],
    actions: [
      {
        name: "beep",
        target: "buzzer",
        label: "Beep Buzzer",
        description: "Beep N times with a configurable interval",
        handler: (payload) => {
          scheduled.push({ action: "beep", at: payload.scheduledAt });
          return {
            code: payload.id,
            beeps: payload.count,
            interval: payload.interval,
            scheduledAt: payload.scheduledAt ?? null,
          };
        },
      },
      {
        name: "shutdown",
        target: "system",
        label: "Shutdown System",
        description: "Stop the whole facility system",
        requiresConfirmation: true,
        handler: () => ({ stopped: true }),
      },
    ],
    onAction: {
      handler: (payload: RosaActionPayload) => {
        if (payload.action === "toggle") {
          const device = devices.find(
            (item) =>
              String(item.id) === String(payload.id) ||
              String(item.code) === String(payload.id),
          );
          if (!device) throw RosaError.notFound("Unknown device");
          device.state = payload.state === "OFF" ? "OFF" : "ON";
          return { code: device.code, name: device.name, state: device.state };
        }
        if (payload.action === "delete") {
          return { deleted: payload.id };
        }
        if (payload.action === "lock") {
          throw RosaError.forbidden();
        }
        if (payload.action === "explode") {
          throw new Error("secret stack detail");
        }
        throw RosaError.badRequest(`Unknown action: ${payload.action}`);
      },
      requiresConfirmation: (payload) => payload.action === "delete",
    },
  });

  return { rosa, devices, scheduled };
}

function call(
  rosa: RosaConnector,
  method: string,
  url: string,
  options: { key?: string | null; body?: unknown; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key !== null) headers["x-api-key"] = options.key ?? API_KEY;
  return rosa.handleRequest({
    method,
    url,
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

function post(rosa: RosaConnector, body: unknown, key?: string | null) {
  return call(rosa, "POST", "/rosa", { body, ...(key === undefined ? {} : { key }) });
}

describe("ROSA connector — go-live checklist", () => {
  let harness: Harness;
  let rosa: RosaConnector;

  beforeAll(() => {
    harness = createHarness();
    rosa = harness.rosa;
  });

  it("1. GET /rosa without table returns full system context", async () => {
    const res = await call(rosa, "GET", "/rosa");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      systemName: "Building Facility Monitoring",
      systemDescription: "Facility monitoring and control",
      tables: [
        { name: "devices", description: "Device list" },
        { name: "inventory", description: "Spare part stock" },
        { name: "logs", description: "Pre-paginated history" },
        { name: "duplicates", description: "Duplicate ids" },
      ],
      monitoredAssets: ["Lamp", "AC", "Sparepart"],
      actions: [
        {
          name: "beep",
          target: "buzzer",
          label: "Beep Buzzer",
          description: "Beep N times with a configurable interval",
        },
        {
          name: "shutdown",
          target: "system",
          label: "Shutdown System",
          description: "Stop the whole facility system",
        },
      ],
    });
  });

  it("2. GET /rosa?table=... returns paginated rows in column order", async () => {
    const res = await call(rosa, "GET", "/rosa?table=devices");
    expect(res.status).toBe(200);
    const body = res.body as {
      table: string;
      columns: string[];
      rows: Array<Record<string, unknown>>;
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
    };
    expect(body.table).toBe("devices");
    expect(body.columns).toEqual([
      "id",
      "code",
      "name",
      "location",
      "state",
      "status",
    ]);
    expect(body.rows).toHaveLength(20);
    expect(Object.keys(body.rows[0]!)).toEqual(body.columns);
    expect(body.rows[0]).toEqual({
      id: 1,
      code: "LMP-001",
      name: "Light Lobby 1",
      location: "Lobby",
      state: "ON",
      status: "ACTIVE",
    });
    expect(body.total).toBe(55);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(20);
    expect(body.totalPages).toBe(3);

    const logs = await call(rosa, "GET", "/rosa?table=logs&pageSize=2&page=2");
    expect(logs.status).toBe(200);
    expect(logs.body).toEqual({
      table: "logs",
      columns: ["id", "message"],
      rows: [{ id: 3, message: "event 1" }],
      total: 3,
      page: 2,
      pageSize: 2,
      totalPages: 2,
    });
  });

  it("3. POST handles standard, custom, and confirmed actions", async () => {
    const toggle = await post(rosa, {
      action: "toggle",
      target: "device",
      id: "LMP-001",
      state: "OFF",
    });
    expect(toggle.status).toBe(200);
    expect(toggle.body).toEqual({
      ok: true,
      action: "toggle",
      target: "device",
      requiresConfirmation: false,
      result: { code: "LMP-001", name: "Light Lobby 1", state: "OFF" },
    });

    const beep = await post(rosa, {
      action: "beep",
      target: "buzzer",
      id: "BUZ-001",
      count: 5,
      interval: 250,
      scheduledAt: "2026-12-14T10:00:00.000Z",
    });
    expect(beep.status).toBe(200);
    expect(beep.body).toEqual({
      ok: true,
      action: "beep",
      target: "buzzer",
      requiresConfirmation: false,
      result: {
        code: "BUZ-001",
        beeps: 5,
        interval: 250,
        scheduledAt: "2026-12-14T10:00:00.000Z",
      },
    });

    const reject = await post(rosa, {
      action: "delete",
      target: "device",
      id: "LMP-002",
    });
    expect(reject.status).toBe(409);
    expect(reject.body).toEqual({
      error: true,
      code: "CONFIRMATION_REQUIRED",
      message:
        "Action requires explicit confirmation. Retry with confirmed: true.",
    });

    const retry = await post(rosa, {
      action: "delete",
      target: "device",
      id: "LMP-002",
      confirmed: true,
    });
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({
      ok: true,
      action: "delete",
      target: "device",
      requiresConfirmation: true,
      result: { deleted: "LMP-002" },
    });

    const customConfirm = await post(rosa, {
      action: "shutdown",
      target: "system",
    });
    expect(customConfirm.status).toBe(409);
  });

  it("4. x-api-key is required on GET and POST, and supports key rotation", async () => {
    const missingGet = await call(rosa, "GET", "/rosa", { key: null });
    expect(missingGet.status).toBe(401);
    expect(missingGet.body).toEqual({
      error: true,
      code: "UNAUTHORIZED",
      message: "Invalid or missing API key",
    });

    const wrongGet = await call(rosa, "GET", "/rosa?table=devices", { key: "nope" });
    expect(wrongGet.status).toBe(401);

    const missingPost = await post(
      rosa,
      { action: "beep", target: "buzzer" },
      "nope",
    );
    expect(missingPost.status).toBe(401);

    const rotated = await call(rosa, "GET", "/rosa", {
      key: null,
      headers: { "X-Api-Key": KEY_2 },
    });
    expect(rotated.status).toBe(200);

    const secondHarness = createRosaConnector({
      apiKey: async (key) => key === "db-key",
      systemName: "Async",
      systemDescription: "Async validator",
      tables: [],
    });
    expect((await call(secondHarness, "GET", "/rosa", { key: "db-key" })).status).toBe(200);
    expect((await call(secondHarness, "GET", "/rosa", { key: "bad" })).status).toBe(401);
  });

  it("5. pagination fields are accurate and pageSize is clamped to 50", async () => {
    const page2 = await call(rosa, "GET", "/rosa?table=devices&page=2&pageSize=50");
    expect(page2.status).toBe(200);
    expect(page2.body).toMatchObject({
      total: 55,
      page: 2,
      pageSize: 50,
      totalPages: 2,
    });
    expect((page2.body as { rows: unknown[] }).rows).toHaveLength(5);

    const clamped = await call(rosa, "GET", "/rosa?table=devices&pageSize=999");
    expect(clamped.status).toBe(200);
    expect(clamped.body).toMatchObject({ pageSize: 50, totalPages: 2 });

    for (const query of [
      "page=0",
      "page=-2",
      "page=abc",
      "page=1.5",
      "pageSize=0",
      "pageSize=abc",
      "pageSize=-3",
    ]) {
      const res = await call(rosa, "GET", `/rosa?table=devices&${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body).toEqual({
        error: true,
        code: "BAD_REQUEST",
        message: expect.any(String),
      });
    }
  });

  it("6. q search and id lookup work, unknown table/id return 404", async () => {
    const search = await call(rosa, "GET", "/rosa?table=devices&q=LOBBY");
    expect(search.status).toBe(200);
    expect(search.body).toMatchObject({ total: 27 });
    expect(
      (search.body as { rows: Array<Record<string, unknown>> }).rows.every((row) =>
        String(row.location).toLowerCase().includes("lobby"),
      ),
    ).toBe(true);

    const byCode = await call(rosa, "GET", "/rosa?table=devices&id=LMP-001");
    expect(byCode.body).toMatchObject({ total: 1, totalPages: 1 });
    expect((byCode.body as { rows: unknown[] }).rows).toEqual([
      {
        id: 1,
        code: "LMP-001",
        name: "Light Lobby 1",
        location: "Lobby",
        state: "OFF",
        status: "ACTIVE",
      },
    ]);

    const byId = await call(rosa, "GET", "/rosa?table=inventory&id=12");
    expect(byId.body).toMatchObject({ total: 1 });
    expect((byId.body as { rows: Array<{ code: string }> }).rows[0]!.code).toBe(
      "SP-002",
    );

    const missingTable = await call(rosa, "GET", "/rosa?table=unknown");
    expect(missingTable.status).toBe(404);
    expect(missingTable.body).toMatchObject({ error: true, code: "NOT_FOUND" });

    const missingId = await call(rosa, "GET", "/rosa?table=devices&id=LMP-999");
    expect(missingId.status).toBe(404);
    expect(missingId.body).toMatchObject({ error: true, code: "NOT_FOUND" });

    const multiple = await call(rosa, "GET", "/rosa?table=duplicates&id=DUP");
    expect(multiple.status).toBe(500);
    expect(multiple.body).toMatchObject({
      error: true,
      code: "INTERNAL_ERROR",
    });
  });

  it("6b. scheduledAt must be a valid ISO 8601 date-time with timezone", async () => {
    const invalidValues: unknown[] = [
      "2026-12-14",
      "2026-12-14T10:00:00",
      "not-a-date",
      "2026-02-30T10:00:00Z",
      "2026-12-14T24:00:00Z",
      "2026-12-14T10:00:00+15:00",
      123,
      {},
    ];

    for (const scheduledAt of invalidValues) {
      const before = harness.scheduled.length;
      const res = await post(rosa, {
        action: "beep",
        target: "buzzer",
        scheduledAt,
      });
      expect(res.status, String(scheduledAt)).toBe(400);
      expect(res.body).toEqual({
        error: true,
        code: "BAD_REQUEST",
        message: expect.any(String),
      });
      expect(harness.scheduled.length).toBe(before);
    }

    const valid = "2026-12-14T10:00:00+07:00";
    const accepted = await post(rosa, {
      action: "beep",
      target: "buzzer",
      scheduledAt: valid,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      ok: true,
      result: { scheduledAt: valid },
    });
    expect(harness.scheduled.at(-1)).toEqual({ action: "beep", at: valid });

    const nullValue = await post(rosa, {
      action: "beep",
      target: "buzzer",
      scheduledAt: null,
    });
    expect(nullValue.status).toBe(200);
    expect(nullValue.body).toMatchObject({ result: { scheduledAt: null } });
    expect(harness.scheduled.at(-1)).toEqual({ action: "beep", at: null });
  });

  it("7. every error follows { error, code, message }", async () => {
    const badJson = await call(rosa, "POST", "/rosa", { body: "{not json" });
    expect(badJson.status).toBe(400);
    expect(badJson.body).toEqual({
      error: true,
      code: "BAD_REQUEST",
      message: "Request body must be valid JSON",
    });

    const missingAction = await post(rosa, { target: "device" });
    expect(missingAction.status).toBe(400);
    expect(missingAction.body).toMatchObject({
      error: true,
      code: "BAD_REQUEST",
    });

    const badTarget = await post(rosa, { action: "toggle", target: 42 });
    expect(badTarget.status).toBe(400);

    const forbidden = await post(rosa, { action: "lock", target: "device" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({
      error: true,
      code: "FORBIDDEN",
      message: "The action isn't permitted",
    });

    const unknownAction = await post(rosa, {
      action: "teleport",
      target: "device",
    });
    expect(unknownAction.status).toBe(400);
    expect(unknownAction.body).toMatchObject({ code: "BAD_REQUEST" });

    const internal = await post(rosa, { action: "explode", target: "device" });
    expect(internal.status).toBe(500);
    expect(internal.body).toEqual({
      error: true,
      code: "INTERNAL_ERROR",
      message: "Unexpected server error",
    });
    expect(JSON.stringify(internal.body)).not.toContain("secret");

    const method = await call(rosa, "PUT", "/rosa", { key: null });
    expect(method.status).toBe(405);
    expect(method.body).toEqual({
      error: true,
      code: "BAD_REQUEST",
      message: "Method not allowed",
    });
  });

  it("8. only declared custom actions appear in context", async () => {
    const res = await call(rosa, "GET", "/rosa");
    const actions = (res.body as { actions: Array<{ name: string; target: string }> })
      .actions;
    expect(actions.map((action) => `${action.name}:${action.target}`)).toEqual([
      "beep:buzzer",
      "shutdown:system",
    ]);
    for (const standard of ["toggle", "update", "create", "delete", "adjust"]) {
      expect(actions.some((action) => action.name === standard)).toBe(false);
    }
  });
});

describe("ROSA connector — adapters", () => {
  let harness: Harness;
  let rosa: RosaConnector;

  beforeAll(() => {
    harness = createHarness();
    rosa = harness.rosa;
  });

  it("fetch() and handleFetch() speak Web Standard Request/Response", async () => {
    const handlers: RosaFetchHandlers = rosa.fetch();
    const context = await handlers.GET(
      new Request("http://localhost/rosa", {
        headers: { "x-api-key": API_KEY },
      }),
    );
    expect(context.status).toBe(200);
    expect(context.headers.get("content-type")).toContain("application/json");
    expect((await context.json()) as { systemName: string }).toMatchObject({
      systemName: "Building Facility Monitoring",
    });

    const failed = await handlers.GET(new Request("http://localhost/rosa"));
    expect(failed.status).toBe(401);

    const action = await handlers.POST(
      new Request("http://localhost/rosa", {
        method: "POST",
        headers: { "x-api-key": API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ action: "toggle", target: "device", id: 1, state: "OFF" }),
      }),
    );
    expect(action.status).toBe(200);
    expect(await action.json()).toMatchObject({
      ok: true,
      result: { code: "LMP-001", state: "OFF" },
    });

    const direct = await rosa.handleFetch(
      new Request("http://localhost/rosa?table=logs", {
        headers: { "x-api-key": API_KEY },
      }),
    );
    expect(direct.status).toBe(200);
  });

  it("express() handles parsed bodies, raw bodies, and passes through other paths", async () => {
    const middleware = rosa.express();
    const makeRes = () => {
      const state: { status?: number; body?: unknown; headers: Record<string, string> } = {
        headers: {},
      };
      const res: RosaExpressResponse = {
        status(code) {
          state.status = code;
          return res;
        },
        json(body) {
          state.body = body;
          return res;
        },
        setHeader(name, value) {
          state.headers[name] = value;
        },
        end(body) {
          state.body = body ? JSON.parse(body) : undefined;
          return res;
        },
      };
      return { res, state };
    };

    const get = makeRes();
    await middleware(
      { method: "GET", originalUrl: "/rosa", headers: { "x-api-key": API_KEY } },
      get.res,
    );
    expect(get.state.status).toBe(200);
    expect(get.state.body).toMatchObject({ systemName: "Building Facility Monitoring" });

    const parsed = makeRes();
    await middleware(
      {
        method: "POST",
        url: "/rosa",
        headers: { "x-api-key": API_KEY },
        body: { action: "toggle", target: "device", id: "LMP-003", state: "OFF" },
      },
      parsed.res,
    );
    expect(parsed.state.status).toBe(200);
    expect(parsed.state.body).toMatchObject({ ok: true, target: "device" });

    const raw = makeRes();
    await middleware(
      {
        method: "POST",
        url: "/rosa",
        headers: { "x-api-key": API_KEY },
        body: JSON.stringify({ action: "beep", target: "buzzer", count: 2 }),
      },
      raw.res,
    );
    expect(raw.state.status).toBe(200);
    expect(raw.state.body).toMatchObject({
      ok: true,
      result: { beeps: 2 },
    });

    let passed = false;
    await middleware(
      { method: "GET", originalUrl: "/health", headers: {} },
      makeRes().res,
      () => {
        passed = true;
      },
    );
    expect(passed).toBe(true);
  });

  it("node() serves a plain node:http server", async () => {
    let server: Server | undefined;
    try {
      server = createServer(rosa.node());
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No port");
      const base = `http://127.0.0.1:${address.port}/rosa`;

      const context = await fetch(base, { headers: { "x-api-key": API_KEY } });
      expect(context.status).toBe(200);
      expect(await context.json()).toMatchObject({
        systemName: "Building Facility Monitoring",
      });

      const unauthorized = await fetch(base);
      expect(unauthorized.status).toBe(401);

      const action = await fetch(base, {
        method: "POST",
        headers: { "x-api-key": API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ action: "toggle", target: "device", id: "LMP-001", state: "ON" }),
      });
      expect(action.status).toBe(200);
      expect(await action.json()).toMatchObject({
        ok: true,
        result: { code: "LMP-001", state: "ON" },
      });
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });
});

describe("ROSA connector — configuration edges", () => {
  it("relative base paths and omitted optional context fields", async () => {
    const rosa = createRosaConnector({
      apiKey: "k",
      basePath: "api/rosa/",
      systemName: "Minimal",
      systemDescription: "Minimal system",
      tables: [
        {
          name: "items",
          description: "Items",
          query: () => [{ name: "A", extra: 1 }],
        },
      ],
    });

    const context = await call(rosa, "GET", "/api/rosa", { key: "k" });
    expect(context.status).toBe(200);
    expect(context.body).not.toHaveProperty("monitoredAssets");
    expect(context.body).not.toHaveProperty("actions");

    const rows = await call(rosa, "GET", "/api/rosa?table=items", { key: "k" });
    expect(rows.body).toMatchObject({
      columns: ["name", "extra"],
      rows: [{ name: "A", extra: 1 }],
      total: 1,
      totalPages: 1,
    });

    const outside = await call(rosa, "GET", "/other", { key: "k" });
    expect(outside.status).toBe(404);
  });

  it("unknown action or unmatched target without fallback returns 400", async () => {
    const rosa = createRosaConnector({
      apiKey: "k",
      systemName: "Strict",
      systemDescription: "No fallback",
      tables: [],
      actions: [
        {
          name: "beep",
          target: "buzzer",
          label: "Beep",
          description: "Beep",
          handler: () => ({ ok: true }),
        },
      ],
    });

    const unknown = await post(rosa, { action: "teleport", target: "device" }, "k");
    expect(unknown.status).toBe(400);
    expect(unknown.body).toEqual({
      error: true,
      code: "BAD_REQUEST",
      message: expect.any(String),
    });

    const mismatch = await post(rosa, { action: "beep", target: "device" }, "k");
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toMatchObject({ code: "BAD_REQUEST" });
  });

  it("onError receives unexpected exceptions", async () => {
    const seen: unknown[] = [];
    const rosa = createRosaConnector({
      apiKey: "k",
      systemName: "Errors",
      systemDescription: "Error sink",
      tables: [],
      onAction: () => {
        throw new Error("boom");
      },
      onError: (error) => seen.push(error),
    });
    const res = await post(rosa, { action: "run", target: "job" }, "k");
    expect(res.status).toBe(500);
    expect(seen).toHaveLength(1);
  });
});
