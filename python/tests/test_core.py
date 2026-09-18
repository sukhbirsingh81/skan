"""The compiled Rust core behaves the same through the Python bindings."""

import json

import pytest

import drone_traj
from drone_traj import MissionPlanner

SELECTION = {
    "takeoff": {"latitude": 48.0, "longitude": 11.0, "height": 500.0},
    "landing": {"latitude": 48.0, "longitude": 11.0001, "height": 500.0},
}


def test_presets_and_scenarios_match_the_rust_contract():
    assert [preset["id"] for preset in drone_traj.presets()] == ["clear", "urban", "wind"]
    output = drone_traj.run_scenario({"goal": [4, 3, 3]})
    assert output["schema_version"] == drone_traj.SCHEMA_VERSION
    assert output["reference"][0]["state"]["time"] == 0.0
    assert "trace" not in output
    urban = drone_traj.run_scenario()
    assert urban["route"]["distance"] == pytest.approx(45.718, abs=1e-3)
    assert urban["route"]["duration"] == pytest.approx(62.815, abs=1e-3)


def test_errors_map_to_typed_exceptions():
    with pytest.raises(drone_traj.MalformedRequest, match="Invalid scenario JSON"):
        drone_traj.run_scenario_json(b'{"controller":"tube"}')
    with pytest.raises(drone_traj.InvalidRequest):
        drone_traj.run_scenario_json(b'{"sample_interval":0.001}')
    with pytest.raises(drone_traj.MalformedRequest):
        MissionPlanner.free_space().plan_json(b"{}")
    with pytest.raises(drone_traj.PlanningUnavailable):
        MissionPlanner.from_site_model("/nonexistent/site.json")
    assert issubclass(drone_traj.PlanningFailed, drone_traj.PlanningError)


def test_mission_plans_are_deterministic_bytes():
    planner = MissionPlanner.free_space()
    body = json.dumps(SELECTION).encode()
    first = planner.plan_json(body)
    assert first == planner.plan_json(body)
    plan = json.loads(first)
    assert plan["coverage"] == "free_space"
    assert len(plan["waypoints"]) == 4
    assert plan["reference"][-1]["state"]["time"] == plan["duration"]
