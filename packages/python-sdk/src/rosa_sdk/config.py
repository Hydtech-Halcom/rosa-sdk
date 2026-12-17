"""Environment and dotenv helpers for the ROSA connector."""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

INTERNAL_TOKEN_CANDIDATES = (
    "INTERNAL_API_TOKEN",
    "API_SECRET_TOKEN",
    "SERVICE_TOKEN",
    "BACKEND_API_TOKEN",
)

DEFAULT_APP_BASE_URL = "http://127.0.0.1:8000"
DEFAULT_API_KEY_PREFIX = "rosa_"


def parse_env_text(text: str) -> dict[str, str]:
    """Parse a dotenv file without requiring python-dotenv."""
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key or not key.replace("_", "").isalnum() or key[0].isdigit():
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key] = value
    return values


def read_env(path: str | os.PathLike[str]) -> dict[str, str]:
    """Read a dotenv file, tolerating a UTF-8 BOM on Windows."""
    file = Path(path)
    if not file.exists():
        return {}
    return parse_env_text(file.read_text(encoding="utf-8-sig"))


def load_dotenv(path: str | os.PathLike[str] = ".env") -> dict[str, str]:
    """Load a dotenv file into os.environ without overriding existing values."""
    values = read_env(path)
    for key, value in values.items():
        os.environ.setdefault(key, value)
    return values


def detect_internal_token(values: Mapping[str, str]) -> str | None:
    for name in INTERNAL_TOKEN_CANDIDATES:
        token = values.get(name, "").strip()
        if token:
            return token
    return None


def generate_api_key() -> str:
    return f"{DEFAULT_API_KEY_PREFIX}{secrets.token_hex(20)}"


@dataclass(frozen=True)
class RosaConfig:
    app_base_url: str = DEFAULT_APP_BASE_URL
    app_internal_token: str = ""
    rosa_api_key: str = ""

    @classmethod
    def from_env(cls, env_path: str | os.PathLike[str] = ".env") -> "RosaConfig":
        load_dotenv(env_path)
        return cls(
            app_base_url=(os.environ.get("APP_BASE_URL") or DEFAULT_APP_BASE_URL).rstrip("/"),
            app_internal_token=os.environ.get("APP_INTERNAL_TOKEN", ""),
            rosa_api_key=os.environ.get("ROSA_API_KEY", ""),
        )


@dataclass(frozen=True)
class InitEnvResult:
    api_key: str | None
    internal_token: str | None
    port: int


def ensure_env(root: str | os.PathLike[str], port: int, *, default_base_url: str | None = None) -> InitEnvResult:
    """Create or fill .env with ROSA_API_KEY, APP_BASE_URL, APP_INTERNAL_TOKEN.

    Existing non-empty values are preserved. The file is always written as
    UTF-8 without BOM, even when the original file had one.
    """
    path = Path(root) / ".env"
    text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    values = parse_env_text(text)
    generated: str | None = None

    api_key = values.get("ROSA_API_KEY", "").strip()
    if not api_key:
        api_key = generate_api_key()
        generated = api_key
        text = _set_env_value(text, "ROSA_API_KEY", api_key)

    base_url = values.get("APP_BASE_URL", "").strip()
    if not base_url:
        text = _set_env_value(text, "APP_BASE_URL", default_base_url or f"http://127.0.0.1:{port}")

    token = values.get("APP_INTERNAL_TOKEN", "").strip()
    if not token:
        detected = detect_internal_token(values)
        if detected:
            token = detected
            text = _set_env_value(text, "APP_INTERNAL_TOKEN", detected)

    path.write_bytes(_normalize_newlines(text).encode("utf-8"))
    return InitEnvResult(api_key=generated, internal_token=token or None, port=port)


def _set_env_value(text: str, name: str, value: str) -> str:
    lines = text.splitlines()
    pattern = f"{name}="
    replaced = False
    out: list[str] = []
    for line in lines:
        stripped = line.lstrip()
        if stripped.startswith(pattern):
            out.append(f"{name}={value}")
            replaced = True
        else:
            out.append(line)
    if not replaced:
        out.append(f"{name}={value}")
    return "\n".join(out) + "\n"


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")
