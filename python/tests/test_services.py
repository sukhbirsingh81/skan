"""The planner service and the BFF, wired together in process."""

import json
from pathlib import Path

import httpx2 as httpx
import pytest
from drone_traj_core import MissionPlanner
from fastapi.testclient import TestClient

from drone_traj import bff, planner_service
from drone_traj.web import loopback_host

SELECTION = json.dumps(
    {
        "takeoff": {"latitude": 0, "longitude": 0, "height": 0},
        "landing": {"latitude": 0, "longitude": 0.00005, "height": 0},
    }
)
LOCAL = {"host": "127.0.0.1:8080"}


@pytest.fixture
def planner():
    return TestClient(
        planner_service.create_app(MissionPlanner.free_space()), base_url="http://127.0.0.1:8081"
    )


@pytest.fixture
def frontend(tmp_path):
    (tmp_path / "index.html").write_text("<!doctype html>")
    (tmp_path / "app.css.map").write_text('{"version": 3}')
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "inter-ab12.woff2").write_bytes(b"wOF2")
    (tmp_path / "assets" / "notes.txt").write_text("private")
    (tmp_path / "secret.svg").write_text("<svg/>")
    workers = tmp_path / "cesium" / "1.147.0" / "Workers"
    workers.mkdir(parents=True)
    (workers / "createVerticesFromHeightmap.js").write_text("self.onmessage = null;")
    (tmp_path / "cesium" / "1.147.0" / "notes.md").write_text("private")
    upstream = planner_service.create_app(MissionPlanner.free_space())
    app = bff.create_app("http://127.0.0.1:8081", tmp_path, httpx.ASGITransport(app=upstream))
    with TestClient(app, base_url="http://127.0.0.1:8080") as client:
        yield client


def post(client, path, body, content_type="application/json"):
    return client.post(path, content=body, headers={"content-type": content_type})


@pytest.mark.parametrize(
    ("host", "allowed"),
    [
        ("localhost", True),
        ("LOCALHOST:8080", True),
        ("127.0.0.1:8080", True),
        ("127.5.0.1", True),
        ("[::1]:8080", True),
        ("::1", True),
        ("localhost:", False),
        ("localhost:99999", False),
        ("example.test", False),
        ("10.0.0.1:8080", False),
        ("[::1", False),
    ],
)
def test_loopback_hosts(host, allowed):
    assert loopback_host(host) is allowed


@pytest.mark.parametrize("client_name", ["planner", "frontend"])
def test_research_api_through_both_services(client_name, request):
    client = request.getfixturevalue(client_name)
    health = client.get("/api/health")
    assert health.json()["status"] == "ok"
    assert health.headers["cache-control"] == "no-store"
    assert health.headers["x-content-type-options"] == "nosniff"
    assert client.get("/api/scenarios").json()[0]["id"] == "clear"
    run = post(client, "/api/run", '{"goal":[4,3,3]}')
    assert run.status_code == 200
    assert run.json()["reference"][0]["state"]["time"] == 0.0
    assert "trace" not in run.json()
    for body, status in [('{"unknown":0}', 400), ('{"sample_interval":0.001}', 422)]:
        response = post(client, "/api/run", body)
        assert response.status_code == status
        assert isinstance(response.json()["error"], str)


@pytest.mark.parametrize("client_name", ["planner", "frontend"])
def test_mission_plan_and_edge_validation(client_name, request):
    client = request.getfixturevalue(client_name)
    plan = post(client, "/api/mission/plan", SELECTION)
    assert plan.status_code == 200
    assert "plan_id" not in plan.json()
    assert plan.json()["coverage"] == "free_space"
    assert post(client, "/api/mission/plan", "{}").status_code == 400
    assert post(client, "/api/mission/plan", SELECTION, "text/plain").status_code == 415
    assert post(client, "/api/run", " " * (64 * 1024 + 1)).status_code == 413
    assert post(client, "/api/mission/simulate", SELECTION).status_code == 404
    missing = client.get("/api/mission/plan")
    assert missing.status_code == 405
    assert missing.json() == {"error": "Method is unavailable for this endpoint."}
    foreign = client.get("/api/health", headers={"host": "example.test"})
    assert foreign.status_code == 400
    assert foreign.json() == {"error": "A loopback Host is required."}


INSPECTION = json.dumps(
    {
        "takeoff": {"latitude": 48.0, "longitude": 10.9996, "height": 500},
        "landing": {"latitude": 48.0, "longitude": 11.0004, "height": 500},
        "target": {
            "center": {"latitude": 48.0001, "longitude": 11.0, "height": 500},
            "width": 12,
            "depth": 10,
            "height": 8,
            "rotation": 15,
        },
        "settings": {"standoff": 8, "faces": ["front", "right", "roof"]},
    }
)


@pytest.mark.parametrize("client_name", ["planner", "frontend"])
def test_inspection_plan_through_both_services(client_name, request):
    client = request.getfixturevalue(client_name)
    response = post(client, "/api/inspection/plan", INSPECTION)
    assert response.status_code == 200, response.text
    plan = response.json()
    assert plan["geometry"] == "free_space"
    assert {vp["face"] for vp in plan["viewpoints"]} == {"front", "right", "roof"}
    assert plan["coverage"]["fraction"] > 0.9
    assert plan["reference"][-1]["time"] == plan["duration"]
    assert plan["camera"]["horizontal_fov"] == pytest.approx(84)
    bad = json.loads(INSPECTION)
    bad["settings"]["standoff"] = 100
    assert post(client, "/api/inspection/plan", json.dumps(bad)).status_code == 422
    assert post(client, "/api/inspection/plan", '{"target": 1}').status_code == 400


def test_structure_inspection_through_the_bff(frontend):
    request = json.loads(INSPECTION)
    target = request.pop("target")
    request["structure"] = {
        "center": target["center"],
        "rotation": 15,
        "blocks": [
            {"x": 0, "y": 0, "width": 16, "depth": 10, "height": 8, "faces": ["front", "roof"]},
            {"x": 0, "y": 0, "width": 6, "depth": 6, "base": 8, "height": 6, "faces": ["roof"]},
        ],
    }
    response = post(frontend, "/api/inspection/plan", json.dumps(request))
    assert response.status_code == 200, response.text
    plan = response.json()
    assert "target" not in plan
    assert len(plan["structure"]["blocks"]) == 2
    assert {vp["block"] for vp in plan["viewpoints"]} == {0, 1}
    # The podium roof under the stacked block is inside the structure.
    podium_roof = next(
        face for face in plan["coverage"]["faces"] if face["block"] == 0 and face["face"] == "roof"
    )
    assert any(podium_roof["hidden"]) and not all(podium_roof["hidden"])


def test_unconfigured_mission_planning_is_unavailable():
    client = TestClient(
        planner_service.create_app("No planning model configured."), base_url="http://localhost"
    )
    for path, body in [("/api/mission/plan", SELECTION), ("/api/inspection/plan", INSPECTION)]:
        response = post(client, path, body)
        assert response.status_code == 503
        assert response.json() == {"error": "No planning model configured."}


def test_bff_serves_exact_assets_and_map_config(frontend, monkeypatch):
    monkeypatch.setenv("DRONE_CESIUM_ION_TOKEN", "")
    monkeypatch.setenv("DRONE_GOOGLE_MAPS_API_KEY", "")
    index = frontend.get("/")
    assert index.status_code == 200
    assert index.headers["content-type"].startswith("text/html")
    # The page is checked on every load, and a missing file is never stored.
    assert index.headers["cache-control"] == "no-cache"
    assert frontend.get("/app.js").status_code == 404
    assert frontend.get("/app.js").headers["cache-control"] == "no-store"
    source_map = frontend.get("/app.css.map")
    assert source_map.status_code == 200
    assert source_map.headers["content-type"] == "application/json"
    assert frontend.get("/app.js.map").status_code == 404
    assert frontend.get("/../pyproject.toml").status_code == 404
    font = frontend.get("/assets/inter-ab12.woff2")
    assert font.status_code == 200
    assert font.headers["content-type"] == "font/woff2"
    # Only the asset's own policy: an added no-store would stop the browser caching it.
    assert font.headers["cache-control"] == "max-age=31536000, immutable"
    for path in ["/assets/notes.txt", "/assets/..%2Fsecret.svg", "/assets/.hidden.svg"]:
        assert frontend.get(path).status_code == 404, path
    worker = frontend.get("/cesium/1.147.0/Workers/createVerticesFromHeightmap.js")
    assert worker.status_code == 200
    assert worker.headers["content-type"].startswith("text/javascript")
    assert worker.headers["cache-control"] == "max-age=31536000, immutable"
    for path in [
        "/cesium/1.147.0/notes.md",
        "/cesium/1.147.0/Workers/missing.js",
        "/cesium/1.147.0/..%2F..%2Findex.html",
        "/cesium/%2E%2E/index.html",
        "/cesium/1.147.0/.hidden.js",
    ]:
        assert frontend.get(path).status_code == 404, path
    assert frontend.get("/api/map-config").json()["configured"] is False
    assert frontend.get("/docs").status_code == 404


def test_bff_reports_an_unreachable_planner(tmp_path):
    def refuse(request):
        raise httpx.ConnectError("refused", request=request)

    app = bff.create_app("http://127.0.0.1:9", tmp_path, httpx.MockTransport(refuse))
    with TestClient(app, base_url="http://127.0.0.1:8080") as client:
        response = post(client, "/api/mission/plan", SELECTION)
    assert response.status_code == 502
    assert response.json() == {"error": "The planning service is unavailable."}


def test_bff_serves_the_ui_bundled_in_the_package():
    import drone_traj

    assert Path(drone_traj.__file__).parent / "static" == bff.STATIC
