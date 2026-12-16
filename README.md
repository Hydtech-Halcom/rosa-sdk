# Rosa-SDK

Zero-Touch connectors that connect backend applications to ROSA AI by PT Halcom Padang. Each SDK validates `x-api-key`, exposes the `/rosa` protocol, auto-detects tables and actions, and generates `rosa.manifest.json` from existing routes.

## Packages

| Package | Ecosystem | Frameworks | Path |
| --- | --- | --- | --- |
| [`@hydtech/rosa-sdk`](packages/node-sdk) | Node.js 20+ (npm) | Express, Fastify, NestJS, plain HTTP/JSON | `packages/node-sdk` |
| [`hydtech-rosa-sdk`](packages/python-sdk) | Python 3.9+ (PyPI) | FastAPI, Flask | `packages/python-sdk` |

## Quickstart

### Node.js

```bash
npm install @hydtech/rosa-sdk
npx rosa-sdk init
```

Zero-Touch `init` scans the project, detects the listen port and internal Bearer token when present, writes `.env` and `rosa.manifest.json`, and mounts `/rosa` in supported entrypoints. Use `npx rosa-sdk sync` after changing routes.

See [`packages/node-sdk/README.md`](packages/node-sdk/README.md) for adapters, generated endpoints, and manual usage.

### Python

```bash
pip install hydtech-rosa-sdk
rosa-sdk init --app main:app
```

Or install framework extras:

```bash
pip install "hydtech-rosa-sdk[fastapi]"
pip install "hydtech-rosa-sdk[flask]"
```

```python
from fastapi import FastAPI
from hydtech_rosa_sdk import mount_fastapi

app = FastAPI()
mount_fastapi(app)
```

`init` writes `.env` and `rosa.manifest.json` and mounts `/rosa` before any catch-all route. Existing `.env` values are preserved. See [`packages/python-sdk/README.md`](packages/python-sdk/README.md) for Flask, manual connector usage, and development.

## `/rosa` Protocol Contract

All requests authenticate with the `x-api-key` header. Missing or invalid keys return `401 UNAUTHORIZED`.

| Request | Purpose |
| --- | --- |
| `GET /rosa` | Discovery: returns `systemName`, `systemDescription`, `tables`, `monitoredAssets`, and `actions`. Sensitive routes such as auth, metrics, webhooks, and docs are excluded. |
| `GET /rosa?table=<name>&page=1&pageSize=20&q=<search>` | Query a table. Returns normalized `rows`, `columns`, and pagination metadata. |
| `GET /rosa?table=<name>&id=<id>` | Read one item through the table `itemPath` template. |
| `POST /rosa` | Execute an action with JSON body `{ "action": "...", "target": "...", "id": "...", "payload": {...}, "confirmed": true }`. Dynamic path parameters are resolved from `id`, top-level fields, or nested `payload`/`data`/`params`. |

### Confirmation guard (409)

Actions marked `requiresConfirmation: true` (for example destructive `DELETE` actions) return HTTP `409` without calling the upstream route:

```json
{
  "error": true,
  "code": "CONFIRMATION_REQUIRED",
  "message": "This action requires confirmation"
}
```

Retry the same request with `"confirmed": true` after user approval. Non-destructive actions execute directly without confirmation.

All errors use the standard envelope:

```json
{
  "error": true,
  "code": "ERROR_CODE",
  "message": "Human-readable message"
}
```

## Development

Node.js SDK (from `packages/node-sdk`):

```bash
bun install
bun run typecheck
bun run test
bun run build
```

Python SDK (from `packages/python-sdk`):

```bash
uv venv --python 3.11
uv pip install -e ".[dev]"
pytest
python -m build
```

## License

MIT. See [LICENSE](LICENSE).
