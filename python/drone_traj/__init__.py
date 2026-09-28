"""4D drone route planning with a Rust numerical core.

The compiled `drone_traj_core` extension (the `drone-traj-core` package) holds
all planning computation.
Python code exchanges UTF-8 JSON bytes with it and adds only service plumbing.
"""

import json
from typing import Any

from drone_traj_core import (
    SCHEMA_VERSION,
    InvalidRequest,
    MalformedRequest,
    MissionPlanner,
    PlanningError,
    PlanningFailed,
    PlanningUnavailable,
    presets_json,
    run_scenario_json,
)

__all__ = [
    "SCHEMA_VERSION",
    "InvalidRequest",
    "MalformedRequest",
    "MissionPlanner",
    "PlanningError",
    "PlanningFailed",
    "PlanningUnavailable",
    "presets",
    "presets_json",
    "run_scenario",
    "run_scenario_json",
]


def presets() -> list[dict[str, Any]]:
    """Returns the scenario presets as Python objects."""
    return json.loads(presets_json())


def run_scenario(request: dict[str, Any] | None = None) -> dict[str, Any]:
    """Plans a research scenario; omitted fields take the urban preset."""
    return json.loads(run_scenario_json(json.dumps(request or {}).encode()))
