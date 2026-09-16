# Validation

Run the checks from the workspace root.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo run --locked -p planner --example advanced_trajectory
npm --prefix frontend ci
npm --prefix frontend run check
npm --prefix frontend run test
npm --prefix frontend run format:check
npm --prefix frontend run build
```

The Rust tests exercise the following cases.

| Component | Checks |
| --- | --- |
| Shared types and original point-mass path | Finite values, limits and timestamps. Analytic propagation and segment switching against independent scalar calculations. Cancellation, overflow and subnormal inputs. |
| Quintic reference and routing | Endpoint and join derivatives, interior derivative checks, peak limits and stationary behavior. Continuous intersection with a diagonal corner and a thin obstacle, clearance inflation, deterministic routes around and above obstacles, and blocked, no-route and budget outcomes. |
| Wind-aware planning | Headwind versus tailwind elapsed time, sampled checks of the mean-wind bounds, impossible mean limits, and a change from crossing above a roof to going around it under altitude shear. |
| Point-mass MPC | Analytic one-step optimizer comparison, effect of preview, active speed limits, iteration-limited feasible outputs, nominal speed violations under disturbance, and a wind case checking tube margins and tracking. |
| Rigid body | Balanced hover, ballistic motion, analytic drag and motor lag, mixer signs, clipping and substep refinement, attitude normalization, torque-free invariants, and the expected position bias with constant wind. |
| App and playback | Preset execution and JSON timestamp alignment, input validation, recorded clearance intrusion, paired nominal and tube runs, HTTP parsing, and playback interpolation. |

The subnormal planner regression includes a diagonal displacement of one binary64 subnormal unit per moving axis and an acceleration cap of three subnormal units on a longer move. It checks both the returned acceleration components and the reported peak bound. Transport and work-budget checks cover bounded inputs and error handling for these simulation interfaces.

## Independent development probes

The following one-off comparisons used separate reference calculations during development. The probe programs are not part of the test suite, and the observations apply to the cases exercised.

- An independently constructed grid graph with exact-rational segment-box checks and a brute-force Dijkstra search agreed with A* route durations on 60 maps. The largest observed duration difference was `3.6e-15` s.
- Dense 1,201-point sweeps of the tested wind routes found no sampled violations of the reported mean airspeed or acceleration-command bounds. The interval argument for the nominal reference appears in [Methods](METHODS.md).
- Independent enumeration of active constraints on 60 one-dimensional, three-step MPC problems found 53 converged runs and 7 iteration-limited runs. Across the converged runs, the largest observed first-command and objective differences were `2.4e-8` m/s² and `9.5e-9` in objective units. Iteration-limited results are reported separately because the solver certifies feasibility with its runtime checks while leaving optimality unresolved.

The example and preset outcomes in [Scenarios](SCENARIOS.md) come from simulated samples. Route collision checks cover the continuous reference centerline. Recorded tracking chords provide a separate playback diagnostic. The held-disturbance tube results depend on the model in [Methods](METHODS.md). The rigid-body parameters are illustrative and the validation here consists of analytic comparisons, numerical tests and simulated cases.


## Operator frontend

The frontend suite contains 26 checks: seven playback/data checks, eleven mission-state checks and eight map-adapter checks. Mission tests cover endpoint progression, explicit simulation, edits/reset and stale replies, plan expiry, stop/retry and malformed responses. Adapter tests exercise a fake Cesium SDK: genuine surface picking gates, ENU origin use, credential/provider options and credit flags, unavailable depth/WebGL, cancellation, late results, tile failures and the loading deadline. These are not live SDK rendering tests.

The new Rust mission tests cover WGS84/ENU frame projection, invalid or too-distant selections, independent site geometry, exact cached-plan simulation, bounded cache eviction and expiry, and separate in-memory HTTP plan/simulate operations. Runtime map settings are checked without embedding a demo key or changing global process environment in tests.
