"""ROSA /rosa wire protocol implementation."""

from __future__ import annotations

import hmac
import json
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Mapping, MutableMapping
from urllib.parse import quote, urlsplit

import httpx

from .config import DEFAULT_APP_BASE_URL, RosaConfig
from .manifest import load_manifest, validate_manifest

DEFAULT_BASE_PATH = "/rosa"
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 50
JSON_HEADERS = {"content-type": "application/json; charset=utf-8"}
_ACTION_RESERVED = {"action", "target"}
_PATH_PARAM = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*)")
_NO_BODY = object()


class RosaError(Exception):
    def __init__(
        self,
        message: str,
        code: str = "BAD_REQUEST",
        status: int = 400,
        upstream_status: int | None = None,
    ):
        super().__init__(message)
        self.code = code
        self.status = status
        self.upstream_status = upstream_status

    @classmethod
    def bad_request(cls, message: str = "Missing or malformed parameters") -> "RosaError":
        return cls(message, "BAD_REQUEST", 400)

    @classmethod
    def unauthorized(cls, message: str = "Invalid or missing API key") -> "RosaError":
        return cls(message, "UNAUTHORIZED", 401)

    @classmethod
    def forbidden(cls, message: str = "The action isn't permitted") -> "RosaError":
        return cls(message, "FORBIDDEN", 403)

    @classmethod
    def not_found(cls, message: str = "Unknown table or entry") -> "RosaError":
        return cls(message, "NOT_FOUND", 404)

    @classmethod
    def confirmation_required(
        cls,
        message: str = "Action requires explicit confirmation. Retry with confirmed: true.",
    ) -> "RosaError":
        return cls(message, "CONFIRMATION_REQUIRED", 409)

    @classmethod
    def internal(cls, message: str = "Unexpected server error") -> "RosaError":
        return cls(message, "INTERNAL_ERROR", 500)


@dataclass(frozen=True)
class RosaResponse:
    status: int
    body: Any


ApiKey = str | list[str] | Callable[[str], bool]


class RosaSDK:
    """Connector core shared by the FastAPI and Flask adapters."""

    def __init__(
        self,
        manifest: Mapping[str, Any],
        *,
        api_key: ApiKey,
        app_base_url: str = DEFAULT_APP_BASE_URL,
        app_internal_token: str = "",
        base_path: str = DEFAULT_BASE_PATH,
        timeout: float = 15.0,
        transport: httpx.BaseTransport | None = None,
        async_transport: httpx.AsyncBaseTransport | None = None,
        headers: Mapping[str, str] | None = None,
    ):
        self.manifest = validate_manifest(manifest)
        self.api_key = api_key
        self.app_base_url = (app_base_url or DEFAULT_APP_BASE_URL).rstrip("/")
        self.app_internal_token = app_internal_token
        self.base_path = _normalize_base_path(base_path)
        self.timeout = timeout
        self._transport = transport
        self._async_transport = async_transport
        self._extra_headers = dict(headers or {})

        self.tables = {table["name"]: table for table in self.manifest["tables"]}
        self.actions = {
            (action["name"], action["target"]): action for action in self.manifest["actions"]
        }

    @classmethod
    def from_manifest(
        cls,
        path: str = "rosa.manifest.json",
        *,
        env_path: str = ".env",
        config: RosaConfig | None = None,
        **kwargs: Any,
    ) -> "RosaSDK":
        manifest = load_manifest(path)
        effective = config or RosaConfig.from_env(env_path)
        kwargs.setdefault("api_key", effective.rosa_api_key)
        kwargs.setdefault("app_base_url", effective.app_base_url)
        kwargs.setdefault("app_internal_token", effective.app_internal_token)
        return cls(manifest, **kwargs)

    def _check_discovery(self, params: Mapping[str, Any]) -> None:
        if params:
            raise RosaError.bad_request("Field 'table' is required")

    def discovery(self) -> dict[str, Any]:
        tables = [
            {"name": table["name"], "description": table["description"]}
            for table in self.manifest["tables"]
        ]
        actions = [
            {
                "name": action["name"],
                "target": action["target"],
                "label": action["label"],
                "description": action["description"],
            }
            for action in self.manifest["actions"]
        ]
        return {
            "systemName": self.manifest["systemName"],
            "systemDescription": self.manifest["systemDescription"],
            "tables": tables,
            "monitoredAssets": list(self.manifest.get("monitoredAssets", [])),
            "actions": actions,
        }

    def handle(
        self,
        method: str,
        path: str,
        query: Mapping[str, Any] | None = None,
        headers: Mapping[str, Any] | None = None,
        body: Any = None,
    ) -> RosaResponse:
        try:
            request_method, params = self._prepare_request(method, path, query, headers)
            if request_method == "GET":
                if not str(_first(params.get("table")) or "").strip():
                    self._check_discovery(params)
                    return RosaResponse(200, self.discovery())
                return RosaResponse(200, self._read_table_sync(params))
            payload = self._parse_action_body(body)
            return RosaResponse(200, self._execute_action_sync(payload))
        except RosaError as error:
            return _error_response(error)
        except Exception:
            return _error_response(RosaError.internal())

    async def handle_async(
        self,
        method: str,
        path: str,
        query: Mapping[str, Any] | None = None,
        headers: Mapping[str, Any] | None = None,
        body: Any = None,
    ) -> RosaResponse:
        try:
            request_method, params = self._prepare_request(method, path, query, headers)
            if request_method == "GET":
                if not str(_first(params.get("table")) or "").strip():
                    self._check_discovery(params)
                    return RosaResponse(200, self.discovery())
                return RosaResponse(200, await self._read_table_async(params))
            payload = self._parse_action_body(body)
            return RosaResponse(200, await self._execute_action_async(payload))
        except RosaError as error:
            return _error_response(error)
        except Exception:
            return _error_response(RosaError.internal())

    def _prepare_request(
        self,
        method: str,
        path: str,
        query: Mapping[str, Any] | None,
        headers: Mapping[str, Any] | None,
    ) -> tuple[str, dict[str, Any]]:
        request_method = (method or "GET").upper()
        if request_method not in {"GET", "POST"}:
            raise RosaError("Method not allowed", "BAD_REQUEST", 405)
        if _path_only(path) != self.base_path:
            raise RosaError.not_found("Route not found")
        if not _authorized(headers, self.api_key):
            raise RosaError.unauthorized()
        return request_method, _merge_query(path, query)

    def _read_table_sync(self, params: MutableMapping[str, Any]) -> dict[str, Any]:
        table = self._table(params)
        page = _positive_int(params.get("page"), "page", 1)
        page_size = min(_positive_int(params.get("pageSize"), "pageSize", DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)
        entry_id = _first(params.get("id")) or None
        upstream_params = {key: value for key, value in params.items() if key != "table"}
        upstream_params["page"] = page
        upstream_params["pageSize"] = page_size

        if entry_id and table.get("itemPath"):
            path = _fill_path(table["itemPath"], {"id": entry_id})
            upstream_params = {}
        else:
            path = table["path"]

        try:
            payload = self._request_sync("GET", path, params=upstream_params)
        except RosaError as exc:
            if entry_id and exc.upstream_status == 422:
                raise RosaError.not_found("Entry not found") from exc
            raise
        rows, total = normalize_payload(payload)
        if entry_id:
            rows, total = _single_entry(rows, entry_id)
            return _table_response(table, rows, total, page, page_size)
        return _collection_response(table, params, rows, total, page, page_size)

    async def _read_table_async(self, params: MutableMapping[str, Any]) -> dict[str, Any]:
        table = self._table(params)
        page = _positive_int(params.get("page"), "page", 1)
        page_size = min(_positive_int(params.get("pageSize"), "pageSize", DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE)
        entry_id = _first(params.get("id")) or None
        upstream_params = {key: value for key, value in params.items() if key != "table"}
        upstream_params["page"] = page
        upstream_params["pageSize"] = page_size

        if entry_id and table.get("itemPath"):
            path = _fill_path(table["itemPath"], {"id": entry_id})
            upstream_params = {}
        else:
            path = table["path"]

        try:
            payload = await self._request_async("GET", path, params=upstream_params)
        except RosaError as exc:
            if entry_id and exc.upstream_status == 422:
                raise RosaError.not_found("Entry not found") from exc
            raise
        rows, total = normalize_payload(payload)
        if entry_id:
            rows, total = _single_entry(rows, entry_id)
            return _table_response(table, rows, total, page, page_size)
        return _collection_response(table, params, rows, total, page, page_size)

    def _table(self, params: Mapping[str, Any]) -> dict[str, Any]:
        table_name = str(_first(params.get("table")) or "").strip()
        if not table_name:
            raise RosaError.bad_request("Field 'table' is required")
        table = self.tables.get(table_name)
        if table is None:
            raise RosaError.not_found(f"Unknown table: {table_name}")
        return table

    def _parse_action_body(self, body: Any) -> dict[str, Any]:
        if isinstance(body, (bytes, bytearray)):
            text = body.decode("utf-8")
            if not text.strip():
                raise RosaError.bad_request("Request body must be a JSON object")
            try:
                body = json.loads(text)
            except json.JSONDecodeError as exc:
                raise RosaError.bad_request("Request body must be valid JSON") from exc
        elif isinstance(body, str):
            if not body.strip():
                raise RosaError.bad_request("Request body must be a JSON object")
            try:
                body = json.loads(body)
            except json.JSONDecodeError as exc:
                raise RosaError.bad_request("Request body must be valid JSON") from exc
        if not isinstance(body, dict):
            raise RosaError.bad_request("Request body must be a JSON object")

        action = body.get("action")
        target = body.get("target")
        if not isinstance(action, str) or not action.strip():
            raise RosaError.bad_request("Field 'action' must be a non-empty string")
        if not isinstance(target, str) or not target.strip():
            raise RosaError.bad_request("Field 'target' must be a non-empty string")
        scheduled_at = body.get("scheduledAt")
        if scheduled_at is not None and not _valid_scheduled_at(scheduled_at):
            raise RosaError.bad_request("Field 'scheduledAt' must be an ISO 8601 date-time with timezone")
        data = body.get("data")
        if data is not None and not isinstance(data, dict):
            raise RosaError.bad_request("Field 'data' must be a JSON object")
        return body

    def _action(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        key = (str(payload["action"]).strip(), str(payload["target"]).strip())
        action = self.actions.get(key)
        if action is None:
            raise RosaError.bad_request(f"Unknown action: {key[0]} on {key[1]}")
        return action

    def _confirm(self, action: Mapping[str, Any], payload: Mapping[str, Any]) -> bool:
        required = action.get("requiresConfirmation") is True or action.get("method") == "DELETE"
        if required and payload.get("confirmed") is not True:
            raise RosaError.confirmation_required()
        return required

    def _execute_action_sync(self, payload: dict[str, Any]) -> dict[str, Any]:
        action = self._action(payload)
        required = self._confirm(action, payload)
        path, upstream_body = _action_request(action, payload)
        payload_result = self._request_sync(
            action["method"],
            path,
            json_body=upstream_body if action["method"] != "DELETE" else _NO_BODY,
        )
        return _action_response(action, required, payload_result)

    async def _execute_action_async(self, payload: dict[str, Any]) -> dict[str, Any]:
        action = self._action(payload)
        required = self._confirm(action, payload)
        path, upstream_body = _action_request(action, payload)
        payload_result = await self._request_async(
            action["method"],
            path,
            json_body=upstream_body if action["method"] != "DELETE" else _NO_BODY,
        )
        return _action_response(action, required, payload_result)

    def _outbound_headers(self, has_body: bool) -> dict[str, str]:
        headers = dict(self._extra_headers)
        lower = {name.lower() for name in headers}
        if has_body and "content-type" not in lower:
            headers["Content-Type"] = "application/json"
        if self.app_internal_token and "authorization" not in lower:
            headers["Authorization"] = f"Bearer {self.app_internal_token}"
        return headers

    def _request_sync(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Any = _NO_BODY,
    ) -> Any:
        url = self.app_base_url + (path if path.startswith("/") else f"/{path}")
        kwargs: dict[str, Any] = {"headers": self._outbound_headers(json_body is not _NO_BODY)}
        if params:
            kwargs["params"] = params
        if json_body is not _NO_BODY:
            kwargs["json"] = json_body
        try:
            with httpx.Client(timeout=self.timeout, transport=self._transport) as client:
                response = client.request(method, url, **kwargs)
        except httpx.TimeoutException as exc:
            raise RosaError.internal("Backend request timed out") from exc
        except httpx.HTTPError as exc:
            raise RosaError.internal("Backend request failed") from exc
        return _decode_upstream(response)

    async def _request_async(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json_body: Any = _NO_BODY,
    ) -> Any:
        url = self.app_base_url + (path if path.startswith("/") else f"/{path}")
        kwargs: dict[str, Any] = {"headers": self._outbound_headers(json_body is not _NO_BODY)}
        if params:
            kwargs["params"] = params
        if json_body is not _NO_BODY:
            kwargs["json"] = json_body
        try:
            async with httpx.AsyncClient(timeout=self.timeout, transport=self._async_transport) as client:
                response = await client.request(method, url, **kwargs)
        except httpx.TimeoutException as exc:
            raise RosaError.internal("Backend request timed out") from exc
        except httpx.HTTPError as exc:
            raise RosaError.internal("Backend request failed") from exc
        return _decode_upstream(response)


def normalize_payload(payload: Any) -> tuple[list[dict[str, Any]], int]:
    """Normalize arrays, pagination envelopes, and single objects into rows."""
    if isinstance(payload, list):
        rows = [item for item in payload if isinstance(item, dict)]
        return rows, len(rows)
    if not isinstance(payload, dict):
        return [], 0

    for key in ("data", "items", "rows", "results"):
        value = payload.get(key)
        if isinstance(value, list):
            rows = [item for item in value if isinstance(item, dict)]
            total = _total_of(payload)
            return rows, total if total is not None else len(rows)
        if isinstance(value, dict):
            rows, nested_total = normalize_payload(value)
            total = _total_of(payload)
            return rows, total if total is not None else nested_total
    return [payload], 1


def _total_of(payload: Mapping[str, Any]) -> int | None:
    total = payload.get("total")
    if isinstance(total, (int, float)) and not isinstance(total, bool):
        return int(total)
    for container_name in ("meta", "pagination"):
        container = payload.get(container_name)
        if isinstance(container, Mapping):
            total = container.get("total")
            if isinstance(total, (int, float)) and not isinstance(total, bool):
                return int(total)
            nested = container.get("pagination")
            if isinstance(nested, Mapping):
                total = nested.get("total")
                if isinstance(total, (int, float)) and not isinstance(total, bool):
                    return int(total)
    return None


def _decode_upstream(response: httpx.Response) -> Any:
    text = response.text
    payload: Any = None
    if text.strip():
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as exc:
            raise RosaError.internal("Backend returned invalid JSON") from exc
    if response.status_code >= 400:
        upstream_status = response.status_code
        status = 400 if upstream_status == 422 else upstream_status
        code = _backend_code(upstream_status)
        message = f"Backend request failed with HTTP {upstream_status}"
        if isinstance(payload, Mapping):
            for key in ("message", "detail"):
                detail_message = _format_upstream_detail(payload.get(key))
                if detail_message:
                    message = detail_message
                    break
        raise RosaError(message, code, status, upstream_status) from None
    return payload


def _format_upstream_detail(detail: Any) -> str:
    if isinstance(detail, str):
        return detail.strip()
    if isinstance(detail, list):
        parts: list[str] = []
        for item in detail:
            if isinstance(item, Mapping):
                message = item.get("msg") or item.get("message")
                if isinstance(message, str) and message.strip():
                    location = item.get("loc")
                    if isinstance(location, (list, tuple)) and location:
                        prefix = ".".join(str(part) for part in location)
                    elif isinstance(location, str):
                        prefix = location
                    else:
                        prefix = ""
                    parts.append(f"{prefix}: {message}" if prefix else message)
                elif item:
                    parts.append(json.dumps(item, ensure_ascii=False))
            elif isinstance(item, str) and item.strip():
                parts.append(item)
            elif item is not None:
                parts.append(json.dumps(item, ensure_ascii=False))
        return "; ".join(parts)
    if isinstance(detail, Mapping):
        message = detail.get("msg") or detail.get("message")
        if isinstance(message, str) and message.strip():
            return message
        if detail:
            return json.dumps(detail, ensure_ascii=False)
    return ""


def _backend_code(status: int) -> str:
    return {
        400: "BAD_REQUEST",
        401: "UNAUTHORIZED",
        403: "FORBIDDEN",
        404: "NOT_FOUND",
        405: "BAD_REQUEST",
        409: "CONFIRMATION_REQUIRED",
        422: "BAD_REQUEST",
    }.get(status, "INTERNAL_ERROR")


def _single_entry(rows: list[dict[str, Any]], entry_id: str) -> tuple[list[dict[str, Any]], int]:
    if not rows:
        raise RosaError.not_found(f"Unknown entry: {entry_id}")
    matches = [
        row
        for row in rows
        if "id" in row or "code" in row
    ]
    matches = [
        row
        for row in matches
        if str(row.get("id")) == entry_id or str(row.get("code")) == entry_id
    ]
    if not matches:
        if len(rows) == 1 and "id" not in rows[0] and "code" not in rows[0]:
            matches = rows
        else:
            raise RosaError.not_found(f"Unknown entry: {entry_id}")
    if len(matches) > 1:
        raise RosaError.internal(f"Multiple entries matched id: {entry_id}")
    return matches, 1

def _collection_response(
    table: Mapping[str, Any],
    params: Mapping[str, Any],
    rows: list[dict[str, Any]],
    total: int,
    page: int,
    page_size: int,
) -> dict[str, Any]:
    q_raw = _first(params.get("q"))
    q = str(q_raw).strip() if q_raw is not None else ""
    if q:
        filtered, local_fallback = _filter_query_rows(table, rows, q)
        if local_fallback:
            return _table_response(
                table,
                filtered,
                len(filtered),
                page,
                page_size,
                force_page=True,
            )
        rows = filtered
    return _table_response(table, rows, total, page, page_size)


def _filter_query_rows(
    table: Mapping[str, Any],
    rows: list[dict[str, Any]],
    q: str,
) -> tuple[list[dict[str, Any]], bool]:
    fields = _query_fields(table, rows)
    if not rows or not fields:
        return rows, False
    needle = q.casefold()
    flags = [_matches_query(row, fields, needle) for row in rows]
    if all(flags):
        return rows, False
    return [row for row, matched in zip(rows, flags) if matched], True


def _query_fields(table: Mapping[str, Any], rows: list[dict[str, Any]]) -> list[str]:
    schema = list(table.get("columns") or [])
    if not schema:
        schema = list(dict.fromkeys(key for row in rows for key in row))
    primary = [field for field in ("name", "code", "location") if field in schema]
    if primary:
        return primary
    string_fields = [
        field
        for field in schema
        if any(isinstance(row.get(field), str) for row in rows)
    ]
    if string_fields:
        return string_fields
    return [field for field in ("description", "title") if field in schema]


def _matches_query(row: Mapping[str, Any], fields: list[str], needle: str) -> bool:
    for field in fields:
        value = row.get(field)
        if isinstance(value, str) and needle in value.casefold():
            return True
    return False


def _table_response(
    table: Mapping[str, Any],
    rows: list[dict[str, Any]],
    total: int,
    page: int,
    page_size: int,
    *,
    force_page: bool = False,
) -> dict[str, Any]:
    page_size = min(max(1, page_size), MAX_PAGE_SIZE)
    source_rows = rows
    if force_page or len(rows) > page_size:
        if len(rows) > page_size:
            total = len(rows)
        start = (page - 1) * page_size
        rows = rows[start : start + page_size]
    columns = list(table.get("columns") or [])
    if not columns:
        columns = list(dict.fromkeys(key for row in (source_rows or rows) for key in row.keys()))
    ordered = [{**{column: row[column] for column in columns if column in row}, **row} for row in rows]
    total_pages = 0 if total == 0 else (total + page_size - 1) // page_size
    return {
        "table": table["name"],
        "columns": columns,
        "rows": ordered,
        "total": total,
        "page": page,
        "pageSize": page_size,
        "totalPages": total_pages,
    }


def _action_request(action: Mapping[str, Any], payload: Mapping[str, Any]) -> tuple[str, dict[str, Any]]:
    consumed: set[str] = set()
    missing: list[str] = []

    def replace(match: re.Match[str]) -> str:
        key = match.group(1) or match.group(2)
        value, source_key = _resolve_path_value(payload, key)
        if value is None:
            missing.append(key)
            return ""
        if source_key:
            consumed.add(source_key)
        return quote(str(value), safe="")

    path = _PATH_PARAM.sub(replace, action["path"])
    if missing:
        raise RosaError.bad_request(f"Missing path parameter: {missing[0]}")
    upstream_body: dict[str, Any] = {}
    nested_data = payload.get("data")
    if isinstance(nested_data, Mapping):
        upstream_body.update(
            {
                key: value
                for key, value in nested_data.items()
                if key not in _ACTION_RESERVED and key not in consumed
            }
        )
    for key, value in payload.items():
        if key in _ACTION_RESERVED or key == "data" or key in consumed:
            continue
        upstream_body[key] = value
    return path, upstream_body

def _resolve_path_value(payload: Mapping[str, Any], key: str) -> tuple[Any, str | None]:
    """Resolve a path placeholder from top-level fields, nested payloads, or `id`."""
    nested_keys = ("payload", "data", "params")
    candidates = [key]
    if key == "id":
        pass
    elif key.endswith("_id"):
        candidates.append(f"{key[:-3]}Id")
    candidates.append("id")

    for candidate in candidates:
        if _has_value(payload.get(candidate)):
            return payload[candidate], candidate
        for container_name in nested_keys:
            container = payload.get(container_name)
            if isinstance(container, Mapping) and _has_value(container.get(candidate)):
                return container[candidate], None
    return None, None

def _has_value(value: Any) -> bool:
    return value is not None and value != ""


def _action_response(action: Mapping[str, Any], required: bool, result: Any) -> dict[str, Any]:
    return {
        "ok": True,
        "action": action["name"],
        "target": action["target"],
        "requiresConfirmation": required,
        "result": result,
    }


def _error_response(error: RosaError) -> RosaResponse:
    return RosaResponse(
        error.status,
        {"error": True, "code": error.code, "message": str(error)},
    )


def _authorized(headers: Mapping[str, Any] | None, api_key: ApiKey) -> bool:
    provided = _header(headers, "x-api-key")
    if not provided:
        return False
    if callable(api_key):
        result = api_key(provided)
        if isinstance(result, bool):
            return result
        return bool(result)
    candidates = api_key if isinstance(api_key, list) else [api_key]
    for candidate in candidates:
        if not isinstance(candidate, str) or not candidate:
            continue
        if hmac.compare_digest(provided.encode("utf-8"), candidate.encode("utf-8")):
            return True
    return False


def _header(headers: Mapping[str, Any] | None, name: str) -> str:
    if not headers:
        return ""
    wanted = name.lower()
    for key, value in headers.items():
        if str(key).lower() != wanted:
            continue
        if isinstance(value, (list, tuple)) and value:
            value = value[0]
        return value if isinstance(value, str) else ""
    return ""


def _merge_query(path: str, query: Mapping[str, Any] | None) -> dict[str, Any]:
    merged: dict[str, Any] = {}
    raw_query = urlsplit(path).query
    if raw_query:
        for key, value in httpx.QueryParams(raw_query).multi_items():
            merged.setdefault(key, []).append(value)
    for key, value in (query or {}).items():
        if isinstance(value, (list, tuple)):
            merged[key] = list(value)
        else:
            merged[key] = value
    return {key: (value[0] if isinstance(value, list) and len(value) == 1 else value) for key, value in merged.items()}


def _path_only(path: str) -> str:
    value = urlsplit(path or "/").path
    return value.rstrip("/") or "/"


def _normalize_base_path(path: str | None) -> str:
    value = (path or DEFAULT_BASE_PATH).strip() or DEFAULT_BASE_PATH
    if not value.startswith("/"):
        value = f"/{value}"
    return value.rstrip("/") or "/"


def _positive_int(raw: Any, name: str, fallback: int) -> int:
    value = _first(raw)
    if value is None or value == "":
        return fallback
    try:
        number = int(str(value))
    except (TypeError, ValueError) as exc:
        raise RosaError.bad_request(f"Invalid {name}") from exc
    if number < 1:
        raise RosaError.bad_request(f"Invalid {name}")
    return number


def _first(value: Any) -> Any:
    if isinstance(value, (list, tuple)):
        return value[0] if value else None
    return value


def _fill_path(pattern: str, values: Mapping[str, Any]) -> str:
    missing: list[str] = []

    def replace(match: re.Match[str]) -> str:
        key = match.group(1) or match.group(2)
        value = values.get(key)
        if value is None or value == "":
            value = values.get("id")
        if value is None or value == "":
            missing.append(key)
            return ""
        return quote(str(value), safe="")

    result = _PATH_PARAM.sub(replace, pattern)
    if missing:
        raise RosaError.bad_request(f"Missing path parameter: {missing[0]}")
    return result


def _valid_scheduled_at(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None
