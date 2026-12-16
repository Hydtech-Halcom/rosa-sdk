# hydtech-rosa-sdk

Zero-touch ROSA AI connector for FastAPI and Flask, by PT Halcom Padang.

Wire-compatible with `@hydtech/rosa-sdk` 1.2.2: ROSA reads system context from
`GET /rosa`, reads tables from `GET /rosa?table=...`, and sends actions to
`POST /rosa`. Requests authenticate with `x-api-key`.

## Install

```bash
pip install hydtech-rosa-sdk
# optional framework extras
pip install "hydtech-rosa-sdk[fastapi]" "hydtech-rosa-sdk[flask]"
```

## Quick start

```bash
rosa-sdk init
rosa-sdk init --app main:app
```

`init` writes `.env`, `rosa.manifest.json`, and mounts `/rosa` in the detected
entrypoint before any catch-all route. Existing `.env` values are preserved.

FastAPI:

```python
from fastapi import FastAPI
from hydtech_rosa_sdk import mount_fastapi

app = FastAPI()
mount_fastapi(app)
```

Flask:

```python
from flask import Flask
from hydtech_rosa_sdk import mount_flask

app = Flask(__name__)
mount_flask(app)
```

## Environment

```dotenv
ROSA_API_KEY=rosa_<random_hex>
APP_BASE_URL=http://127.0.0.1:8000
APP_INTERNAL_TOKEN=
```

`APP_INTERNAL_TOKEN` is forwarded as `Authorization: Bearer ...` to the local
app. `rosa-sdk init` auto-detects `INTERNAL_API_TOKEN`, `API_SECRET_TOKEN`,
`SERVICE_TOKEN`, or `BACKEND_API_TOKEN` when available.

## Manual connector

```python
from hydtech_rosa_sdk import RosaSDK

sdk = RosaSDK.from_manifest("rosa.manifest.json")
result = sdk.handle("GET", "/rosa", {"table": "fleet"}, {"x-api-key": key})
```

## Development

```bash
uv venv --python 3.11
uv pip install -e ".[dev]"
pytest
python -m build
```
