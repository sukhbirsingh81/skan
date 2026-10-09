# Validation

Run the checks from the workspace root.

```sh
./just.sh setup    # once
./just.sh test
```

`./just.sh test` runs, in order:
- **Rust:** formatting, Clippy, the tests, both examples and the documentation.
- **Frontend:** type checks, tests, formatting and the build.
- **Python:** the lockfile check, Ruff and pytest.

Pass `rust`, `frontend` or `python` to run one group.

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

The frontend suite has 41 checks:

- **Inspection state machine (12):** the ground first, then boxes traced from three taps with their height from the taps, including rejected traces; a second box lined up with the structure; outlines closed on their first corner and turned into blocks; re-marking the ground; block edits with clamping, stacking, duplicating, nudging in a turned structure, deleting and the 120 m ceiling; cuts through every block, including misses and cuts that would remove everything; looked-up outlines becoming blocks with their heights and credit, and the lookup state; the planner request with each block's faces; the photo estimate counting only the outside of the structure; stale and malformed replies; plan validation with blocks and hidden cells; the step order and the selection each step starts.
- **Shape geometry (10):** the outside of each face, checked against the same tower-on-podium cases as the planner; outlines covered by rectangles, including an L and a courtyard; the main direction of an outline; structure coordinates and lined-up rectangles; a new frame for a new outline; cutting a block; simplifying looked-up outlines; splitting a block where its measured roof height changes and folding short changes back; height evening and medians.
- **Playback and geometry (6):** Hermite interpolation against the exact quintic, within 0.2 mm at 0.25 s spacing; heading wrap; capture timing; camera axes, the Cesium heading conversion and the frustum; box corners and coverage cells; tangent-plane offsets, traced footprints and station counts.
- **Cesium adapter (11), against a fake SDK:** surface picking gates, credentials and credits, loading failures and cleanup; the lighter rendering settings; labelled markers; the structure drawn as the outside of its blocks, clicks on faces, including through the mesh, outlines of chosen surfaces, dragging, the draft outline, height sampling and camera framing; the route, viewpoints, coverage primitive, drone and frustum in plan ENU coordinates; place search through the Google geocoder; the camera view's pose, lens, tile budget and sanitized errors.
- **Mock session (2):** only the demo account (`demo` / `demo`) signs in, and only its name and username are kept, never the password; initials.

The Rust mission and inspection tests cover:

- WGS84/ENU frame projection
- invalid or too-distant selections
- independent site geometry
- deterministic repeat planning
- rotated targets: viewpoint stand-off and headings in ENU
- structures of blocks: faces inside the structure left out, a single block flying exactly like a box, a tower on a podium covered in one clear flight, blocks swept one after another, and invalid structures
- site buildings that block viewpoints and hide faces
- request defaults and unknown fields

The planner tests sample every inspection flight every 0.05 s. They check clearance, speed, acceleration, heading rate and pitch rate. They also check that each capture is at rest at its viewpoint pose.

The 55 Python tests check four things:

- **The compiled bindings:** they match the Rust contract.
- **Both FastAPI services:** each is exercised directly, and the BFF is also tested forwarding to an in-process planner. The tests cover mission and inspection planning, structures of blocks, loopback Host enforcement, body limits, bundled font and image assets, the bundled Cesium build and its path checks, source maps, 415 and 405 responses, an unavailable planner and an unreachable planner.
- **Local settings and map configuration.**
- **Building outlines:** against fake Overpass and OpenStreetMap API servers: the building under the point, the nearest one otherwise, stitched multipolygons, height tags in metres and feet, the cache, busy and failing servers, and turning the lookup off.

**Live check (2026-11-23).** Both services were started over loopback, and the built UI was driven in headless Chrome 157 with software WebGL, using the configured Cesium ion token over Munich's Google Photorealistic 3D Tiles. The flow ran end to end: marking a 25 m structure, placing takeoff and landing, and planning. The result was 18 viewpoints, a 7:16 flight, 437 m and 100% coverage. The scene showed the box with coverage colours, the route, the viewpoints and the drone. Playback and seeking worked, and the camera pane rendered the photorealistic facade from the drone pose. Under software rendering the camera view needs several seconds to refine its tiles. This was not a visual review in a GPU browser, and the free-space demonstration checks only the marked box, so viewpoints may sit inside neighbouring buildings unless a site model is configured.

**Live check of the revamped UI (2026-11-23).** The same setup drove the new interface: the mock sign-in, place search ("Frauenkirche, Munich" resolved to Frauenplatz 1), the ground and top taps with automatic step changes and camera framing, corner tracing (including a rejected trace that was too small), the surface, camera and flight steps, and planning, which gave 10 photos, a 3:03 flight, 186 m and 100% coverage on the searched structure. Playback, the picture-in-picture camera and minimising the control centre worked.

**Live check of the Shape module (2026-11-23).** The same setup, with `DRONE_BUILDING_LOOKUP=osm-api` because the public Overpass servers were at capacity (one answer in 40 s, the rest refused). After a search for "Frauenkirche, Munich", tapping the ground and then the church returned its OpenStreetMap outline in under a second. The outline became 13 blocks after the roof was measured on the 3D map: the towers' block at 92.7 m (the towers are about 99 m) and the nave at 43.5 m. Stacking, deleting and dragging a block on the map worked. In the surfaces step, **Roofs only** gave 13 surfaces, and clicking a wall on the map through the photorealistic mesh added a fourteenth. Planning gave 32 photos, a 13:13 flight, 808 m and 100% coverage on every surface, and playback ran with the drone camera. With every surface selected the estimate was about 600 photos and the planner refused the request as too large, as the Camera and Review steps warned.
