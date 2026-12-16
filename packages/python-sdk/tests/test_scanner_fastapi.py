from __future__ import annotations

from fastapi import APIRouter, FastAPI
from pydantic import BaseModel

from hydtech_rosa_sdk.scanner import scan_app


class Fleet(BaseModel):
    id: str
    code: str
    status: str


def build_app() -> FastAPI:
    app = FastAPI(title="Fleet API")
    router = APIRouter(prefix="/api/v1")

    @router.get("/fleet", response_model=list[Fleet])
    def list_fleet() -> list[Fleet]:
        """Fleet records."""
        return []

    @router.get("/fleet/{item_id}", response_model=Fleet)
    def get_fleet(item_id: str) -> Fleet:
        return Fleet(id=item_id, code=item_id, status="OK")

    @router.post("/fleet")
    def create_fleet() -> dict:
        return {}

    @router.post("/fleet/{item_id}/dispatch")
    def dispatch_fleet(item_id: str) -> dict:
        return {}

    @router.delete("/fleet/{item_id}")
    def delete_fleet(item_id: str) -> dict:
        return {}

    @router.get("/cold-storage")
    def list_storage() -> list[dict]:
        return []

    @router.get("/auth/login")
    def login() -> dict:
        return {}

    @router.get("/metrics")
    def metrics() -> dict:
        return {}

    @router.get("/webhooks/stripe")
    def webhook() -> dict:
        return {}

    @router.get("/health")
    def health() -> dict:
        return {}

    app.include_router(router)
    return app


def test_fastapi_scanner_keeps_router_prefix_and_columns() -> None:
    scan = scan_app(build_app())
    manifest = scan.manifest()

    fleet = next(table for table in manifest["tables"] if table["name"] == "fleet")
    assert fleet["path"] == "/api/v1/fleet"
    assert fleet["itemPath"] == "/api/v1/fleet/{item_id}"
    assert fleet["columns"] == ["id", "code", "status"]

    cold = next(table for table in manifest["tables"] if table["name"] == "cold-storage")
    assert cold["path"] == "/api/v1/cold-storage"


def test_fastapi_scanner_maps_actions_and_skips_sensitive_routes() -> None:
    scan = scan_app(build_app())
    manifest = scan.manifest()
    actions = {(action["target"], action["name"]): action for action in manifest["actions"]}

    assert ("fleet", "create") in actions
    assert ("fleet", "dispatch") in actions
    assert ("fleet", "delete") in actions
    assert actions[("fleet", "delete")]["requiresConfirmation"] is True
    assert actions[("fleet", "dispatch")]["path"] == "/api/v1/fleet/{item_id}/dispatch"

    paths = {endpoint.path for endpoint in scan.endpoints}
    for hidden in ("/api/v1/auth/login", "/metrics", "/webhooks/stripe", "/health", "/docs", "/openapi.json"):
        assert hidden not in paths
