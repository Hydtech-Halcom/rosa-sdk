"""ROSA manifest loading, validation, and serialization."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterable, Mapping

MANIFEST_FILE = "rosa.manifest.json"
ACTION_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
MISSING = object()


class ManifestError(ValueError):
    """Raised when rosa.manifest.json does not match the wire contract."""


def load_manifest(path: str | Path = MANIFEST_FILE) -> dict[str, Any]:
    file = Path(path)
    if not file.exists():
        raise ManifestError(f"Manifest not found: {file}")
    try:
        data = json.loads(file.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"Invalid manifest JSON: {exc}") from exc
    return validate_manifest(data)


def write_manifest(path: str | Path, manifest: Mapping[str, Any]) -> dict[str, Any]:
    clean = validate_manifest(manifest)
    Path(path).write_bytes(
        (json.dumps(clean, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    )
    return clean


def validate_manifest(data: Any) -> dict[str, Any]:
    if not isinstance(data, Mapping):
        raise ManifestError("Manifest must be a JSON object")

    system_name = _string(data, "systemName")
    system_description = _string(data, "systemDescription")
    tables = _list(data, "tables")
    actions = _list(data, "actions", required=False)

    clean_tables: list[dict[str, Any]] = []
    for index, table in enumerate(tables):
        if not isinstance(table, Mapping):
            raise ManifestError(f"tables[{index}] must be an object")
        item: dict[str, Any] = {
            "name": _string(table, "name", f"tables[{index}]"),
            "description": _string(table, "description", f"tables[{index}]"),
            "path": _path(table, "path", f"tables[{index}]"),
        }
        if "itemPath" in table:
            item["itemPath"] = _path(table, "itemPath", f"tables[{index}]")
        columns = table.get("columns", MISSING)
        if columns is not MISSING:
            if not isinstance(columns, list) or not all(isinstance(value, str) for value in columns):
                raise ManifestError(f"tables[{index}].columns must be a string array")
            item["columns"] = list(columns)
        clean_tables.append(item)

    clean_actions: list[dict[str, Any]] = []
    for index, action in enumerate(actions):
        if not isinstance(action, Mapping):
            raise ManifestError(f"actions[{index}] must be an object")
        method = _string(action, "method", f"actions[{index}]").upper()
        if method not in ACTION_METHODS:
            raise ManifestError(f"actions[{index}].method must be one of {sorted(ACTION_METHODS)}")
        item = {
            "name": _string(action, "name", f"actions[{index}]"),
            "target": _string(action, "target", f"actions[{index}]"),
            "label": _string(action, "label", f"actions[{index}]"),
            "description": _string(action, "description", f"actions[{index}]"),
            "method": method,
            "path": _path(action, "path", f"actions[{index}]"),
        }
        if action.get("requiresConfirmation") is True:
            item["requiresConfirmation"] = True
        clean_actions.append(item)

    clean: dict[str, Any] = {
        "systemName": system_name,
        "systemDescription": system_description,
        "tables": clean_tables,
        "actions": clean_actions,
    }
    assets = data.get("monitoredAssets", MISSING)
    if assets is not MISSING:
        if not isinstance(assets, list) or not all(isinstance(value, str) for value in assets):
            raise ManifestError("monitoredAssets must be a string array")
        clean["monitoredAssets"] = list(assets)
    return clean


def has_endpoints(manifest: Mapping[str, Any]) -> bool:
    return bool(manifest.get("tables") or manifest.get("actions"))


def table_names(manifest: Mapping[str, Any]) -> Iterable[str]:
    return (table["name"] for table in manifest.get("tables", []))


def _string(data: Mapping[str, Any], key: str, where: str | None = None) -> str:
    value = data.get(key, MISSING)
    if value is MISSING or not isinstance(value, str) or not value.strip():
        prefix = f"{where}." if where else ""
        raise ManifestError(f"{prefix}{key} must be a non-empty string")
    return value.strip()


def _path(data: Mapping[str, Any], key: str, where: str) -> str:
    value = _string(data, key, where)
    return value if value.startswith("/") else f"/{value}"


def _list(data: Mapping[str, Any], key: str, *, required: bool = True) -> list[Any]:
    value = data.get(key, MISSING)
    if value is MISSING:
        if required:
            raise ManifestError(f"{key} must be an array")
        return []
    if not isinstance(value, list):
        raise ManifestError(f"{key} must be an array")
    return value
