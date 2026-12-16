from __future__ import annotations

from flask import Blueprint, Flask

from hydtech_rosa_sdk.scanner import scan_app


def build_app() -> Flask:
    app = Flask(__name__)
    api = Blueprint("api", __name__, url_prefix="/api/v1")

    @api.get("/items")
    def list_items():
        """Item records."""
        return []

    @api.get("/items/<int:item_id>")
    def get_item(item_id: int):
        return {}

    @api.post("/items/<int:item_id>/archive")
    def archive_item(item_id: int):
        return {}

    @api.delete("/items/<int:item_id>")
    def delete_item(item_id: int):
        return {}

    @api.get("/login")
    def login():
        return {}

    @api.get("/status")
    def status():
        return {}

    app.register_blueprint(api)
    return app


def test_flask_scanner_uses_blueprint_prefix() -> None:
    scan = scan_app(build_app())
    manifest = scan.manifest()

    items = next(table for table in manifest["tables"] if table["name"] == "items")
    assert items["path"] == "/api/v1/items"
    assert items["itemPath"] == "/api/v1/items/{item_id}"


def test_flask_scanner_maps_actions_and_filters_sensitive_routes() -> None:
    scan = scan_app(build_app())
    manifest = scan.manifest()
    actions = {(action["target"], action["name"]): action for action in manifest["actions"]}

    assert ("items", "archive") in actions
    assert actions[("items", "delete")]["requiresConfirmation"] is True
    assert actions[("items", "archive")]["path"] == "/api/v1/items/{item_id}/archive"

    paths = {endpoint.path for endpoint in scan.endpoints}
    assert "/api/v1/login" not in paths
    assert "/api/v1/status" not in paths
