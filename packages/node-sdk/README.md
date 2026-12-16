# @hydtech/rosa-sdk

Zero-dependency, framework-agnostic SDK for connecting HTTP/JSON systems to
ROSA AI by PT Halcom Padang. It handles `x-api-key` validation, system context,
table queries, actions, pagination, confirmations, `scheduledAt` validation, and
standard error envelopes.

Version 1.2 adds Zero-Touch Integration: `init` detects the server port and
internal token, writes `.env`, and mounts `/rosa` into a detected Express
entrypoint. The generated runtime loads `.env` automatically, so the client
server keeps starting with its normal command.

Node 20+.

## Quick Start

### 1. Install

```bash
npm install @hydtech/rosa-sdk
```

### 2. Initialize

```bash
npx rosa-sdk init
```

`npx rosa-connector init` remains available as a compatibility alias.

For Express projects, `init` is zero-touch. It detects the entrypoint
(`src/server.mjs`, `server.js`, `src/app.ts`, and similar), the listen port, and
a literal internal Bearer token in middleware or `.env`. It then:

- writes `.env` with `ROSA_API_KEY`, `APP_BASE_URL=http://localhost:<port>`, and
  `APP_INTERNAL_TOKEN` when a token is detected;
- writes the connector at the project root (`rosa.js`, `rosa.cjs`, or `rosa.ts`);
- inserts the connector import and
  `app.all("/rosa", rosa.express());` before `app.listen(...)`.

The patch is idempotent. Running `init` or `init --force` again does not duplicate
the import or mount. Pass `--no-patch` to skip entrypoint changes.

The CLI scans the current project without executing application code. When it
finds endpoints, it creates:

| File | Purpose |
| --- | --- |
| `rosa.manifest.json` | Auto-detected tables, item paths, actions, and backend paths |
| `rosa-server.mjs` | Standalone Node server that reads the manifest and listens on port `3005` |
| `src/app/rosa/route.ts` | Next.js App Router endpoint, or `app/rosa/route.ts` when `src/app` is absent |
| `rosa.ts` | Express connector in TypeScript projects |
| `rosa.js` / `rosa.cjs` | Express connector in JavaScript projects |
| `.env` | `ROSA_API_KEY`, `APP_BASE_URL`, and `APP_INTERNAL_TOKEN` |
| `.gitignore` | Ensures `.env` is ignored |
| `ROSA_SDK.md` | Setup, curl examples, detected tables/actions, and go-live checklist |

If no API source is detected, `init` falls back to the standard starter template
with an empty `tables` array.

Existing endpoint files, `rosa.manifest.json`, and `ROSA_SDK.md` are skipped
unless `--force` is used. `--force` replaces them without a backup, but keeps
existing `.env` values and `ROSA_API_KEY`. The entrypoint patch is still
idempotent with `--force`.

### 3. Run

Use the project's normal command. The generated runtime loads `.env`
automatically when `ROSA_API_KEY`, `APP_BASE_URL`, or `APP_INTERNAL_TOKEN` is not
already present in `process.env`.

```bash
node rosa-server.mjs        # standalone Node endpoint on port 3005
node src/server.mjs         # patched Express app, mounted at /rosa
npm start                   # Express app's existing start script
npm run dev                 # Next.js app with the generated route
```

No environment-file flag and no manual entrypoint edit are required. If the
entrypoint was skipped with `--no-patch`, mount the connector manually:

```ts
import rosa from "./rosa.js";
app.all("/rosa", rosa.express());
```

### 4. Sync after route changes

```bash
npx rosa-sdk sync
```

`sync` rescans the project and updates `rosa.manifest.json` without touching
`.env` or the generated endpoint. It prints the detected tables and actions.

## Auto-Scan Sources

The scanner reads static files only. It does not import or run client code.

| Source | Detected data |
| --- | --- |
| `openapi.json`, `swagger.json` | Paths, methods, summaries, response columns |
| `prisma/schema.prisma` | Models and scalar fields |
| `app/api/**/route.{ts,js,mjs}`, `src/app/api/**`, `pages/api/**` | Exported `GET`, `POST`, `PUT`, `PATCH`, `DELETE` handlers |
| `routes/**`, `src/routes/**`, `src/controllers/**`, `server.*`, `app.*`, `index.*` | Express, Fastify, Hono route calls and mount prefixes |
| `routes/api.php` | Laravel routes, `apiResource`, and `prefix(...)` groups |

Mapping rules:

- `GET` collection paths become `tables[]`; a matching `GET /resource/:id`
  becomes `itemPath`.
- `POST`, `PUT`, `PATCH`, and `DELETE` become `actions[]` with `method` and
  `path`.
- `DELETE` and destructive action names (`delete`, `remove`, `destroy`, `reset`,
  `cancel`, `shutdown`) automatically set `requiresConfirmation: true`.
- Sensitive and operational paths are excluded, including `/auth`, `/login`,
  `/logout`, `/oauth`, `/sso`, `/token`, `/password`, `/reset-password`,
  `/register`, `/webhook*`, `/callback*`, `/health*`, `/healthz`, `/livez`,
  `/readyz`, `/metrics`, `/metric`, `/prometheus`, `/ping`, `/status`,
  `/favicon.ico`, and `/rosa`.
- `GET /` is ignored when at least one more specific `GET` resource exists, so
  a health or welcome route does not create a stray `records` table.

The scanner also returns project metadata used by zero-touch init:
`detectedPort`, `detectedInternalToken`, `entrypointFile`, `moduleType`, and
`expressVarName`. `detectedInternalToken` is returned by `scanProject` but is not
written into `rosa.manifest.json`.

## Manifest Runtime

Generated endpoints use `createRosaFromManifest`:

```ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRosaFromManifest } from "@hydtech/rosa-sdk";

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
```

`createRosaFromManifest` calls `process.loadEnvFile` when available and falls
back to a small `.env` parser otherwise. Existing `process.env` values win, so
explicit deployment configuration still overrides `.env`.

Environment variables:

| Variable | Purpose |
| --- | --- |
| `ROSA_API_KEY` | Key ROSA sends to this connector as `x-api-key` |
| `APP_BASE_URL` | Client backend base URL, for example `http://localhost:3000` |
| `APP_INTERNAL_TOKEN` | Optional; sent to the backend as `Authorization: Bearer <token>` |

The manifest runtime forwards `q`, `page`, and `pageSize` to collection paths and
calls `itemPath` when `id` is provided. It accepts backend responses shaped as:

- A raw array
- `{ data: [...] }`, `{ items: [...] }`, `{ rows: [...] }`, or `{ results: [...] }`
- `{ data: [...], total: 50 }` or `{ data: [...], meta: { total: 50 } }`

Columns are derived from the first row when the manifest has no `columns`.
Action paths replace `:id` and other `:param` placeholders from the request
payload; the remaining payload is sent as JSON for `POST`, `PUT`, and `PATCH`.

## Manual Configuration

The original API remains available:

```ts
import { createRosaConnector } from "@hydtech/rosa-sdk";

export const rosa = createRosaConnector({
  apiKey: process.env.ROSA_API_KEY ?? "",
  systemName: "Building Facility Monitoring",
  systemDescription: "Facility monitoring and control",
  monitoredAssets: ["Lamp", "AC"],
  tables: [
    {
      name: "devices",
      description: "Device list",
      columns: ["id", "code", "name", "location", "state"],
      query: () => db.devices.findMany(),
    },
  ],
  actions: [
    {
      name: "beep",
      target: "buzzer",
      label: "Beep Buzzer",
      description: "Beep N times",
      handler: ({ id, count }) => ({
        code: id,
        beeps: Number(count ?? 1),
      }),
    },
  ],
});
```

### Node.js HTTP

```ts
import { createServer } from "node:http";
import { rosa } from "./connector";

createServer(rosa.node()).listen(3005);
```

### Express

```ts
import express from "express";
import { rosa } from "./connector";

const app = express();
app.use(express.json());
app.all("/rosa", rosa.express());
app.listen(3005);
```

### Next.js App Router

```ts
import { rosa } from "@/lib/rosa";

export const { GET, POST } = rosa.fetch();
```

### Tables and Actions

`tables[].query` receives `{ q, id, page, pageSize }`.

- Return a raw array to let the SDK apply `q`, `id`, and pagination.
- Return `{ rows, total }` when your query already applies filtering and
  pagination; the SDK wraps the result without slicing it again.

`page` defaults to `1`. `pageSize` defaults to `20` and is capped at `50`.

`handler` is the action execute function. `requiresConfirmation: true`, or a
function returning `true`, responds with `409 CONFIRMATION_REQUIRED` until the
caller retries with `"confirmed": true`. `scheduledAt` must be an ISO 8601
date-time with timezone; the SDK validates it and passes it to `handler`
unchanged.

## Endpoint Reference

All requests require `x-api-key`.

| Request | Result |
| --- | --- |
| `GET /rosa` | System context: name, description, tables, assets, actions |
| `GET /rosa?table=devices` | `{ table, columns, rows, total, page, pageSize, totalPages }` |
| `GET /rosa?table=devices&q=lobby&id=DEV-1&page=1&pageSize=20` | Filtered/paginated table response |
| `POST /rosa` | `{ ok, action, target, requiresConfirmation, result }` |

```bash
KEY=$(grep '^ROSA_API_KEY=' .env | cut -d= -f2)

# 401 without a key
curl -i http://localhost:3005/rosa

# System context
curl -i -H "x-api-key: $KEY" http://localhost:3005/rosa

# Table query
curl -i -H "x-api-key: $KEY" \
  "http://localhost:3005/rosa?table=devices&q=lobby&page=1&pageSize=20"

# Action
curl -i -X POST \
  -H "x-api-key: $KEY" \
  -H "content-type: application/json" \
  -d '{"action":"toggle","target":"devices","id":"DEV-1"}' \
  http://localhost:3005/rosa
```

On Windows PowerShell, set `$KEY` from `.env` manually before running the
authenticated requests.

Errors always use `{ "error": true, "code": "...", "message": "..." }`:

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `BAD_REQUEST` | Missing, malformed, or invalid parameter |
| `401` | `UNAUTHORIZED` | Missing or invalid API key |
| `403` | `FORBIDDEN` | Action not permitted by the handler |
| `404` | `NOT_FOUND` | Unknown table, entry, or route |
| `409` | `CONFIRMATION_REQUIRED` | Retry with `"confirmed": true` |
| `500` | `INTERNAL_ERROR` | Unexpected server error |

## Go-Live Checklist

- [ ] `ROSA_API_KEY` is stored as a secret and `.env` is gitignored.
- [ ] `APP_BASE_URL` points to the correct backend.
- [ ] `APP_INTERNAL_TOKEN` is set when the backend needs Bearer auth.
- [ ] `/rosa` is reachable over HTTPS.
- [ ] `GET /rosa` returns the expected context and auto-detected tables.
- [ ] `GET /rosa?table=...` returns rows with correct pagination.
- [ ] `POST /rosa` executes actions; confirmation returns `409` before retry.
- [ ] `scheduledAt` values are ISO 8601 with timezone.
- [ ] Invalid keys return `401`; errors use the standard envelope.
- [ ] Logs and monitoring are enabled for the endpoint.

## License

MIT © 2026 PT Halcom Padang
