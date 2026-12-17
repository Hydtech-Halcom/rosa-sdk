"""FastAPI adapter for the ROSA /rosa contract."""

from __future__ import annotations

from typing import Any

from ..gateway import DEFAULT_BASE_PATH, RosaResponse, RosaSDK
from ..manifest import ManifestError


def mount_fastapi(
    app: Any,
    sdk: RosaSDK | None = None,
    *,
    manifest_path: str = "rosa.manifest.json",
    env_path: str = ".env",
    path: str | None = None,
) -> RosaSDK:
    """Mount GET/POST /rosa on a FastAPI app before catch-all routes.

    Returns the connector instance so callers can reuse it for tests.
    """
    try:
        from fastapi import APIRouter, Request
        from fastapi.responses import JSONResponse
    except ImportError as exc:  # pragma: no cover - exercised only without extra
        raise ImportError("install rosa-sdk[fastapi] to use mount_fastapi") from exc

    connector = sdk
    if connector is None:
        try:
            connector = RosaSDK.from_manifest(manifest_path, env_path=env_path)
        except ManifestError:
            # `rosa-sdk init` imports the entrypoint before it writes the
            # manifest, so keep the mount lazy until the first request.
            connector = None
    route_path = path or (connector.base_path if connector else DEFAULT_BASE_PATH)
    router = APIRouter()

    def active_connector() -> RosaSDK:
        nonlocal connector
        if connector is None:
            connector = RosaSDK.from_manifest(manifest_path, env_path=env_path)
        return connector

    async def rosa_endpoint(request: Request) -> JSONResponse:
        try:
            body = await request.body() if request.method.upper() == "POST" else None
            query: dict[str, Any] = {}
            for key, value in request.query_params.multi_items():
                existing = query.get(key)
                if existing is None:
                    query[key] = value
                elif isinstance(existing, list):
                    existing.append(value)
                else:
                    query[key] = [existing, value]
            result = await active_connector().handle_async(
                request.method,
                request.url.path,
                query,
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
        return JSONResponse(result.body, status_code=result.status)

    # `from __future__ import annotations` stores annotations as strings and the
    # framework imports happen inside this function, so resolve them explicitly.
    rosa_endpoint.__annotations__ = {"request": Request, "return": JSONResponse}
    router.add_api_route(
        route_path,
        rosa_endpoint,
        methods=["GET", "POST"],
        include_in_schema=False,
        name="rosa",
    )
    app.include_router(router)
    return connector
