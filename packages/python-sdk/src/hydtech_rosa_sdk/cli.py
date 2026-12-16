"""Zero-touch CLI for ROSA Python integrations."""

from __future__ import annotations

import argparse
import importlib.util
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import ensure_env, read_env
from .manifest import MANIFEST_FILE, has_endpoints, write_manifest
from .scanner import ScanResult, scan_app

DEFAULT_PORT = 8000
ENTRY_CANDIDATES = ("main.py", "app.py", "src/main.py", "src/app.py")
_APP_ASSIGN = re.compile(
    r"^([ \t]*)([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(FastAPI|Flask|create_app|make_app|create_application)[ \t]*\(",
    re.MULTILINE,
)
_CATCHALL = re.compile(
    r"^[ \t]*@[A-Za-z_][A-Za-z0-9_]*\.(?:get|route|api_route)\([ \t]*[\"'](?:/\{.*\}|/<.*>)[\"']",
    re.MULTILINE,
)
_TERMINATORS = (
    re.compile(r"^[ \t]*if[ \t]+__name__[ \t]*==", re.MULTILINE),
    re.compile(r"^[ \t]*(?:uvicorn\.run|app\.run)[ \t]*\(", re.MULTILINE),
    re.compile(r"^[ \t]*@[A-Za-z_][A-Za-z0-9_]*\.(?:exception_handler|errorhandler)\(404", re.MULTILINE),
)


@dataclass
class InitResult:
    framework: str
    entrypoint: str
    manifest_path: str
    env_port: int
    api_key: str | None
    internal_token_detected: bool
    patched: bool
    files: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    scan: ScanResult | None = None


@dataclass
class LoadedApp:
    app: Any
    framework: str
    path: Path
    variable: str
    module: Any


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="rosa-sdk", description="ROSA AI zero-touch connector")
    sub = parser.add_subparsers(dest="command")
    init_parser = sub.add_parser("init", help="scan the app, write manifest/.env, and mount /rosa")
    init_parser.add_argument("--app", default=None, help="module:attribute, e.g. main:app")
    init_parser.add_argument("--force", action="store_true", help="overwrite an existing manifest")
    init_parser.add_argument("--no-patch", action="store_true", help="do not patch the entrypoint")
    init_parser.add_argument("--port", type=int, default=None, help="override the detected app port")
    sync_parser = sub.add_parser("sync", help="refresh rosa.manifest.json from live routes")
    sync_parser.add_argument("--app", default=None, help="module:attribute, e.g. main:app")

    args = parser.parse_args(argv)
    if args.command in (None, "init"):
        result = init_project(
            Path.cwd(),
            app_spec=getattr(args, "app", None),
            force=getattr(args, "force", False),
            no_patch=getattr(args, "no_patch", False),
            port=getattr(args, "port", None),
        )
        _report_init(result)
        return 0
    if args.command == "sync":
        result = sync_project(Path.cwd(), app_spec=args.app)
        print(f"updated {result.manifest_path}")
        _report_scan(result.scan)
        return 0
    parser.error(f"unknown command: {args.command}")
    return 2


def init_project(
    root: str | Path = ".",
    *,
    app_spec: str | None = None,
    force: bool = False,
    no_patch: bool = False,
    port: int | None = None,
) -> InitResult:
    root_path = Path(root).resolve()
    loaded = load_app(root_path, app_spec)
    source = loaded.path.read_text(encoding="utf-8-sig")
    detected_port = port or _detect_port(source, root_path) or DEFAULT_PORT
    name, description = _project_metadata(root_path, loaded.app)

    scan = scan_app(loaded.app, system_name=name, system_description=description)
    manifest = scan.manifest()
    manifest_path = root_path / MANIFEST_FILE
    files: list[str] = []
    skipped: list[str] = []

    if manifest_path.exists() and not force:
        skipped.append(str(manifest_path))
    else:
        write_manifest(manifest_path, manifest)
        files.append(str(manifest_path))

    patched = False
    if not no_patch:
        patched = patch_entrypoint(loaded.path, loaded.framework, loaded.variable)

    env_result = ensure_env(root_path, detected_port)
    _ensure_gitignore(root_path)

    return InitResult(
        framework=loaded.framework,
        entrypoint=str(loaded.path),
        manifest_path=str(manifest_path),
        env_port=detected_port,
        api_key=env_result.api_key,
        internal_token_detected=env_result.internal_token is not None,
        patched=patched,
        files=files,
        skipped=skipped,
        scan=scan,
    )


def sync_project(root: str | Path = ".", *, app_spec: str | None = None) -> InitResult:
    root_path = Path(root).resolve()
    loaded = load_app(root_path, app_spec)
    name, description = _project_metadata(root_path, loaded.app)
    scan = scan_app(loaded.app, system_name=name, system_description=description)
    manifest_path = root_path / MANIFEST_FILE
    if has_endpoints(scan.manifest()):
        write_manifest(manifest_path, scan.manifest())
    return InitResult(
        framework=loaded.framework,
        entrypoint=str(loaded.path),
        manifest_path=str(manifest_path),
        env_port=DEFAULT_PORT,
        api_key=None,
        internal_token_detected=False,
        patched=False,
        scan=scan,
    )


def load_app(root: str | Path, app_spec: str | None = None) -> LoadedApp:
    root_path = Path(root).resolve()
    if app_spec:
        module_name, separator, attribute = app_spec.partition(":")
        if not separator or not module_name or not attribute:
            raise ValueError("--app must be in module:attribute form, e.g. main:app")
        _add_sys_path(root_path)
        module = _import_module(module_name, root_path)
        app = getattr(module, attribute, None)
        if app is None:
            raise ValueError(f"{module_name}:{attribute} not found")
        return LoadedApp(app, _framework_of(app), Path(getattr(module, "__file__", root_path / "main.py")), attribute, module)

    for relative in ENTRY_CANDIDATES:
        path = root_path / relative
        if not path.exists():
            continue
        module = _load_file_module(path, root_path)
        for variable, value in vars(module).items():
            if variable.startswith("_"):
                continue
            framework = _framework_of(value)
            if framework:
                return LoadedApp(value, framework, path, variable, module)
    raise FileNotFoundError(
        "No FastAPI or Flask app found. Looked for main.py, app.py, src/main.py, src/app.py. "
        "Use --app module:attribute."
    )


def patch_entrypoint(path: str | Path, framework: str, app_variable: str = "app") -> bool:
    file = Path(path)
    source = file.read_text(encoding="utf-8-sig")
    function_name = "mount_fastapi" if framework == "fastapi" else "mount_flask"
    if f"{function_name}(" in source:
        return False

    import_line = f"from hydtech_rosa_sdk import {function_name}"
    if "from hydtech_rosa_sdk import" not in source:
        source = _insert_after_imports(source, import_line)

    call = f"{function_name}({app_variable})"
    assignment = _APP_ASSIGN.search(source)
    if assignment is not None:
        variable = assignment.group(2)
        if variable == app_variable or framework == "fastapi":
            start = assignment.start()
            end = _statement_end(source, assignment.end() - 1)
            line_start = source.rfind("\n", 0, start) + 1
            indent = source[line_start:start]
            insertion = f"\n{indent}{function_name}({variable})"
            source = source[:end] + insertion + source[end:]
            file.write_bytes(source.encode("utf-8"))
            return True

    positions = [match.start() for pattern in _TERMINATORS for match in [pattern.search(source)] if match]
    catchall = _CATCHALL.search(source)
    if catchall:
        positions.append(catchall.start())
    index = min(positions) if positions else len(source)
    line_start = source.rfind("\n", 0, index) + 1
    indent = source[line_start:index] if source[line_start:index].strip() == "" else ""
    prefix = "" if index == len(source) and source.endswith("\n") else "\n"
    if index == len(source) and not source.endswith("\n") and source:
        prefix = "\n"
    source = source[:index] + prefix + f"{indent}{call}\n" + source[index:]
    file.write_bytes(source.encode("utf-8"))
    return True


def _report_init(result: InitResult) -> None:
    for file in result.files:
        print(f"created {file}")
    for file in result.skipped:
        print(f"skipped {file} (already exists; use --force)")
    if result.patched:
        print(f"patched {result.entrypoint} (mounted /rosa)")
    print()
    print(f"ROSA_API_KEY={result.api_key}" if result.api_key else "ROSA_API_KEY already present in .env")
    print(f"APP_BASE_URL=http://127.0.0.1:{result.env_port}")
    print(f"APP_INTERNAL_TOKEN: {'detected and written to .env' if result.internal_token_detected else 'not detected'}")
    print(f"port: {result.env_port}")
    if result.scan:
        _report_scan(result.scan)


def _report_scan(scan: ScanResult | None) -> None:
    if scan is None:
        return
    tables = ", ".join(table["name"] for table in scan.tables) or "-"
    actions = ", ".join(action["name"] for action in scan.actions) or "-"
    print(f"tables ({len(scan.tables)}): {tables}")
    print(f"actions ({len(scan.actions)}): {actions}")


def _load_file_module(path: Path, root: Path) -> Any:
    _add_sys_path(root)
    _add_sys_path(path.parent)
    name = f"_rosa_target_{abs(hash(path)) & 0xFFFFFFFF:x}"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot import {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def _import_module(module_name: str, root: Path) -> Any:
    import importlib

    _add_sys_path(root)
    _add_sys_path(root / "src")
    return importlib.import_module(module_name)


def _add_sys_path(path: Path) -> None:
    value = str(path)
    if value not in sys.path:
        sys.path.insert(0, value)


def _framework_of(value: Any) -> str:
    klass = f"{type(value).__module__}.{type(value).__name__}".lower()
    if "fastapi" in klass and hasattr(value, "routes"):
        return "fastapi"
    if "flask" in klass and hasattr(value, "url_map"):
        return "flask"
    return ""


def _detect_port(source: str, root: Path) -> int | None:
    match = re.search(r"\bport[ \t]*=[ \t]*(\d+)", source)
    if match:
        return int(match.group(1))
    values = read_env(root / ".env")
    for name in ("PORT", "APP_PORT"):
        raw = values.get(name, "").strip() or os.environ.get(name, "").strip()
        if raw.isdigit():
            return int(raw)
    return None


def _project_metadata(root: Path, app: Any) -> tuple[str, str]:
    name = ""
    description = ""
    pyproject = root / "pyproject.toml"
    if pyproject.exists():
        try:
            import tomllib

            data = tomllib.loads(pyproject.read_text(encoding="utf-8-sig"))
            project = data.get("project", {}) if isinstance(data, dict) else {}
            if isinstance(project.get("name"), str):
                name = project["name"]
            if isinstance(project.get("description"), str):
                description = project["description"]
        except Exception:
            text = pyproject.read_text(encoding="utf-8-sig", errors="ignore")
            name_match = re.search(r'(?m)^\s*name\s*=\s*"([^"]+)"', text)
            desc_match = re.search(r'(?m)^\s*description\s*=\s*"([^"]+)"', text)
            name = name_match.group(1) if name_match else ""
            description = desc_match.group(1) if desc_match else ""

    if not name:
        name = (
            getattr(app, "title", None)
            or getattr(app, "name", None)
            or "ROSA Python System"
        )
    if not description:
        description = (
            getattr(app, "description", None)
            or f"Auto-discovered ROSA integration for {name}"
        )
    return str(name), str(description)


def _insert_after_imports(source: str, line: str) -> str:
    lines = source.splitlines(keepends=True)
    last = 0
    depth = 0
    for index, raw in enumerate(lines):
        stripped = raw.strip()
        if depth == 0 and (raw.startswith("import ") or raw.startswith("from ")):
            depth += raw.count("(") - raw.count(")")
            last = index + 1
        elif depth > 0:
            depth += raw.count("(") - raw.count(")")
            last = index + 1
        elif stripped and not stripped.startswith(("#", '"""', "'''")):
            if index == 0:
                continue
    insertion = f"{line}\n"
    if last == 0:
        return insertion + source
    return "".join(lines[:last]) + insertion + "".join(lines[last:])


def _statement_end(source: str, open_paren: int) -> int:
    depth = 0
    index = open_paren
    while index < len(source):
        char = source[index]
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                end = index + 1
                while end < len(source) and source[end] != "\n":
                    end += 1
                return end
        index += 1
    return len(source)


def _ensure_gitignore(root: Path) -> None:
    path = root / ".gitignore"
    current = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    if any(line.strip() == ".env" for line in current.splitlines()):
        return
    newline = "" if not current or current.endswith("\n") else "\n"
    path.write_bytes(f"{current}{newline}.env\n".encode("utf-8"))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
