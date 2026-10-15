"""Backend for frontend: serves the operator UI and its runtime map settings,
and forwards API calls to the planner service.

The BFF validates framing at the edge, then streams bodies to the planner and
returns its status and JSON unchanged. Run with
`uvicorn drone_traj.bff:create_app --factory`.
"""

import json
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx2 as httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import FileResponse

from drone_traj import buildings, footprints, settings, web
from drone_traj.map_config import browser_config

DEFAULT_PLANNER = "http://127.0.0.1:8081"
# The operator UI built by `npm --prefix frontend run build`, shipped in this package.
STATIC = Path(__file__).parent / "static"
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/app.css": ("app.css", "text/css; charset=utf-8"),
    # Source maps, so browser developer tools can show the original sources.
    "/app.js.map": ("app.js.map", "application/json"),
    "/app.css.map": ("app.css.map", "application/json"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}
# Fonts and images the bundle references, served by plain file name from `assets/`.
MEDIA = {".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png"}
SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
# The bundled Cesium build, served under /cesium/<version>/ by the file types it contains.
CESIUM_MEDIA = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".xml": "application/xml",
}
IMMUTABLE = {"cache-control": "max-age=31536000, immutable"}
# The page and its bundle change with each build: the browser checks them every
# time and gets a quick 304 when they have not changed.
REVALIDATE = {"cache-control": "no-cache"}
TIMEOUT = httpx.Timeout(30.0, connect=2.0)


def create_app(
    planner_url: str | None = None,
    static_dir: Path | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    lookup_transport: httpx.AsyncBaseTransport | None = None,
    data_dir: Path | None = None,
) -> FastAPI:
    """Builds the BFF. The transports let tests route calls to an in-process planner
    and to fake building data servers; `data_dir` keeps their downloads."""
    settings.local_values()
    lookup = footprints.FootprintLookup(footprints.configured_source(), lookup_transport)
    area_lookup = buildings.AreaLookup(lookup, lookup_transport, data_dir)
    planner_url = planner_url or settings.value("DRONE_PLANNER_URL") or DEFAULT_PLANNER
    assets = static_dir or Path(settings.value("DRONE_STATIC_DIR") or STATIC)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        async with httpx.AsyncClient(
            base_url=planner_url, transport=transport, timeout=TIMEOUT
        ) as client:
            app.state.planner = client
            yield

    app = web.create(
        "drone-traj BFF", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
    )

    async def forward(request: Request, body: bytes | None = None) -> Response:
        client: httpx.AsyncClient = request.app.state.planner
        headers = {"content-type": web.JSON} if body is not None else {}
        try:
            upstream = await client.request(
                request.method, request.url.path, content=body, headers=headers
            )
        except httpx.TimeoutException as error:
            raise web.ApiError(504, "The planning service did not respond in time.") from error
        except httpx.HTTPError as error:
            raise web.ApiError(502, "The planning service is unavailable.") from error
        return Response(upstream.content, upstream.status_code, media_type=web.JSON)

    @app.get("/api/map-config")
    async def map_config() -> dict[str, object]:
        return {
            **browser_config(),
            "building_lookup": lookup.source is not None,
            "building_sources": area_lookup.available(),
        }

    @app.get("/api/building-outline")
    async def building_outline(latitude: float, longitude: float) -> Response:
        found = await lookup.find(latitude, longitude)
        if found is None:
            raise web.ApiError(404, "No building outline is mapped here. Draw the shape instead.")
        return Response(json.dumps(found), media_type=web.JSON)

    @app.post("/api/buildings")
    async def area_buildings(request: Request) -> Response:
        try:
            body = json.loads(await web.json_body(request))
        except ValueError as error:
            raise web.ApiError(400, "Send the area as JSON.") from error
        if not isinstance(body, dict):
            raise web.ApiError(400, "Send the area as JSON.")
        found = await area_lookup.find(body.get("area"), body.get("source"))
        return Response(json.dumps(found), media_type=web.JSON)

    @app.get("/api/health")
    @app.get("/api/scenarios")
    async def forward_get(request: Request) -> Response:
        return await forward(request)

    @app.post("/api/run")
    @app.post("/api/mission/plan")
    @app.post("/api/inspection/plan")
    async def forward_post(request: Request) -> Response:
        return await forward(request, await web.json_body(request))

    def asset(name: str, media_type: str):
        async def serve() -> FileResponse:
            path = assets / name
            if not path.is_file():
                raise web.ApiError(
                    404,
                    "The operator UI is missing. Build it with npm --prefix frontend run build.",
                )
            return FileResponse(path, media_type=media_type, headers=REVALIDATE)

        return serve

    for route, (name, media_type) in ASSETS.items():
        app.add_api_route(route, asset(name, media_type), methods=["GET"], include_in_schema=False)

    @app.get("/assets/{name}", include_in_schema=False)
    async def bundled(name: str) -> FileResponse:
        media_type = MEDIA.get(Path(name).suffix)
        path = assets / "assets" / name
        if not (SAFE_NAME.fullmatch(name) and media_type and path.is_file()):
            raise web.ApiError(404, "Not found.")
        return FileResponse(path, media_type=media_type, headers=IMMUTABLE)

    @app.get("/cesium/{path:path}", include_in_schema=False)
    async def cesium(path: str) -> FileResponse:
        parts = path.split("/")
        media_type = CESIUM_MEDIA.get(Path(path).suffix.lower())
        file = assets.joinpath("cesium", *parts)
        if not (
            media_type
            and len(parts) <= 8
            and all(SAFE_NAME.fullmatch(part) for part in parts)
            and file.is_file()
        ):
            raise web.ApiError(404, "Not found.")
        return FileResponse(file, media_type=media_type, headers=IMMUTABLE)

    return app
