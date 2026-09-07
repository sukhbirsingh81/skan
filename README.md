# drone-traj

Plan a straight-line move between two positions in a local 3D frame, then simulate the acceleration commands on an ideal point mass. Both endpoints are at rest. The caller specifies maximum speed and net acceleration as vector magnitudes.

## Run the example

From the repository root, use Rust and Cargo 1.100.0 or later. The workspace uses edition 2024 and includes its dependency lockfile.

```sh
cargo run --example basic_trajectory
cargo test --workspace
```

The example moves from (1, −2, 0.5) m to (−2, 2, 12.5) m with limits of 3 m/s and 2 m/s². Its 0.7 s simulation grid crosses both acceleration switches. Each row shows reference and simulated position and velocity at the same elapsed time. The summary gives the reference peaks and the simulated final errors relative to the requested goal and zero velocity.

## Workspace

| Crate | Entry points | Purpose |
| --- | --- | --- |
| common | `Limits::new`, `Trajectory::evaluate` | Validated SI quantities, state transitions, analytic segments and time queries |
| planner | `planner::plan` | Choose the triangular or trapezoidal speed profile for two waypoints |
| simulator | `simulator::propagate`, `simulator::simulate` | Advance an arbitrary point-mass state or execute a full reference schedule |

Run `cargo doc --workspace --open` for the public APIs. The example and cross-crate tests are Cargo targets of the planner package and can run from the workspace root.

## Verification

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run --example basic_trajectory
```

The feasibility checks cover speed and net acceleration in free space. Acceleration jumps at switches. Open-loop execution applies the reference accelerations with the same dynamics used in planning. Flight requires additional vehicle, environment and control models. [Model, numerical conventions and references](CONTEXT.md)
