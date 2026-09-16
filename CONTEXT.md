# Architecture and numerical conventions

The frame is fixed and Cartesian, with positive z upward. Time is elapsed seconds from zero. Waypoints give positions in metres. Speed and acceleration limits bound Euclidean vector magnitudes in m/s and m/s².

A trajectory stores contiguous constant-acceleration segments with absolute end times. Each segment inherits the previous endpoint. Evaluation is right-continuous in acceleration at internal switches and returns zero acceleration at the final instant. Position and velocity are continuous in the analytic model. A stationary move has no segments and accepts only time zero.

The common crate owns the checked constant-acceleration state transition. Both trajectory evaluation and simulation use that primitive. Simulation advances its own state, and can subdivide the reference intervals. Scalar and vector inputs use binary64, and operations that exceed its finite range return errors. Serialization is output-only so construction always passes through validation.

## Reference motion

Let D be the straight-line distance, A the acceleration cap and V the speed cap. In the triangular case the point mass accelerates along the line for √(D/A) seconds, then brakes for the same duration. Otherwise it reaches V in V/A seconds, cruises until elapsed time D/V, and brakes to rest. At D = V²/A the cruise interval has zero length. The planner returns a stationary reference when D = 0. This is the standard trapezoidal time scaling with its triangular limiting case. [Lynch and Park, *Modern Robotics*, §§9.1–9.2](https://modernrobotics.northwestern.edu/nu-gm-book-resource/9-1-and-9-2-point-to-point-trajectories-part-2-of-2/)

For long cruises the planner chooses a representable final time and gives both ramps the same represented duration. This keeps braking consistent with acceleration when subtracting two large timestamps would otherwise shorten the braking interval. It checks the acceleration in each segment and speed at both ends. Velocity is affine on those intervals, so the maximum speed occurs at a boundary.

The planner checks terminal velocity on each axis against 64 machine epsilons times that axis's peak speed. The position tolerance on each axis is 64 epsilons times the requested displacement magnitude plus an allowance for rounding absolute coordinates. That allowance is at most two coordinate spacings, capped at 0.1% of the axis's displacement. If a phase collapses or the endpoint exceeds these tolerances, planning returns a typed error. A local origin close to the motion helps keep metre-scale increments resolvable.

For initial velocity v, acceleration a and duration Δt, the increments along each axis are Δv = a·Δt and Δp = (v + a·Δt/2)·Δt. These constant-acceleration equations introduce no time discretization error within a segment in real arithmetic. Binary64 rounding accumulates when a segment is subdivided. Tests compare evaluation and execution to independent scalar solutions. [OpenStax, *University Physics Volume 1*, §3.4](https://openstax.org/books/university-physics-volume-1/pages/3-4-motion-with-constant-acceleration)

Simulation samples the union of the global grid (integer multiples of the requested step) and the exact segment boundaries. It emits the initial and final states once. The collected output is limited to one million states per call. For a standalone duration-based step, the physics uses the specified duration even when adding it to the state's elapsed time involves rounding. A positive step must advance the clock.

Acceleration changes instantaneously at switches, so this model imposes no finite jerk bound. Acceleration is the commanded net Cartesian acceleration. Gravity compensation, actuator dynamics and attitude are outside the model. The example uses exact model information and starts on the reference. There is no feedback loop to correct an initial offset or disturbance. Collision clearance and flight feasibility require additional models.

A subsequent research step would be to compare a smoother reference and a point-mass feedback controller against the open-loop baseline using the same initial conditions and limits.


## Remaining stages

`common::Reference` permits both the original analytic schedule and the advanced smooth route to be consumed by controllers. The common wind model separates mean velocity, air-relative linear drag and a bounded acceleration gust. Input requests use plain deserialized arrays and pass through validated constructors; shared state types remain serialization-only.

The planner owns static geometry, continuous edge checks, rest-to-rest quintic timing and wind-aware route costs. Grid graph resolution is explicit. The controller owns finite-horizon optimization, constraint feasibility recovery, solver diagnostics and the sampled nominal/error split. The rigid-body module models a separate plant with explicit gravity, actuator lag and attitude dynamics. Vehicle tracking is cascaded feedback rather than a claim that point-mass tube guarantees carry over to a multirotor.

The app allocates 70% of the selected speed cap and 40% of its acceleration cap to reference timing. Those allocations leave working room for tracking and are reported in the output alongside actual reference peaks; they are scenario choices rather than general robustness guarantees. The app limits airspace size, grid/search work, input length, duration, control horizon and output sampling. Errors remain explicit.

The operator interface uses Svelte, TypeScript and a small esbuild pipeline. Static files and the JSON API are served by the Rust app. Google Photorealistic 3D Tiles provide the visual map through Cesium; credentials are supplied at runtime, outside the build and Git. The operator sees only endpoint selection, route planning and simulation. Research parameter selection remains in the CLI/API.

The methods and guarantee assumptions are collected in [Methods](docs/METHODS.md).


## Geographic operator missions

The mission API separates route creation from simulation. User-selected WGS84 points are transformed through ECEF into a local ENU frame. The response supplies the exact frame origin used by both route display and aircraft playback. The planner adds ascent and descent around a cruise leg. A bounded recent-plan cache preserves the independent geometry, exact reference and limits; simulation accepts only the plan ID, rather than trusting a replacement client trajectory.

Planning uses an independent site model, or an explicit administrator opt-in to a labeled free-space simulation. It does not build an obstacle model from Google tiles. Surface selections include their picked geodetic height and are validated against supported ranges and the independent planning bounds; the center starts 0.5 m above that annotation. This is not independent terrain verification. See [operator setup](docs/OPERATOR.md) for data requirements and workflow.

The browser state machine versions each request. Endpoint edits and reset invalidate previous plans and results. Plan responses never start playback; only the result of an explicit simulation request for the current plan ID can do that. Unknown/expired IDs return the operator to replanning. Google content must produce a real rendered depth-picked surface before endpoints can be selected. Sky, marker and route picks are ignored. Provider failures are sanitized so credential-bearing URLs are not displayed.
