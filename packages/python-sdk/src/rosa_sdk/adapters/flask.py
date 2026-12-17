"""Flask adapter for the ROSA /rosa contract."""

from __future__ import annotations

import json
from typing import Any

from ..gateway import DEFAULT_BASE_PATH, RosaResponse, RosaSDK
from ..manifest import ManifestError


def mount_flask(
    app: Any,
    sdk: RosaSDK | None = None,
    *,
    manifest_path: str = "rosa.manifest.json",
    env_path: str = ".env",
    path: str | None = None,
) -> RosaSDK:
    """Register GET/POST /rosa on a Flask app before catch-all routes."""
    try:
        from flask import Response, request
    except ImportError as exc:  # pragma: no cover - exercised only without extra
        raise ImportError("install rosa-sdk[flask] to use mount_flask") from exc

    connector = sdk
    if connector is None:
        try:
            connector = RosaSDK.from_manifest(manifest_path, env_path=env_path)
        except ManifestError:
            # `rosa-sdk init` imports the entrypoint before it writes the
            # manifest, so keep the mount lazy until the first request.
            connector = None
    route_path = path or (connector.base_path if connector else DEFAULT_BASE_PATH)

    def active_connector() -> RosaSDK:
        nonlocal connector
        if connector is None:
            connector = RosaSDK.from_manifest(manifest_path, env_path=env_path)
        return connector

    def rosa_endpoint() -> Response:
        try:
            body = request.get_data() if request.method.upper() == "POST" else None
            result = active_connector().handle(
                request.method,
                request.path,
                request.args.to_dict(flat=False),
                dict(request.headers),
                body,
            )
        except Exception:
            result = RosaResponse(
                500,
                {
                    "error": True,
                    "code": "INTERNAL_ERROR",
                    "message": "Unexpected server error",
                },
            )
        return Response(
            json.dumps(result.body, ensure_ascii=False),
            status=result.status,
            content_type="application/json; charset=utf-8",
        )

    app.add_url_rule(
        route_path,
        endpoint="rosa",
        view_func=rosa_endpoint,
        methods=["GET", "POST"],
    )
    return connector
