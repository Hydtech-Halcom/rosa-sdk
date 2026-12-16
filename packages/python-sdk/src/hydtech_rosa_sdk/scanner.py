"""Runtime route inspection for FastAPI and Flask applications."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, get_args, get_origin

SENSITIVE_SEGMENTS = {
    "auth",
    "callback",
    "docs",
    "favicon.ico",
    "health",
    "healthz",
    "livez",
    "login",
    "logout",
    "metrics",
    "metric",
    "oauth",
    "openapi.json",
    "ping",
    "prometheus",
    "readyz",
    "redoc",
    "register",
    "rosa",
    "sso",
    "static",
    "status",
    "token",
    "webhook",
    "webhooks",
}
SENSITIVE_PREFIXES = ("auth", "callback", "login", "logout", "oauth", "sso", "token", "password", "reset-password")
DESTRUCTIVE = ("delete", "remove", "destroy", "reset", "cancel", "shutdown")
HTTP_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE"}


@dataclass(frozen=True)
class ScannedEndpoint:
    method: str
    path: str
    description: str = ""
    columns: tuple[str, ...] = ()
    source: int = 0


@dataclass
class ScanResult:
    system_name: str
    system_description: str
    tables: list[dict[str, Any]] = field(default_factory=list)
    actions: list[dict[str, Any]] = field(default_factory=list)
    monitored_assets: list[str] = field(default_factory=list)
    app_type: str = ""
    endpoints: list[ScannedEndpoint] = field(default_factory=list)

    def manifest(self) -> dict[str, Any]:
        result: dict[str, Any] = {
            "systemName": self.system_name,
            "systemDescription": self.system_description,
            "tables": self.tables,
            "actions": self.actions,
        }
        if self.monitored_assets:
            result["monitoredAssets"] = self.monitored_assets
        return result


def scan_app(app: Any, *, system_name: str | None = None, system_description: str | None = None) -> ScanResult:
    """Inspect a live FastAPI or Flask app and build a ROSA manifest."""
    endpoints: list[ScannedEndpoint] = []
    app_type = ""

    fastapi_routes = getattr(app, "routes", None)
    if fastapi_routes is not None and _looks_like_fastapi(app):
        app_type = "fastapi"
        endpoints = _scan_fastapi(fastapi_routes)
        name = system_name or getattr(app, "title", None) or "ROSA FastAPI System"
        description = system_description or getattr(app, "description", None) or _auto_description(endpoints)
    elif hasattr(app, "url_map") and hasattr(app.url_map, "iter_rules"):
        app_type = "flask"
        endpoints = _scan_flask(app)
        name = system_name or getattr(app, "name", None) or "ROSA Flask System"
        description = system_description or _flask_description(app) or _auto_description(endpoints)
    else:
        raise TypeError("Expected a FastAPI or Flask application instance")

    return _build_scan(name, description, endpoints, app_type)


def scan_fastapi(app: Any, **kwargs: Any) -> ScanResult:
    return scan_app(app, **kwargs)


def scan_flask(app: Any, **kwargs: Any) -> ScanResult:
    return scan_app(app, **kwargs)


def _scan_fastapi(routes: Iterable[Any]) -> list[ScannedEndpoint]:
    found: list[ScannedEndpoint] = []
    for index, (route, prefix) in enumerate(_flatten_fastapi_routes(routes)):
        path = getattr(route, "path", None)
        methods = getattr(route, "methods", None)
        if not isinstance(path, str) or not path or not path.startswith("/"):
            continue
        if prefix:
            path = f"{prefix.rstrip('/')}/{path.lstrip('/')}"
        if _is_sensitive(path) or getattr(route, "include_in_schema", True) is False:
            continue
        description = _route_description(route)
        columns = _columns_from_response_model(getattr(route, "response_model", None))
        for method in methods or ():
            method = str(method).upper()
            if method in HTTP_METHODS:
                found.append(ScannedEndpoint(method, path, description, columns, index))
    return found


def _flatten_fastapi_routes(
    routes: Iterable[Any], prefix: str = ""
) -> Iterable[tuple[Any, str]]:
    for route in routes:
        original = getattr(route, "original_router", None)
        if original is not None and hasattr(original, "routes"):
            context = getattr(route, "include_context", None)
            extra = ""
            if isinstance(context, Mapping):
                extra = str(context.get("prefix") or "")
            elif context is not None:
                extra = str(getattr(context, "prefix", "") or "")
            yield from _flatten_fastapi_routes(original.routes, f"{prefix}{extra}")
            continue
        nested = getattr(route, "routes", None)
        if nested is not None and not getattr(route, "path", None):
            yield from _flatten_fastapi_routes(nested, prefix)
            continue
        yield route, prefix


def _scan_flask(app: Any) -> list[ScannedEndpoint]:
    found: list[ScannedEndpoint] = []
    view_functions = getattr(app, "view_functions", {})
    for index, rule in enumerate(app.url_map.iter_rules()):
        path = _flask_path(getattr(rule, "rule", ""))
        if not path.startswith("/") or _is_sensitive(path):
            continue
        endpoint = getattr(rule, "endpoint", "")
        view = view_functions.get(endpoint)
        description = _doc_description(getattr(view, "__doc__", None)) or str(endpoint).replace("_", " ")
        for method in getattr(rule, "methods", ()) or ():
            method = str(method).upper()
            if method in HTTP_METHODS:
                found.append(ScannedEndpoint(method, path, description, (), index))
    return found


def _build_scan(name: str, description: str, endpoints: list[ScannedEndpoint], app_type: str) -> ScanResult:
    endpoints = _dedupe_endpoints(endpoints)
    has_specific_get = any(item.method == "GET" and item.path != "/" for item in endpoints)
    selected = [
        item
        for item in endpoints
        if not (has_specific_get and item.method == "GET" and item.path == "/")
    ]

    tables: dict[str, dict[str, Any]] = {}
    for endpoint in selected:
        if endpoint.method != "GET" or _last_segment_is_param(endpoint.path):
            continue
        table_name = _table_name(endpoint.path)
        if table_name in tables:
            current = tables[table_name]
            current["columns"] = list(dict.fromkeys([*current.get("columns", []), *endpoint.columns]))
            continue
        table: dict[str, Any] = {
            "name": table_name,
            "description": endpoint.description,
            "path": endpoint.path,
        }
        if endpoint.columns:
            table["columns"] = list(endpoint.columns)
        tables[table_name] = table

    item_endpoints = [
        item for item in selected if item.method == "GET" and _last_segment_is_param(item.path)
    ]
    for table in tables.values():
        for item in item_endpoints:
            prefix = table["path"].rstrip("/") + "/"
            if not item.path.startswith(prefix):
                continue
            rest = item.path[len(prefix):]
            if rest and "/" not in rest and _is_param_segment(rest):
                table["itemPath"] = item.path
                break

    actions: dict[tuple[str, str], dict[str, Any]] = {}
    for endpoint in selected:
        if endpoint.method == "GET":
            continue
        target, action_name = _action_parts(endpoint.path, endpoint.method)
        key = (target, action_name)
        destructive = endpoint.method == "DELETE" or any(word in action_name for word in DESTRUCTIVE)
        existing = actions.get(key)
        if existing is not None:
            if "{" not in existing["path"] and "{" in endpoint.path:
                existing["path"] = endpoint.path
                existing["method"] = endpoint.method
                existing["description"] = f"{endpoint.method} {endpoint.path}"
            if destructive:
                existing["requiresConfirmation"] = True
            continue
        action: dict[str, Any] = {
            "name": action_name,
            "target": target,
            "label": _action_label(action_name, target),
            "description": f"{endpoint.method} {endpoint.path}",
            "method": endpoint.method,
            "path": endpoint.path,
        }
        if destructive:
            action["requiresConfirmation"] = True
        actions[key] = action

    table_list = list(tables.values())
    return ScanResult(
        system_name=name,
        system_description=description,
        tables=table_list,
        actions=list(actions.values()),
        monitored_assets=[_title_case(table["name"]) for table in table_list],
        app_type=app_type,
        endpoints=selected,
    )


def _dedupe_endpoints(endpoints: list[ScannedEndpoint]) -> list[ScannedEndpoint]:
    merged: dict[tuple[str, str], ScannedEndpoint] = {}
    for endpoint in sorted(endpoints, key=lambda item: item.source):
        key = (endpoint.method, endpoint.path.lower())
        current = merged.get(key)
        if current is None:
            merged[key] = endpoint
        else:
            merged[key] = ScannedEndpoint(
                current.method,
                current.path,
                current.description or endpoint.description,
                tuple(dict.fromkeys([*current.columns, *endpoint.columns])),
                current.source,
            )
    return list(merged.values())


def _looks_like_fastapi(app: Any) -> bool:
    klass = f"{type(app).__module__}.{type(app).__name__}"
    return "fastapi" in klass.lower() or hasattr(app, "openapi")


def _flask_path(rule: str) -> str:
    path = str(rule or "")
    result: list[str] = []
    index = 0
    while index < len(path):
        char = path[index]
        if char == "<":
            end = path.find(">", index + 1)
            if end == -1:
                result.append(path[index:])
                break
            inner = path[index + 1:end]
            name = inner.split(":", 1)[-1]
            result.append("{" + name + "}")
            index = end + 1
            continue
        result.append(char)
        index += 1
    return "".join(result)


def _route_description(route: Any) -> str:
    for value in (getattr(route, "summary", None), getattr(route, "description", None)):
        if isinstance(value, str) and value.strip():
            return value.strip()
    endpoint = getattr(route, "endpoint", None)
    doc = _doc_description(getattr(endpoint, "__doc__", None))
    if doc:
        return doc
    name = getattr(route, "name", "")
    return str(name).replace("_", " ") or "record"


def _doc_description(doc: Any) -> str:
    if not isinstance(doc, str):
        return ""
    for line in doc.strip().splitlines():
        if line.strip():
            return line.strip()
    return ""


def _flask_description(app: Any) -> str:
    return _doc_description(getattr(app, "__doc__", None))


def _columns_from_response_model(model: Any) -> tuple[str, ...]:
    if model is None:
        return ()
    origin = get_origin(model)
    if origin in (list, tuple, set):
        args = get_args(model)
        if args:
            return _columns_from_response_model(args[0])
    fields = getattr(model, "model_fields", None)
    if isinstance(fields, dict):
        return tuple(fields.keys())
    fields = getattr(model, "__fields__", None)
    if isinstance(fields, dict):
        return tuple(fields.keys())
    if isinstance(model, type) and hasattr(model, "__annotations__"):
        annotations = getattr(model, "__annotations__", {})
        if isinstance(annotations, dict):
            return tuple(annotations.keys())
    return ()


def _is_sensitive(path: str) -> bool:
    for segment in _segments(path):
        value = segment.lower()
        if value in SENSITIVE_SEGMENTS:
            return True
        if any(value.startswith(prefix) for prefix in SENSITIVE_PREFIXES):
            return True
    return False


def _segments(path: str) -> list[str]:
    return [segment for segment in str(path).strip("/").split("/") if segment]


def _is_param_segment(segment: str | None) -> bool:
    if not segment:
        return False
    return (segment.startswith("{") and segment.endswith("}")) or (segment.startswith(":") and len(segment) > 1)


def _last_segment_is_param(path: str) -> bool:
    segments = _segments(path)
    return bool(segments) and _is_param_segment(segments[-1])


def _table_name(path: str) -> str:
    return _table_name_from_segments(_segments(path))


def _table_name_from_segments(segments: Iterable[str]) -> str:
    clean = [
        segment
        for segment in segments
        if segment
        and not _is_param_segment(segment)
        and not _is_version(segment)
        and segment.lower() != "api"
    ]
    last = clean[-1] if clean else "records"
    normalized = "".join(char if char.isalnum() else "-" for char in last.lower()).strip("-")
    return normalized or "records"


def _action_parts(path: str, method: str) -> tuple[str, str]:
    segments = _segments(path)
    param_index = next((index for index, segment in enumerate(segments) if _is_param_segment(segment)), -1)
    if param_index == -1:
        target_segments = segments
        trailing: list[str] = []
    else:
        target_segments = segments[:param_index]
        trailing = segments[param_index + 1:]
    target = _table_name_from_segments(target_segments)
    if trailing:
        return target, _table_name_from_segments(trailing)
    if method == "DELETE":
        return target, "delete"
    if method == "POST":
        return target, "create"
    return target, "update"


def _action_label(name: str, target: str) -> str:
    if name in {"create", "update", "delete"}:
        return f"{_title_case(name)} {_title_case(target)}"
    return _title_case(name)


def _title_case(value: str) -> str:
    return " ".join(part[:1].upper() + part[1:] for part in value.replace("_", " ").replace("-", " ").split())


def _is_version(value: str) -> bool:
    return len(value) > 1 and value[0].lower() == "v" and value[1:].isdigit()


def _auto_description(endpoints: Iterable[ScannedEndpoint]) -> str:
    count = len(list(endpoints))
    return f"Auto-discovered API surface with {count} endpoints"
