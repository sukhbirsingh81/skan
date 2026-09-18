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

The frontend suite contains 16 checks: eight mission-state checks and eight map-adapter checks. Mission tests cover endpoint progression, planning, edits/reset and stale replies, retry after errors, and malformed responses. Adapter tests exercise a fake Cesium SDK: genuine surface picking gates, ENU origin use, credential/provider options and credit flags, unavailable depth/WebGL, cancellation, late results, tile failures and the loading deadline. These are not live SDK rendering tests.

The Rust mission tests cover WGS84/ENU frame projection, invalid or too-distant selections, independent site geometry, deterministic repeat planning, and deterministic repeat planning.

The 30 Python tests check three things:

- **The compiled bindings:** they match the Rust contract, including the urban preset timing, typed exceptions and byte-identical repeat plans.
- **Both FastAPI services:** each is exercised directly, and the BFF is also tested forwarding to an in-process planner. The tests cover loopback Host enforcement, the 64 KiB body limit, 415 and 405 responses, the absence of the removed simulate endpoint, the unavailable planner and an unreachable planner.
- **Local settings and map configuration:** these are checked without embedding a demo key.
