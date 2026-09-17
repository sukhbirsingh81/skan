# Reproducing the scenarios

Run these commands from the workspace root. The Rust examples build without the frontend.

```sh
cargo run --locked -p planner --example basic_trajectory
cargo run --locked -p planner --example advanced_trajectory
```

The basic example plans a straight trapezoidal move from `(1, -2, 0.5)` to `(-2, 2, 12.5)` m with 3.0 m/s and 2.0 m/s² caps. It prints the reference every 0.7 s plus the segment switches. The 13 m move takes 5.833 s and reaches both caps exactly.

The advanced example plans from `(1, 3, 1.2)` to `(7, 3, 1.2)` m through an `8 × 6 × 5` m airspace with one solid box. Its grid width is 1 m and its building clearance is 0.35 m. It limits planned ground speed to 2.0 m/s, net acceleration to 1.25 m/s², and peak modeled airspeed to 2.5 m/s. Base wind is `(0.8, 0.2, 0)` m/s, with a 0.02 s⁻¹ x shear and 0.08 s⁻¹ drag. The mean-wind command bound must fit the 2.5 m/s² vehicle cap.

The example produced a 7.895 m reference in 11.762 s across four legs, after 140 A* expansions. Peak ground speed was 1.617 m/s and peak net reference acceleration was 1.250 m/s². The mean-wind airspeed and command bounds were 1.140 m/s and 1.341 m/s². It also prints each waypoint with its arrival time.

## App presets and JSON

| Preset | Setup |
| --- | --- |
| `clear` | Open airspace and calm wind |
| `urban` | Two solid buildings and mild wind |
| `wind` | Same buildings, stronger wind and altitude shear |

Without `--output`, JSON goes to standard output.

```sh
cargo run --locked --quiet -p drone-app -- --scenario urban --output urban.json
cargo run --locked --quiet -p drone-app -- --scenario wind --output wind.json
```

Each preset caps the vehicle at 3 m/s and 2 m/s², of which the reference uses 2.1 m/s and 0.8 m/s².

| Preset | Waypoints | Length (m) | Duration (s) | Expanded nodes | Mean airspeed bound (m/s) | Mean command bound (m/s²) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `clear` | 2 | 36.111 | 32.242 | 0 | 2.100 | 0.201 |
| `urban` | 13 | 45.718 | 62.815 | 1172 | 1.985 | 0.827 |
| `wind` | 13 | 45.718 | 62.815 | 1172 | 3.144 | 1.001 |

The open preset takes the direct leg without a search. In the `wind` preset the stronger headwind raises both mean-wind bounds, but they still fit the full 2 m/s² command cap, so the route and its timing match `urban`.

The JSON (schema version 2) gives the effective `request`, `route` metadata including the allocated limits, geometric `waypoints`, and the time-stamped `reference` samples with position, velocity and acceleration. The samples fall on a regular `sample_interval` grid (default 0.1 s) plus every leg join. Model assumptions and the scope of the continuous clearance checks are in [Methods](METHODS.md).

## Operator map

These presets are research CLI/API scenarios and are not exposed as operator choices. The operator screen uses a Google photorealistic map: select takeoff and landing, then request a plan. See [operator setup](OPERATOR.md) for runtime map credentials and independent planning geometry.
