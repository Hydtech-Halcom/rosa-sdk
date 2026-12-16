from __future__ import annotations

import asyncio
import json

import httpx

from hydtech_rosa_sdk.gateway import RosaSDK, normalize_payload

KEY = "rosa_test_key"
MANIFEST = {
    "systemName": "Fleet System",
    "systemDescription": "Fleet integration",
    "monitoredAssets": ["Fleet"],
    "tables": [
        {
            "name": "fleet",
            "description": "Fleet records",
            "path": "/api/v1/fleet",
            "itemPath": "/api/v1/fleet/{id}",
        },
    ],
    "actions": [
        {
            "name": "dispatch",
            "target": "fleet",
            "label": "Dispatch Fleet",
            "description": "Dispatch a vehicle",
            "method": "POST",
            "path": "/api/v1/fleet/{id}/dispatch",
        },
        {
            "name": "delete",
            "target": "fleet",
            "label": "Delete Fleet",
            "description": "Delete a vehicle",
            "method": "DELETE",
            "path": "/api/v1/fleet/{id}",
            "requiresConfirmation": True,
        },
    ],
}


def _handler(calls: list[httpx.Request]):
    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        path = request.url.path
        if path == "/api/v1/fleet":
            assert request.url.params["page"] == "2"
            assert request.url.params["pageSize"] == "5"
            assert request.url.params["q"] == "TRK"
            assert request.url.params["status"] == "WARNING"
            return httpx.Response(
                200,
                json={
                    "items": [
                        {"id": "TRK-1", "code": "TRK-1", "status": "WARNING"},
                        {"id": "TRK-2", "code": "TRK-2", "status": "OK"},
                    ],
                    "total": 12,
                },
            )
        if path == "/api/v1/fleet/TRK-1" and request.method == "DELETE":
            assert request.content == b""
            return httpx.Response(200, json={"deleted": True})
        if path == "/api/v1/fleet/TRK-1":
            return httpx.Response(200, json={"id": "TRK-1", "code": "TRK-1", "status": "WARNING"})
        if path == "/api/v1/fleet/TRK-1/dispatch":
            body = json.loads(request.content or b"{}")
            assert body == {"data": {"driver": "Budi"}}
            return httpx.Response(200, json={"dispatched": True})
        if path == "/api/v1/fleet/TRK-1" and request.method == "DELETE":
            assert request.content == b""
            return httpx.Response(200, json={"deleted": True})
        if path == "/api/v1/missing":
            return httpx.Response(404, json={"code": "ENTRY_NOT_FOUND", "message": "Missing"})
        return httpx.Response(500, json={"message": "unexpected"})

    return handle


def _sdk(calls: list[httpx.Request]) -> RosaSDK:
    transport = httpx.MockTransport(_handler(calls))
    return RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        app_internal_token="internal-secret",
        transport=transport,
        async_transport=transport,
    )


def test_auth_is_constant_time_header_check() -> None:
    calls: list[httpx.Request] = []
    sdk = _sdk(calls)

    assert sdk.handle("GET", "/rosa", headers={}).status == 401
    missing = sdk.handle("GET", "/rosa", headers={"x-api-key": "wrong"})
    assert missing.status == 401
    assert missing.body["code"] == "UNAUTHORIZED"
    assert calls == []


def test_discovery_matches_node_wire_contract() -> None:
    sdk = _sdk([])
    result = sdk.handle("GET", "/rosa", headers={"x-api-key": KEY})

    assert result.status == 200
    assert result.body == {
        "systemName": "Fleet System",
        "systemDescription": "Fleet integration",
        "tables": [{"name": "fleet", "description": "Fleet records"}],
        "monitoredAssets": ["Fleet"],
        "actions": [
            {"name": "dispatch", "target": "fleet", "label": "Dispatch Fleet", "description": "Dispatch a vehicle"},
            {"name": "delete", "target": "fleet", "label": "Delete Fleet", "description": "Delete a vehicle"},
        ],
    }


def test_table_read_forwards_params_and_normalizes_pagination() -> None:
    calls: list[httpx.Request] = []
    result = _sdk(calls).handle(
        "GET",
        "/rosa",
        {
            "table": "fleet",
            "page": "2",
            "pageSize": "5",
            "q": "TRK",
            "status": "WARNING",
        },
        {"x-api-key": KEY},
    )

    assert result.status == 200
    assert result.body["table"] == "fleet"
    assert result.body["columns"] == ["id", "code", "status"]
    assert result.body["rows"][0]["id"] == "TRK-1"
    assert result.body["total"] == 12
    assert result.body["page"] == 2
    assert result.body["pageSize"] == 5
    assert result.body["totalPages"] == 3
    assert calls[0].headers["authorization"] == "Bearer internal-secret"


def test_item_read_uses_item_path() -> None:
    calls: list[httpx.Request] = []
    result = _sdk(calls).handle("GET", "/rosa", {"table": "fleet", "id": "TRK-1"}, {"x-api-key": KEY})

    assert result.status == 200
    assert result.body["rows"] == [{"id": "TRK-1", "code": "TRK-1", "status": "WARNING"}]
    assert result.body["total"] == 1
    assert str(calls[0].url) == "http://app.local/api/v1/fleet/TRK-1"


def test_action_runs_cross_domain_and_streams_nested_payload() -> None:
    calls: list[httpx.Request] = []
    result = _sdk(calls).handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={
            "action": "dispatch",
            "target": "fleet",
            "id": "TRK-1",
            "data": {"driver": "Budi"},
        },
    )

    assert result.status == 200
    assert result.body["ok"] is True
    assert result.body["requiresConfirmation"] is False
    assert result.body["result"] == {"dispatched": True}
    assert calls[0].method == "POST"
    assert calls[0].url.path == "/api/v1/fleet/TRK-1/dispatch"


def test_destructive_action_requires_confirmation_before_upstream() -> None:
    calls: list[httpx.Request] = []
    sdk = _sdk(calls)
    blocked = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "delete", "target": "fleet", "id": "TRK-1"},
    )

    assert blocked.status == 409
    assert blocked.body["code"] == "CONFIRMATION_REQUIRED"
    assert calls == []

    confirmed = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "delete", "target": "fleet", "id": "TRK-1", "confirmed": True},
    )
    assert confirmed.status == 200
    assert confirmed.body["result"] == {"deleted": True}
    assert calls[0].method == "DELETE"


def test_upstream_error_code_is_preserved() -> None:
    manifest = {
        **MANIFEST,
        "tables": [
            {
                "name": "missing",
                "description": "Missing records",
                "path": "/api/v1/missing",
            }
        ],
    }
    transport = httpx.MockTransport(_handler([]))
    sdk = RosaSDK(manifest, api_key=KEY, app_base_url="http://app.local", transport=transport)
    result = sdk.handle("GET", "/rosa", {"table": "missing"}, {"x-api-key": KEY})

    assert result.status == 404
    assert result.body["code"] == "ENTRY_NOT_FOUND"


def test_action_substitutes_named_path_params_from_id_and_nested_payload() -> None:
    calls: list[httpx.Request] = []
    manifest = {
        **MANIFEST,
        "tables": [
            {
                "name": "fleet",
                "description": "Fleet records",
                "path": "/api/v1/fleet",
                "itemPath": "/api/v1/fleet/{fleet_id}",
            },
            {
                "name": "shipments",
                "description": "Shipment records",
                "path": "/api/v1/shipments",
                "itemPath": "/api/v1/shipments/{shipment_id}",
            },
        ],
        "actions": [
            {
                "name": "complete",
                "target": "shipments",
                "label": "Complete",
                "description": "POST /api/v1/shipments/{shipment_id}/complete",
                "method": "POST",
                "path": "/api/v1/shipments/{shipment_id}/complete",
            },
            {
                "name": "note",
                "target": "shipments",
                "label": "Note",
                "description": "POST /api/v1/shipments/{shipment_id}/note",
                "method": "POST",
                "path": "/api/v1/shipments/{shipment_id}/note",
            },
            {
                "name": "delete",
                "target": "fleet",
                "label": "Delete Fleet",
                "description": "DELETE /api/v1/fleet/{fleet_id}",
                "method": "DELETE",
                "path": "/api/v1/fleet/{fleet_id}",
                "requiresConfirmation": True,
            },
        ],
    }

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path == "/api/v1/fleet/TRK-1" and request.method == "DELETE":
            assert request.content == b""
            return httpx.Response(200, json={"id": "TRK-1", "deleted": True})
        if request.url.path == "/api/v1/fleet/TRK-1":
            return httpx.Response(200, json={"id": "TRK-1", "code": "TRK-1"})
        if request.url.path == "/api/v1/shipments/SHP-801/complete":
            assert json.loads(request.content) == {}
            return httpx.Response(200, json={"id": "SHP-801", "status": "DELIVERED"})
        if request.url.path == "/api/v1/shipments/SHP-801/note":
            assert json.loads(request.content) == {"payload": {"id": "SHP-801", "text": "cold"}}
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"code": "NOT_FOUND", "message": "Missing"})

    sdk = RosaSDK(
        manifest,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )

    item = sdk.handle("GET", "/rosa", {"table": "fleet", "id": "TRK-1"}, {"x-api-key": KEY})
    assert item.status == 200
    assert calls[-1].url.path == "/api/v1/fleet/TRK-1"

    completed = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "complete", "target": "shipments", "id": "SHP-801"},
    )
    assert completed.status == 200
    assert completed.body["requiresConfirmation"] is False
    assert calls[-1].url.path == "/api/v1/shipments/SHP-801/complete"

    noted = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "note", "target": "shipments", "payload": {"id": "SHP-801", "text": "cold"}},
    )
    assert noted.status == 200
    assert calls[-1].url.path == "/api/v1/shipments/SHP-801/note"

    blocked = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "delete", "target": "fleet", "id": "TRK-1"},
    )
    assert blocked.status == 409
    assert blocked.body["code"] == "CONFIRMATION_REQUIRED"

    deleted = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "delete", "target": "fleet", "id": "TRK-1", "confirmed": True},
    )
    assert deleted.status == 200
    assert calls[-1].method == "DELETE"
    assert calls[-1].url.path == "/api/v1/fleet/TRK-1"

def test_async_handler_and_normalization_variants() -> None:
    calls: list[httpx.Request] = []
    result = asyncio.run(
        _sdk(calls).handle_async(
            "GET",
            "/rosa",
            {"table": "fleet", "page": "2", "pageSize": "5", "q": "TRK", "status": "WARNING"},
            {"x-api-key": KEY},
        )
    )
    assert result.status == 200
    assert len(result.body["rows"]) == 2

    assert normalize_payload([{"id": 1}]) == ([{"id": 1}], 1)
    assert normalize_payload({"data": [{"id": 2}], "meta": {"total": 9}}) == ([{"id": 2}], 9)
    assert normalize_payload({"data": [{"id": 2}], "total": 0}) == ([{"id": 2}], 0)
    assert normalize_payload({"data": {"id": 3}}) == ([{"id": 3}], 1)
    assert normalize_payload({"total": 4, "data": {"items": [{"id": 4}]}}) == ([{"id": 4}], 4)
