# Architecture and numerical conventions

The frame is fixed and Cartesian, with positive z upward. Time is elapsed seconds from zero. Waypoints give positions in metres. Speed and acceleration limits bound Euclidean vector magnitudes in m/s and m/s².

A trajectory stores contiguous constant-acceleration segments with absolute end times. Each segment inherits the previous endpoint. Evaluation is right-continuous in acceleration at internal switches and returns zero acceleration at the final instant. Position and velocity are continuous in the analytic model. A stationary move has no segments and accepts only time zero.

The common crate owns the checked constant-acceleration state transition, which trajectory evaluation uses. Scalar and vector inputs use binary64, and operations that exceed its finite range return errors. Serialization is output-only so construction always passes through validation.

## Reference motion

Let D be the straight-line distance, A the acceleration cap and V the speed cap. In the triangular case the point mass accelerates along the line for √(D/A) seconds, then brakes for the same duration. Otherwise it reaches V in V/A seconds, cruises until elapsed time D/V, and brakes to rest. At D = V²/A the cruise interval has zero length. The planner returns a stationary reference when D = 0. This is the standard trapezoidal time scaling with its triangular limiting case. [Lynch and Park, *Modern Robotics*, §§9.1–9.2](https://modernrobotics.northwestern.edu/nu-gm-book-resource/9-1-and-9-2-point-to-point-trajectories-part-2-of-2/)

For long cruises the planner chooses a representable final time and gives both ramps the same represented duration. This keeps braking consistent with acceleration when subtracting two large timestamps would otherwise shorten the braking interval. It checks the acceleration in each segment and speed at both ends. Velocity is affine on those intervals, so the maximum speed occurs at a boundary.

The planner checks terminal velocity on each axis against 64 machine epsilons times that axis's peak speed. The position tolerance on each axis is 64 epsilons times the requested displacement magnitude plus an allowance for rounding absolute coordinates. That allowance is at most two coordinate spacings, capped at 0.1% of the axis's displacement. If a phase collapses or the endpoint exceeds these tolerances, planning returns a typed error. A local origin close to the motion helps keep metre-scale increments resolvable.

For initial velocity v, acceleration a and duration Δt, the increments along each axis are Δv = a·Δt and Δp = (v + a·Δt/2)·Δt. These constant-acceleration equations introduce no time discretization error within a segment in real arithmetic. Binary64 rounding accumulates when a segment is subdivided. Tests compare evaluation to independent scalar solutions. [OpenStax, *University Physics Volume 1*, §3.4](https://openstax.org/books/university-physics-volume-1/pages/3-4-motion-with-constant-acceleration)

Sampled output covers the union of a regular grid (integer multiples of the requested interval) and the exact segment boundaries, and includes the initial and final instants once.

Acceleration changes instantaneously at switches, so this model imposes no finite jerk bound. Acceleration is the commanded net Cartesian acceleration. Gravity compensation, actuator dynamics and attitude are outside the model. Collision clearance and flight feasibility require additional models.


## 4D planning scope

The workspace currently concentrates on 4D planning: a collision-checked spatial route plus its time parameterization. Point-mass MPC, the tube controller and the rigid-body vehicle model were removed from the main line and are preserved on the `archive/simulator-mpc` branch for later work.

`common::Reference` exposes duration and time-indexed position, velocity and acceleration for both the original analytic schedule and the smooth route, so a future tracker can consume either. The common wind model separates mean velocity, air-relative linear drag and a bounded acceleration gust; planning uses only the mean wind and drag. Input requests use plain deserialized arrays and pass through validated constructors; shared state types remain serialization-only.

The planner owns static geometry, continuous edge checks, rest-to-rest quintic timing and wind-aware route costs. Grid graph resolution is explicit.

The app allocates 70% of the selected vehicle speed cap and 40% of its acceleration cap to reference timing. Those allocations keep headroom for future tracking and are reported in the output alongside actual reference peaks; they are scenario choices rather than robustness guarantees. The app limits airspace size, grid/search work, input length, duration and output sampling. Errors remain explicit.

The operator interface uses Svelte, TypeScript and a small esbuild pipeline. Two Python FastAPI services serve the application. The planner backend wraps the Rust core, which PyO3 compiles into the `drone_traj_core` extension of the separate `drone-traj-core` workspace package. The BFF serves static files and map settings and forwards API calls to the planner. Request and response bodies pass between Python and Rust as JSON bytes. Rust releases the GIL while computing, so Python handles only transport. Both services bind to loopback, accept only loopback Host headers, bound bodies to 64 KiB and report errors as `{"error": ...}`. Google Photorealistic 3D Tiles provide the visual map through Cesium; credentials are supplied at runtime, outside the build and Git. The operator shapes the structure from blocks (made from a building model rebuilt from OpenStreetMap parts, heights and roofs, or drawn with simple 2.5D tools), chooses the surfaces and inspection settings, places takeoff and landing, then plans and plays back the inspection. Research parameter selection remains in the CLI/API. 

The input of the next planner, which works from the reconstructed building and its surroundings, its St. Peter test fixture and the chosen algorithm are in [Planning around a reconstructed building](docs/PLANNER.md). The methods and guarantee assumptions are collected in [Methods](docs/METHODS.md).


## Geographic operator missions

User-selected WGS84 points are transformed through ECEF into a local ENU frame. The response supplies the exact frame origin used by route display. The planner adds ascent and descent around a cruise leg and returns the sampled time-parameterized reference. Planning is stateless: the same selections and geometry yield the same route.

Planning uses an independent site model, or an explicit administrator opt-in to a labeled free-space demonstration. It does not build an obstacle model from Google tiles. Surface selections include their picked geodetic height and are validated against supported ranges and the independent planning bounds; the center starts 0.5 m above that annotation. This is not independent terrain verification. See [operator setup](docs/OPERATOR.md) for data requirements and workflow.

The browser state machine versions each request. Endpoint edits and reset invalidate previous plans, and late responses to superseded requests are ignored. Google content must produce a real rendered depth-picked surface before endpoints can be selected. Sky, marker and route picks are ignored. Provider failures are sanitized so credential-bearing URLs are not displayed.


## Inspection missions

Inspection planning (`planner::inspection`, `drone_app::inspection`) treats the target as one box or as several boxes (blocks) that share one frame. Face areas inside another block are left out, and the blocks' sweeps are stitched into one flight. It plans in a frame aligned with the structure, so the existing axis-aligned collision checks and grid search apply unchanged; results are rotated back into ENU. The flight is stop-and-shoot: position, heading and gimbal pitch share a quintic per leg with rate limits, and each viewpoint adds a capture hold. Coverage is evaluated per face with field-of-view, range, incidence and occlusion tests. The browser plays the sampled reference with cubic Hermite interpolation and drives a second Cesium viewer from the camera pose. Decisions and conventions are in [Inspection planning](docs/INSPECTION.md).
