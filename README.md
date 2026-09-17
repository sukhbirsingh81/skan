# drone-traj

A Rust workspace for planning 4D multirotor trajectories and comparing point-mass MPC, a bounded-disturbance tube controller, and an illustrative S500-class rigid-body model. A simple Cesium map lets an operator choose takeoff and landing, plan a route, then simulate it. Research scenarios and JSON export remain available through the CLI.

## Run

Use Rust/Cargo 1.100.0 or later. The numerical libraries and examples do not require Node or a browser.

```sh
cargo run --locked --example basic_trajectory
cargo run --locked --example advanced_trajectory
cargo run --locked -p drone-app -- --scenario wind --controller tube --output wind-tube.json
```

The advanced example routes around a building, constructs a smooth reference, and runs all three trackers on the same inputs. Compare a nominal run with `--scenario wind --controller nominal`. See [scenario inputs, outputs and observed results](docs/SCENARIOS.md).

## Operator interface

The interface uses Google Photorealistic 3D Tiles in Cesium. The operator has three steps:

1. Click the map to choose takeoff and landing.
2. Press **Plan route** to display the trajectory.
3. Press **Simulate** to execute that plan and watch the flight.

There are no model, optimizer, wind or numerical settings in the operator panel. Changing points clears the old route; simulation starts only after its button is pressed.

An administrator configures an eligible Cesium ion token or Google Map Tiles API key, plus independently supplied site geometry. An explicit free-space demonstration is available when building data is not configured and is labeled accordingly. The photorealistic map is not silently treated as a collision model. See the [map setup and operator guide](docs/OPERATOR.md).

With Node 22+ and map/site settings configured in an ignored project-root `.env` (copy `.env.example`) or the process environment:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo run --locked -p drone-app -- --serve 8080
```

Open **http://127.0.0.1:8080**. The map needs internet access, eligible credentials and a WebGL-capable browser. The numerical libraries and CLI remain usable without the map. The local service also retains the research `GET /api/scenarios` and `POST /api/run` endpoints.

## Models and boundaries

| Stage | Implementation |
| --- | --- |
| Foundation | Validated SI types, analytic constant-acceleration trajectories and exact point-mass propagation |
| Smooth planning and tracking | Quintic rest-to-rest legs, finite-horizon constrained MPC with explicit solver status |
| Buildings | Height-map or box geometry, deterministic grid A*, continuous reference-segment clearance checks |
| Wind | Altitude-dependent mean wind, linear drag, bounded gusts, conservative nominal feasibility and sampled tube tightening |
| Vehicle dynamics | Quaternion 6DoF motion, gravity, X-frame mixing, thrust limits and motor lag, cascaded tracking |

The controller optimization constrains speed and acceleration; building avoidance is performed by the reference planner. A collision-free reference does not prove collision-free tracking. The app checks chords between recorded tracking states, which can miss an intersample excursion. Tube bounds apply to the ideal held-disturbance point-mass model around its independently propagated nominal state, and do not establish general stability or a reference-error bound. Vehicle parameters beyond the cited frame geometry are illustrative and have not been identified from flight data. The project models free space without body contact or ground effect.

## Workspace

| Package | Responsibility |
| --- | --- |
| `common` | Validated quantities, reference interface and wind model |
| `planner` | Baseline and quintic references, geometry, route search and mean-wind certificates |
| `simulator` | Point-mass propagation, nominal/tube MPC and rigid-body integration |
| `drone-app` | Validated scenarios, JSON export, local HTTP and playback data |
| `frontend` | Simple operator steps, photorealistic map picking, route display and flight playback |

[Architecture decisions](CONTEXT.md) · [Methods, equations and primary references](docs/METHODS.md) · [Validation scope](docs/VALIDATION.md)

## Check

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
npm --prefix frontend run check
npm --prefix frontend test
npm --prefix frontend run format:check
npm --prefix frontend run build
```

After installing frontend dependencies, `sh scripts/check.sh` runs the full set, including both examples and public API documentation.

The committed dependency lockfiles support reproducible setup. Initial dependency installation needs registry access.
