# Reproducing the scenarios

Run these commands from the workspace root. The Rust example builds without the dashboard and compares both point-mass controllers and the rigid-body tracker on identical inputs.

```sh
cargo run --locked -p planner --example advanced_trajectory
```

The example plans from `(1, 3, 1.2)` to `(7, 3, 1.2)` m through an `8 × 6 × 5` m airspace with one solid box. Its grid width is 1 m and its building clearance is 0.35 m. It limits planned ground speed to 2.0 m/s, net acceleration to 1.25 m/s², and peak modeled airspeed to 2.5 m/s. Base wind is `(0.8, 0.2, 0)` m/s, with a 0.02 s⁻¹ x shear, 0.08 s⁻¹ drag, and a 0.10 m/s² gust bound. All three trackers start at `(1.1, 2.9, 1.25)` m from rest and execute through the exact reference end. The point-mass plant caps are 3.0 m/s and 2.5 m/s². The rigid body uses its modeled rotor caps.

The example produced a 7.895 m reference in 11.762 s across four legs. Peak ground speed was 1.617 m/s and peak net reference acceleration was 1.250 m/s². The mean-wind airspeed and command bounds were 1.140 m/s and 1.341 m/s².

| Tracker | Final position error (m) | Sampled position RMSE (m) |
| --- | ---: | ---: |
| Nominal point-mass MPC | 0.013 | 0.036 |
| Tube point-mass MPC | 0.003 | 0.033 |
| Rigid-body tracker | 0.024 | 0.068 |

Both MPC runs ended without sampled speed violations or iteration-limited updates. No recorded rigid-body interval flagged rotor clipping. The tube endpoint position radius was 0.00099 m around the nominal state. The tube's 0.033 m RMSE compares the plant to the reference, so it measures a different tracking error.

## App presets and JSON

| Preset | Default execution | Setup |
| --- | --- | --- |
| `clear` | Nominal MPC | Open airspace and calm wind |
| `urban` | Tube MPC | Two solid buildings and mild wind |
| `wind` | Tube MPC | Same buildings, stronger wind, altitude shear, and larger gust bound |
| `vehicle` | Rigid-body tracker | Same geometry and wind as `urban`, with motor and attitude dynamics |

Use the same preset and change only `--controller` to compare trackers against the same planned reference. Without `--output`, JSON goes to standard output.

```sh
cargo run --locked --quiet -p drone-app -- --scenario wind --controller nominal --output wind-nominal.json
cargo run --locked --quiet -p drone-app -- --scenario wind --controller tube --output wind-tube.json
cargo run --locked --quiet -p drone-app -- --scenario vehicle --output vehicle.json
```

In the observed wind preset, both controllers tracked a 45.718 m reference lasting 62.815 s, followed by 2 s of settling. Nominal MPC ended 0.0544 m from the reference with 0.0456 m sampled position RMSE. Tube MPC ended 0.00092 m away with 0.0165 m sampled position RMSE. Both returned zero recorded chord intersections and zero iteration-limited updates. These comparisons describe fixed simulated inputs. Model assumptions and the scope of continuous clearance checks are in [Methods](METHODS.md).

The JSON gives the effective `request`, `route` metadata, geometric `waypoints`, timestamped `reference` and `trace`, raw `simulation`, `summary`, `warnings`, and vehicle parameters when applicable. Point-mass `simulation` values include nominal states and per-update solver diagnostics. Rigid-body values include quaternion attitude, thrust targets, realized rotor thrusts, and clipping flags. The playback `command` in vehicle mode is the net specific force implied by rotor targets at the recorded attitude, subtracting gravity. Wind and realized thrust lag enter the plant separately.

## Local dashboard

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo run --locked -p drone-app -- --serve 8080
```

Open `http://127.0.0.1:8080` and load a preset. The same local service provides `GET /api/health`, `GET /api/scenarios`, and `POST /api/run`. The last endpoint accepts scenario JSON using the units in [Methods](METHODS.md). Omitted fields use the urban setup. Loading fails explicitly for invalid fields, an unreachable route at the requested resolution, exhausted work budgets, or an infeasible controller run.
