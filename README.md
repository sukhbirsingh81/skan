# drone-traj

Planning for 4D multirotor trajectories: collision-checked routes in space, timed as smooth references with explicit speed, acceleration and mean-wind bounds. The main application plans camera inspections of a marked structure and plays them back in a simulated dual view. The numerical core is a Rust workspace. Python FastAPI services expose it over HTTP: a planner backend and a backend for frontend (BFF) that serves a simple Cesium map, where an operator chooses takeoff and landing and plans a route. Research scenarios and JSON export are available through the CLI and the API.

The project currently concentrates on 4D planning. Tracking (point-mass and tube MPC) and the rigid-body vehicle model have been set aside for now. That code is preserved unchanged on the `archive/simulator-mpc` branch.

## Run

Settings such as the map credential and the site model go in an ignored project-root `.env`; copy `.env.example`. See the [operator guide](docs/OPERATOR.md).

From a checkout, with [uv](https://docs.astral.sh/uv/), Rust/Cargo 1.100.0 or later and Node 22+:

```sh
npm --prefix frontend ci && npm --prefix frontend run build   # builds the UI into the package
uv run drone-traj serve                                       # open http://127.0.0.1:8080
```

The first `uv run` compiles the Rust core. After that, uv rebuilds it only when Rust sources change. What each kind of work needs:

| You are… | You need | Run |
| --- | --- | --- |
| Running the app from built packages | uv | `uv tool install drone_traj-*.whl --with drone_traj_core-*.whl`, then `drone-traj serve` |
| Changing the Python services | uv | `uv run drone-traj serve` |
| Changing the UI | uv, Node | `npm --prefix frontend run build`, then serve |
| Changing the Rust core | uv, Cargo | `uv run drone-traj serve` (rebuilds the core) |
| Checking everything | uv, Cargo, Node | `uv run drone-traj check` |

To build the two wheels, run `uv build --all-packages`. The `drone-traj-core` wheel is platform-specific and targets the stable ABI of Python 3.11 and later. The `drone-traj` wheel is pure Python and contains the built UI.

The numerical libraries and research CLI also run on Cargo alone:

```sh
cargo run --locked --example basic_trajectory
cargo run --locked --example advanced_trajectory
cargo run --locked -p drone-app -- --scenario wind --output wind.json
```

The advanced example routes around a building under altitude-dependent wind and prints the smooth reference's timing, wind bounds and timed waypoints. See [scenario inputs, outputs and observed results](docs/SCENARIOS.md).

## Operator interface

The interface uses Google Photorealistic 3D Tiles in Cesium for camera inspections:

1. Mark a structure by clicking the ground beside it and its top. Then adjust the box to match it.
2. Choose the faces, stand-off distance, overlap and lens.
3. Click takeoff and landing.
4. Press **Plan inspection**, then play the flight.

The 3D scene shows the route, the viewpoints, the per-face coverage and the drone. A second pane shows the simulated view from the drone camera. The planner places viewpoints from the camera footprint, orders them around the structure, connects them with collision-checked legs and times position, heading and gimbal pitch together. See [Inspection planning](docs/INSPECTION.md).

An administrator configures an eligible Cesium ion token or Google Map Tiles API key, plus independently supplied site geometry. An explicit free-space demonstration is available when building data is not configured and is labeled accordingly. The photorealistic map is not silently treated as a collision model. See the [map setup and operator guide](docs/OPERATOR.md).

`uv run drone-traj serve` runs the planner service on port 8081 and the BFF on 8080, both bound to loopback, in one process; Ctrl+C stops both. Open **http://127.0.0.1:8080**. The map needs internet access, eligible credentials and a WebGL-capable browser. The BFF also forwards the research `GET /api/scenarios` and `POST /api/run` endpoints; `run` plans a scenario and returns its sampled reference.

## Services and the Rust–Python boundary

| Service | Module | Responsibility |
| --- | --- | --- |
| Planner backend | `drone_traj.planner_service` | Research and mission planning API over the Rust core; holds the site-model configuration |
| BFF | `drone_traj.bff` | Serves the built frontend and runtime map settings; validates requests at the edge and forwards API calls to the planner |

The Rust core is compiled into the Python extension module `drone_traj_core` with [PyO3](https://pyo3.rs) and built by [maturin](https://www.maturin.rs). It is a separate package, `drone-traj-core` in `crates/py`, in a uv workspace with the pure-Python `drone-traj` services package. Only building the core needs Cargo. uv rebuilds it when Rust sources change, and editing the Python services never triggers a Rust build. PyO3 plays the role for Rust that pybind11 plays for C++: native functions, classes and exceptions defined in Rust, with no hand-written C ABI. The extension targets the stable ABI for Python 3.11 and later (`abi3-py311`), so one wheel serves every supported interpreter. Request bodies cross the boundary as JSON bytes and Rust's serialized output is returned unchanged, so Python never builds objects for the reference arrays. Rust releases the GIL while it parses, plans and serializes, and the planner runs up to four computations in parallel on worker threads. It answers 503 when all four are busy.

```python
import drone_traj

output = drone_traj.run_scenario({"goal": [4, 3, 3]})
planner = drone_traj.MissionPlanner.free_space()
plan = planner.plan_json(b'{"takeoff": {...}, "landing": {...}}')
```

Errors raise `MalformedRequest`, `InvalidRequest`, `PlanningUnavailable` or `PlanningFailed`, which are subclasses of `PlanningError`. The services map them to 400, 422, 503 and 500.

## Models and boundaries

| Stage | Implementation |
| --- | --- |
| Foundation | Validated SI types and analytic constant-acceleration (trapezoidal/triangular) trajectories |
| Smooth timing | Quintic rest-to-rest legs, continuous through acceleration, with speed and acceleration bounds |
| Buildings | Height-map or box geometry, deterministic grid A*, continuous reference-segment clearance checks |
| Wind | Altitude-dependent mean wind and linear drag, with conservative mean-wind airspeed and command bounds per leg |
| Geographic missions | WGS84 → ECEF → local ENU projection, ascent/cruise/descent routes against an independent site model |

The planner guarantees clearance for the reference centerline against the stated static geometry. It does not model how a vehicle would track that reference: tracking error, gusts and vehicle dynamics are outside the current scope. The mean-wind bounds are reference-level checks, not flight-feasibility guarantees.

## Workspace

| Package | Responsibility |
| --- | --- |
| `common` | Validated quantities, reference interface and wind model |
| `planner` | Baseline and quintic references, geometry, route search and mean-wind certificates |
| `drone-app` | Validated scenarios, JSON export and geographic missions |
| `crates/py` | The `drone-traj-core` Python package: PyO3 bindings built into the `drone_traj_core` extension |
| `python/drone_traj` | The `drone-traj` Python package: FastAPI planner service, BFF, the `drone-traj` command, settings and map configuration |
| `frontend` | Simple operator steps, photorealistic map picking and route display |

[Architecture decisions](CONTEXT.md) · [Methods, equations and primary references](docs/METHODS.md) · [Validation scope](docs/VALIDATION.md)

## Check

```sh
npm --prefix frontend ci          # once
uv run drone-traj check           # Rust, frontend and Python
uv run drone-traj check python    # or any of: rust, frontend, python
```

The Rust group includes both examples and the public API documentation. Each group stops at its first failure.

The committed dependency lockfiles support reproducible setup. Initial dependency installation needs registry access.
