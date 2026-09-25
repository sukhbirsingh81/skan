# Validation

Run the checks from the workspace root.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo run --locked -p planner --example basic_trajectory
cargo run --locked -p planner --example advanced_trajectory
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend run test
npm --prefix frontend run format:check
npm --prefix frontend run build
uv sync --locked
uv run --locked ruff check python
uv run --locked ruff format --check python
uv run --locked pytest -q
```

The Rust tests exercise the following cases.

| Component | Checks |
| --- | --- |
| Shared types and original trapezoidal reference | Finite values, limits and timestamps. Analytic evaluation and segment switching against independent scalar calculations. Cancellation, overflow and subnormal inputs. |
| Quintic reference and routing | Endpoint and join derivatives, interior derivative checks, peak limits and stationary behavior. Continuous intersection with a diagonal corner and a thin obstacle, clearance inflation, deterministic routes around and above obstacles, and blocked, no-route and budget outcomes. |
| Wind-aware planning | Headwind versus tailwind elapsed time, sampled checks of the mean-wind bounds, impossible mean limits, and a change from crossing above a roof to going around it under altitude shear. |
| App scenarios | Preset planning, time-ordered reference samples with exact endpoints, waypoint clearance against the request geometry, allocated-limit compliance, mean-wind bounds rising with stronger wind, JSON contract, and input validation including removed tracker fields. |

The subnormal planner regression includes a diagonal displacement of one binary64 subnormal unit per moving axis and an acceleration cap of three subnormal units on a longer move. It checks both the returned acceleration components and the reported peak bound. Transport and work-budget checks cover bounded inputs and error handling for these planning interfaces.

## Independent development probes

The following one-off comparisons used separate reference calculations during development. The probe programs are not part of the test suite, and the observations apply to the cases exercised.

- An independently constructed grid graph with exact-rational segment-box checks and a brute-force Dijkstra search agreed with A* route durations on 60 maps. The largest observed duration difference was `3.6e-15` s.
- Dense 1,201-point sweeps of the tested wind routes found no sampled violations of the reported mean airspeed or acceleration-command bounds. The interval argument for the nominal reference appears in [Methods](METHODS.md).
Probes and tests for the MPC, tube and rigid-body models went with that code to the `archive/simulator-mpc` branch.

The example and preset outcomes in [Scenarios](SCENARIOS.md) come from the planned references. Route collision checks cover the continuous reference centerline only; no tracking is modeled.


## Operator frontend

The frontend suite has 21 checks:

- **Inspection state machine (6):** marking the base and the top, including rejected picks; box and setting edits with clamping; plan invalidation; the planner request; stale and malformed replies; plan validation.
- **Playback and geometry (5):** Hermite interpolation against the exact quintic, within 0.2 mm at 0.25 s spacing; heading wrap; capture timing; camera axes, the Cesium heading conversion and the frustum; box corners and coverage cells.
- **Cesium adapter (10), against a fake SDK:** surface picking gates, credentials and credits, loading failures and cleanup; the extruded target box, route, viewpoints, coverage primitive, drone and frustum in plan ENU coordinates; the camera view's pose, lens and sanitized errors.

The Rust mission and inspection tests cover:

- WGS84/ENU frame projection
- invalid or too-distant selections
- independent site geometry
- deterministic repeat planning
- rotated targets: viewpoint stand-off and headings in ENU
- site buildings that block viewpoints and hide faces
- request defaults and unknown fields

The planner tests sample every inspection flight every 0.05 s. They check clearance, speed, acceleration, heading rate and pitch rate. They also check that each capture is at rest at its viewpoint pose.

The 32 Python tests check three things:

- **The compiled bindings:** they match the Rust contract.
- **Both FastAPI services:** each is exercised directly, and the BFF is also tested forwarding to an in-process planner. The tests cover mission and inspection planning, loopback Host enforcement, body limits, 415 and 405 responses, an unavailable planner and an unreachable planner.
- **Local settings and map configuration.**

**Live check (2026-11-23).** Both services were started over loopback, and the built UI was driven in headless Chrome 157 with software WebGL, using the configured Cesium ion token over Munich's Google Photorealistic 3D Tiles. The flow ran end to end: marking a 25 m structure, placing takeoff and landing, and planning. The result was 18 viewpoints, a 7:16 flight, 437 m and 100% coverage. The scene showed the box with coverage colours, the route, the viewpoints and the drone. Playback and seeking worked, and the camera pane rendered the photorealistic facade from the drone pose. Under software rendering the camera view needs several seconds to refine its tiles. This was not a visual review in a GPU browser, and the free-space demonstration checks only the marked box, so viewpoints may sit inside neighbouring buildings unless a site model is configured.
