from __future__ import annotations

import asyncio
import json

import httpx

from rosa_sdk.gateway import RosaSDK, normalize_payload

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
            assert body == {"driver": "Budi"}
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
    expected = {
        "error": True,
        "code": "UNAUTHORIZED",
        "message": "Invalid or missing API key",
    }

    for method, path, query in (
        ("GET", "/rosa", None),
        ("GET", "/rosa", {"table": "fleet"}),
        ("POST", "/rosa", None),
    ):
        missing = sdk.handle(method, path, query, headers={}, body={} if method == "POST" else None)
        assert missing.status == 401
        assert missing.body == expected
        wrong = sdk.handle(
            method,
            path,
            query,
            headers={"x-api-key": "wrong"},
            body={} if method == "POST" else None,
        )
        assert wrong.status == 401
        assert wrong.body == expected
    empty = sdk.handle("GET", "/rosa", headers={"x-api-key": ""})
    assert empty.status == 401
    assert empty.body == expected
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


def test_discovery_includes_empty_contract_fields_and_rejects_table_params_without_table() -> None:
    manifest = {
        "systemName": "Minimal",
        "systemDescription": "Minimal system",
        "tables": [],
    }
    sdk = RosaSDK(manifest, api_key=KEY, app_base_url="http://app.local")
    headers = {"x-api-key": KEY}

    discovery = sdk.handle("GET", "/rosa", headers=headers)
    assert discovery.status == 200
    assert discovery.body == {
        "systemName": "Minimal",
        "systemDescription": "Minimal system",
        "tables": [],
        "monitoredAssets": [],
        "actions": [],
    }

    missing_table = sdk.handle("GET", "/rosa", {"page": "1"}, headers)
    assert missing_table.status == 400
    assert missing_table.body == {
        "error": True,
        "code": "BAD_REQUEST",
        "message": "Field 'table' is required",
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


def test_upstream_error_uses_contract_error_code() -> None:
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
    assert result.body == {
        "error": True,
        "code": "NOT_FOUND",
        "message": "Missing",
    }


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


def test_confirmation_message_and_confirmed_flag_forwarded() -> None:
    manifest = {
        **MANIFEST,
        "actions": [
            {
                "name": "dispatch",
                "target": "fleet",
                "label": "Dispatch Fleet",
                "description": "Dispatch a vehicle",
                "method": "POST",
                "path": "/api/v1/fleet/{id}/dispatch",
                "requiresConfirmation": True,
            }
        ],
    }
    bodies: list[dict] = []

    def handle(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json={"dispatched": True})

    sdk = RosaSDK(
        manifest,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    blocked = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={"action": "dispatch", "target": "fleet", "id": "TRK-1"},
    )
    assert blocked.status == 409
    assert blocked.body == {
        "error": True,
        "code": "CONFIRMATION_REQUIRED",
        "message": "Action requires explicit confirmation. Retry with confirmed: true.",
    }
    assert bodies == []

    allowed = sdk.handle(
        "POST",
        "/rosa",
        headers={"x-api-key": KEY},
        body={
            "action": "dispatch",
            "target": "fleet",
            "id": "TRK-1",
            "data": {"driver": "Budi"},
            "confirmed": True,
        },
    )
    assert allowed.status == 200
    assert allowed.body == {
        "ok": True,
        "action": "dispatch",
        "target": "fleet",
        "requiresConfirmation": True,
        "result": {"dispatched": True},
    }
    assert bodies == [{"driver": "Budi", "confirmed": True}]


def test_post_rejects_malformed_json_and_non_object_data() -> None:
    sdk = _sdk([])
    headers = {"x-api-key": KEY}

    malformed = sdk.handle("POST", "/rosa", headers=headers, body="{bad")
    assert malformed.status == 400
    assert malformed.body["error"] is True
    assert malformed.body["code"] == "BAD_REQUEST"

    bad_data = sdk.handle(
        "POST",
        "/rosa",
        headers=headers,
        body={"action": "dispatch", "target": "fleet", "data": "not-an-object"},
    )
    assert bad_data.status == 400
    assert bad_data.body == {
        "error": True,
        "code": "BAD_REQUEST",
        "message": "Field 'data' must be a JSON object",
    }


def test_item_not_found_and_page_size_clamp() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/fleet/UNKNOWN":
            return httpx.Response(200, json=[])
        assert request.url.params["pageSize"] == "50"
        return httpx.Response(200, json={"items": [{"id": "TRK-1"}], "total": 120})

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    headers = {"x-api-key": KEY}

    missing = sdk.handle("GET", "/rosa", {"table": "fleet", "id": "UNKNOWN"}, headers)
    assert missing.status == 404
    assert missing.body == {
        "error": True,
        "code": "NOT_FOUND",
        "message": "Unknown entry: UNKNOWN",
    }

    clamped = sdk.handle("GET", "/rosa", {"table": "fleet", "pageSize": "999"}, headers)
    assert clamped.status == 200
    assert clamped.body["pageSize"] == 50
    assert clamped.body["totalPages"] == 3


def test_internal_errors_use_contract_envelope() -> None:
    def timeout(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(timeout),
    )
    result = sdk.handle("GET", "/rosa", {"table": "fleet"}, {"x-api-key": KEY})
    assert result.status == 500
    assert result.body == {
        "error": True,
        "code": "INTERNAL_ERROR",
        "message": "Backend request timed out",
    }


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


def test_pagination_fallback_slices_rows_and_recomputes_totals() -> None:
    all_rows = [{"id": index, "name": f"Item {index}"} for index in range(1, 8)]

    def handle(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/fleet"
        return httpx.Response(200, json={"data": all_rows, "total": len(all_rows)})

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    result = sdk.handle(
        "GET",
        "/rosa",
        {"table": "fleet", "page": "2", "pageSize": "3"},
        {"x-api-key": KEY},
    )

    assert result.status == 200
    assert [row["id"] for row in result.body["rows"]] == [4, 5, 6]
    assert result.body["total"] == 7
    assert result.body["totalPages"] == 3
    assert result.body["page"] == 2
    assert result.body["pageSize"] == 3


def test_q_fallback_filters_text_fields_locally_when_backend_ignores_q() -> None:
    all_rows = [
        {"id": 1, "description": "Penjualan Produk"},
        {"id": 2, "description": "Pembelian Bahan"},
        {"id": 3, "title": "Penjualan Jasa"},
    ]

    def handle(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/fleet"
        assert request.url.params["q"] == "PENJUALAN"
        return httpx.Response(200, json={"items": all_rows, "total": len(all_rows)})

    manifest = {
        **MANIFEST,
        "tables": [
            {
                "name": "fleet",
                "description": "Fleet records",
                "path": "/api/v1/fleet",
                "columns": ["id", "description", "title"],
            }
        ],
    }
    sdk = RosaSDK(
        manifest,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    headers = {"x-api-key": KEY}
    first = sdk.handle(
        "GET",
        "/rosa",
        {"table": "fleet", "q": "PENJUALAN", "pageSize": "1", "page": "1"},
        headers,
    )
    second = sdk.handle(
        "GET",
        "/rosa",
        {"table": "fleet", "q": "PENJUALAN", "pageSize": "1", "page": "2"},
        headers,
    )

    assert first.status == 200
    assert [row["id"] for row in first.body["rows"]] == [1]
    assert first.body["total"] == 2
    assert first.body["totalPages"] == 2
    assert second.status == 200
    assert [row["id"] for row in second.body["rows"]] == [3]
    assert second.body["total"] == 2
    assert second.body["totalPages"] == 2


def test_422_on_single_entry_lookup_maps_to_404_not_found() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/fleet/TIDAK-ADA"
        return httpx.Response(
            422,
            json={
                "detail": [
                    {
                        "type": "int_parsing",
                        "loc": ["path", "id"],
                        "msg": "Input should be a valid integer",
                    }
                ]
            },
        )

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    result = sdk.handle(
        "GET",
        "/rosa",
        {"table": "fleet", "id": "TIDAK-ADA"},
        {"x-api-key": KEY},
    )

    assert result.status == 404
    assert result.body == {
        "error": True,
        "code": "NOT_FOUND",
        "message": "Entry not found",
    }


def test_422_on_action_maps_to_400_bad_request_with_fastapi_detail() -> None:
    detail = [
        {
            "type": "missing",
            "loc": ["body", "description"],
            "msg": "Field required",
        },
        {
            "type": "missing",
            "loc": ["body", "amount"],
            "msg": "Field required",
        },
    ]

    def handle(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST"
        assert request.url.path == "/api/v1/fleet/TRK-1/dispatch"
        return httpx.Response(422, json={"detail": detail})

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    result = sdk.handle(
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

    assert result.status == 400
    assert result.body["error"] is True
    assert result.body["code"] == "BAD_REQUEST"
    assert result.body["message"] == (
        "body.description: Field required; body.amount: Field required"
    )


def test_upstream_error_reads_fastapi_detail_string() -> None:
    def handle(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"detail": "Invalid warehouse"})

    sdk = RosaSDK(
        MANIFEST,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    result = sdk.handle(
        "GET",
        "/rosa",
        {"table": "fleet"},
        {"x-api-key": KEY},
    )

    assert result.status == 400
    assert result.body == {
        "error": True,
        "code": "BAD_REQUEST",
        "message": "Invalid warehouse",
    }


def test_action_body_unwraps_nested_data_and_merges_extras() -> None:
    received: list[dict] = []
    manifest = {
        **MANIFEST,
        "actions": [
            {
                "name": "create",
                "target": "fleet",
                "label": "Create Fleet",
                "description": "Create a fleet record",
                "method": "POST",
                "path": "/api/v1/fleet",
            },
            {
                "name": "update",
                "target": "fleet",
                "label": "Update Fleet",
                "description": "Update a fleet record",
                "method": "PUT",
                "path": "/api/v1/fleet/{id}",
            },
        ],
    }

    def handle(request: httpx.Request) -> httpx.Response:
        received.append(json.loads(request.content or b"{}"))
        return httpx.Response(200, json={"ok": True})

    sdk = RosaSDK(
        manifest,
        api_key=KEY,
        app_base_url="http://app.local",
        transport=httpx.MockTransport(handle),
    )
    headers = {"x-api-key": KEY}

    created = sdk.handle(
        "POST",
        "/rosa",
        headers=headers,
        body={
            "action": "create",
            "target": "fleet",
            "data": {"description": "Penjualan", "amount": 1000},
            "currency": "IDR",
            "confirmed": True,
        },
    )
    updated = sdk.handle(
        "POST",
        "/rosa",
        headers=headers,
        body={
            "action": "update",
            "target": "fleet",
            "id": "TRK-1",
            "data": {"description": "Updated", "amount": 2000},
            "currency": "IDR",
        },
    )

    assert created.status == 200
    assert updated.status == 200
    assert received == [
        {
            "description": "Penjualan",
            "amount": 1000,
            "currency": "IDR",
            "confirmed": True,
        },
        {"description": "Updated", "amount": 2000, "currency": "IDR"},
    ]
