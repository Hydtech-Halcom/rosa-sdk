from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from fastapi.testclient import TestClient as FastAPITestClient

from rosa_sdk.cli import init_project, main
from rosa_sdk.config import read_env

FASTAPI_APP = '''from fastapi import FastAPI
from fastapi.responses import JSONResponse

app = FastAPI(title="Dummy API")


@app.get("/api/v1/items")
def list_items():
    return [{"id": "ITM-1"}]


@app.post("/api/v1/items")
def create_item():
    return {"id": "ITM-2"}


@app.get("/{path:path}")
def catch_all(path: str):
    return JSONResponse({"detail": "client not found"}, status_code=404)
'''

FLASK_APP = '''from flask import Flask, jsonify

app = Flask(__name__)


@app.get("/api/v1/things")
def list_things():
    return jsonify([{"id": "TH-1"}])


@app.get("/<path:path>")
def catch_all(path):
    return jsonify({"detail": "client not found"}), 404
'''


def _write_project(tmp_path: Path, source: str) -> Path:
    entry = tmp_path / "main.py"
    entry.write_text(source, encoding="utf-8-sig", newline="\n")
    (tmp_path / "pyproject.toml").write_text(
        '[project]\nname = "dummy-api"\ndescription = "Dummy API for ROSA tests"\n',
        encoding="utf-8",
        newline="\n",
    )
    (tmp_path / ".env").write_text(
        "\ufeffINTERNAL_API_TOKEN=backend-secret\nPORT=8123\n",
        encoding="utf-8",
        newline="\n",
    )
    return entry


def _import_patched(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def test_cli_init_fastapi_bom_env_patch_and_catchall(monkeypatch, tmp_path: Path) -> None:
    entry = _write_project(tmp_path, FASTAPI_APP)
    monkeypatch.chdir(tmp_path)
    for name in ("ROSA_API_KEY", "APP_BASE_URL", "APP_INTERNAL_TOKEN"):
        monkeypatch.delenv(name, raising=False)

    result = init_project(tmp_path)

    env = read_env(tmp_path / ".env")
    assert result.framework == "fastapi"
    assert result.patched is True
    assert env["APP_INTERNAL_TOKEN"] == "backend-secret"
    assert env["APP_BASE_URL"] == "http://127.0.0.1:8123"
    assert env["ROSA_API_KEY"].startswith("rosa_")

    source = entry.read_text(encoding="utf-8")
    assert "from rosa_sdk import mount_fastapi" in source
    assert source.index("mount_fastapi(app)") < source.index('@app.get("/{path:path}")')

    for path in (entry, tmp_path / ".env", tmp_path / "rosa.manifest.json"):
        assert not path.read_bytes().startswith(b"\xef\xbb\xbf")

    manifest = (tmp_path / "rosa.manifest.json").read_text(encoding="utf-8")
    assert "/api/v1/items" in manifest
    assert '"name": "items"' in manifest

    module = _import_patched(entry, "rosa_patched_fastapi")
    client = FastAPITestClient(module.app)
    assert client.get("/rosa").status_code == 401
    with_key = client.get("/rosa", headers={"x-api-key": env["ROSA_API_KEY"]})
    assert with_key.status_code == 200
    assert with_key.json()["systemName"] == "dummy-api"

    unknown = client.get("/client-only")
    assert unknown.status_code == 404
    assert unknown.json() == {"detail": "client not found"}


def test_cli_init_flask_bom_env_patch_and_catchall(monkeypatch, tmp_path: Path) -> None:
    entry = _write_project(tmp_path, FLASK_APP)
    monkeypatch.chdir(tmp_path)
    for name in ("ROSA_API_KEY", "APP_BASE_URL", "APP_INTERNAL_TOKEN"):
        monkeypatch.delenv(name, raising=False)

    result = init_project(tmp_path)

    env = read_env(tmp_path / ".env")
    assert result.framework == "flask"
    assert result.patched is True
    assert env["APP_INTERNAL_TOKEN"] == "backend-secret"

    source = entry.read_text(encoding="utf-8")
    assert source.index("mount_flask(app)") < source.index('@app.get("/<path:path>")')
    assert not entry.read_bytes().startswith(b"\xef\xbb\xbf")

    module = _import_patched(entry, "rosa_patched_flask")
    client = module.app.test_client()
    with_key = client.get("/rosa", headers={"x-api-key": env["ROSA_API_KEY"]})
    assert with_key.status_code == 200
    assert with_key.get_json()["tables"][0]["name"] == "things"

    unknown = client.get("/client-only")
    assert unknown.status_code == 404
    assert unknown.get_json() == {"detail": "client not found"}


ALREADY_MOUNTED_FASTAPI = '''from fastapi import FastAPI
from rosa_sdk import mount_fastapi

app = FastAPI(title="Mounted API")
mount_fastapi(app)

@app.get("/api/v1/items")
def list_items():
    return [{"id": "ITM-1"}]
'''

def test_cli_init_handles_existing_mount_without_manifest(monkeypatch, tmp_path: Path) -> None:
    entry = _write_project(tmp_path, ALREADY_MOUNTED_FASTAPI)
    monkeypatch.chdir(tmp_path)
    for name in ("ROSA_API_KEY", "APP_BASE_URL", "APP_INTERNAL_TOKEN"):
        monkeypatch.delenv(name, raising=False)

    result = init_project(tmp_path, app_spec="main:app")

    assert result.patched is False
    source = entry.read_text(encoding="utf-8")
    assert source.count("mount_fastapi(app)") == 1
    assert (tmp_path / "rosa.manifest.json").exists()

    module = _import_patched(entry, "rosa_already_mounted_fastapi")
    client = FastAPITestClient(module.app)
    env = read_env(tmp_path / ".env")
    response = client.get("/rosa", headers={"x-api-key": env["ROSA_API_KEY"]})
    assert response.status_code == 200
    assert response.json()["tables"][0]["name"] == "items"

def test_cli_entrypoint_command(monkeypatch, tmp_path: Path) -> None:
    _write_project(tmp_path, FASTAPI_APP)
    monkeypatch.chdir(tmp_path)
    for name in ("ROSA_API_KEY", "APP_BASE_URL", "APP_INTERNAL_TOKEN"):
        monkeypatch.delenv(name, raising=False)

    assert main(["init", "--app", "main:app"]) == 0
    assert (tmp_path / "rosa.manifest.json").exists()
    assert read_env(tmp_path / ".env")["ROSA_API_KEY"].startswith("rosa_")


def test_adapters_return_error_envelope_when_manifest_missing(monkeypatch, tmp_path: Path) -> None:
    from fastapi import FastAPI
    from flask import Flask

    from rosa_sdk import mount_fastapi, mount_flask

    monkeypatch.chdir(tmp_path)
    expected = {
        "error": True,
        "code": "INTERNAL_ERROR",
        "message": "Unexpected server error",
    }

    fastapi_app = FastAPI()
    mount_fastapi(fastapi_app)
    fastapi_response = FastAPITestClient(fastapi_app, raise_server_exceptions=False).get("/rosa")
    assert fastapi_response.status_code == 500
    assert fastapi_response.json() == expected

    flask_app = Flask(__name__)
    mount_flask(flask_app)
    flask_response = flask_app.test_client().get("/rosa")
    assert flask_response.status_code == 500
    assert flask_response.get_json() == expected
