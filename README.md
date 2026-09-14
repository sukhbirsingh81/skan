# drone-traj

A Rust workspace for planning 4D multirotor trajectories and comparing point-mass MPC, a bounded-disturbance tube controller, and an illustrative S500-class rigid-body model. A local Svelte/TypeScript dashboard shows the planned reference and simulated flight, with JSON and CSV exports.

## Run

Use Rust/Cargo 1.100.0 or later. The numerical libraries and examples do not require Node or a browser.

```sh
cargo run --locked --example basic_trajectory
cargo run --locked --example advanced_trajectory
cargo run --locked -p drone-app -- --scenario wind --controller tube --output wind-tube.json
```

The advanced example routes around a building, constructs a smooth reference, and runs all three trackers on the same inputs. Compare a nominal run with `--scenario wind --controller nominal`. See [scenario inputs, outputs and observed results](docs/SCENARIOS.md).

## Local flight workspace

Use Node 22 or later with npm. Install and build the frontend, then start the Rust service from the repository root:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo run --locked -p drone-app -- --serve 8080
```

Open **http://127.0.0.1:8080**. Select an environment and tracking model, edit the waypoints and limits, then choose **Plan & simulate**. The local view works without remote map services after the build. Globe mode loads a pinned CesiumJS distribution from a CDN and places the procedural scene at an illustrative Munich anchor; it uses an ellipsoid without live terrain or building data. No Cesium access token is needed for this configuration. If the CDN or WebGL is unavailable, use Local view.

Playback, error plots, sampled collision counts, solver diagnostics, tube radii and rotor data help distinguish reference feasibility from tracking behavior. Editing an input marks the previous result stale and pauses its exports until another successful run. The HTTP interface offers `GET /api/health`, `GET /api/scenarios`, and `POST /api/run` with JSON. It binds only to loopback and bounds request size and scenario workloads.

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
| `frontend` | Svelte/TypeScript controls, local projection, optional Cesium globe and inspection |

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
