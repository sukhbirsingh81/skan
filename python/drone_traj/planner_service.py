"""Backend planning service: a FastAPI front for the Rust planning core.

All computation runs in the compiled `drone_traj_core` extension on worker
threads with the GIL released. Request bodies go to Rust unparsed and the JSON
it produces is returned as-is, so Python never walks the reference arrays.

Run with `uvicorn drone_traj.planner_service:create_app --factory`.
"""

import logging
from collections.abc import Callable

import anyio.to_thread
import drone_traj_core as _core
from anyio import CapacityLimiter
from drone_traj_core import (
    InvalidRequest,
    MalformedRequest,
    MissionPlanner,
    PlanningError,
    PlanningFailed,
    PlanningUnavailable,
)
from fastapi import FastAPI, Request, Response

from drone_traj import settings, web

MAX_WORKERS = 4
NOT_CONFIGURED = "Planning is not configured for this site. Contact your administrator."
_STATUS: dict[type[PlanningError], int] = {
    MalformedRequest: 400,
    InvalidRequest: 422,
    PlanningUnavailable: 503,
    PlanningFailed: 500,
}
log = logging.getLogger(__name__)


def configured_planner() -> MissionPlanner | str:
    """The mission planner selected by local settings, or why there is none."""
    path = settings.value("DRONE_SITE_MODEL")
    if path:
        try:
            return MissionPlanner.from_site_model(path)
        except PlanningError as error:
            log.error("%s", error)
            return "The configured site model could not be loaded."
    if settings.value("DRONE_ALLOW_FREE_SPACE") == "1":
        return MissionPlanner.free_space()
    return NOT_CONFIGURED


def create_app(planner: MissionPlanner | str | None = None) -> FastAPI:
    """Builds the service; by default the mission planner comes from settings."""
    settings.local_values()
    missions = configured_planner() if planner is None else planner
    limiter = CapacityLimiter(MAX_WORKERS)
    app = web.create("drone-traj planner", version=str(_core.SCHEMA_VERSION))

    @app.exception_handler(PlanningError)
    async def planning_error(_: Request, error: PlanningError) -> Response:
        return web.error_response(_STATUS.get(type(error), 500), str(error))

    async def compute(function: Callable[[bytes], bytes], body: bytes) -> Response:
        if limiter.available_tokens == 0:
            raise web.ApiError(503, "All planning workers are busy.")
        output = await anyio.to_thread.run_sync(function, body, limiter=limiter)
        return Response(output, media_type=web.JSON)

    @app.get("/api/health")
    async def health() -> dict[str, object]:
        return {"status": "ok", "schema_version": _core.SCHEMA_VERSION}

    @app.get("/api/scenarios")
    async def scenarios() -> Response:
        return Response(_core.presets_json(), media_type=web.JSON)

    @app.post("/api/run")
    async def run(request: Request) -> Response:
        return await compute(_core.run_scenario_json, await web.json_body(request))

    @app.post("/api/mission/plan")
    async def plan(request: Request) -> Response:
        body = await web.json_body(request)
        if isinstance(missions, str):
            raise web.ApiError(503, missions)
        return await compute(missions.plan_json, body)

    @app.post("/api/inspection/plan")
    async def inspect(request: Request) -> Response:
        body = await web.json_body(request)
        if isinstance(missions, str):
            raise web.ApiError(503, missions)
        return await compute(missions.inspect_json, body)

    return app
