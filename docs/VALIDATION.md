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

The frontend suite has 57 checks:

- **Inspection state machine (13):** an area drawn around buildings, closed on its first corner or with Finish area, starting the lookup; the ground first, then boxes traced from three taps with their height from the taps, including rejected traces; a second box lined up with the structure; outlines closed on their first corner and turned into blocks; re-marking the ground; block edits with clamping, stacking, duplicating, nudging in a turned structure, deleting and the 120 m ceiling; cuts through every block, including misses and cuts that would remove everything; looked-up outlines becoming blocks with their heights and credit, and the lookup state; the planner request with each block's faces; the photo estimate counting only the outside of the structure; stale and malformed replies; plan validation with blocks and hidden cells; the step order and the selection each step starts; a building model making blocks from its parts with their undersides, selections and display changes that leave the plan alone, and a rebuild after an edit that keeps hand-made blocks.
- **Shape geometry (10):** the outside of each face, checked against the same tower-on-podium cases as the planner; outlines covered by rectangles, including an L and a courtyard; the main direction of an outline; structure coordinates and lined-up rectangles; a new frame for a new outline; cutting a block; simplifying looked-up outlines; splitting a block where its measured roof height changes and folding short changes back; height evening and medians.
- **Playback and geometry (6):** Hermite interpolation against the exact quintic, within 0.2 mm at 0.25 s spacing; heading wrap; capture timing; camera axes, the Cesium heading conversion and the frustum; box corners and coverage cells; tangent-plane offsets, traced footprints and station counts.
- **Building reconstruction (13):** LoD2 buildings kept as their modelled faces, joined into one shell with shared walls cut and coplanar walls merged, made into blocks and stretched by offsets; area models stood on the ground of the building nearest the marked point; flat, gabled (along and across), hipped, skillion, pyramidal and dome roofs, with wall and roof areas, heights and outward normals checked against hand calculations; heights from tags, levels, roof levels and pitch, or defaults, and unknown roof shapes; parts replacing the outline, an answer without a parts list treated as incomplete, parts inside another part hidden, the parts joined into one shell, with walls inside another part removed, a wall left only above a neighbour's gable, a roof cut around the part standing on it, coinciding walls kept once, coplanar walls of two parts merged without a seam, and the shell's wall and roof areas checked against hand calculations; courtyards with inward-facing walls; ground and part offsets; triangulation of concave outlines, holes and curves, and the merging of curved walls; blocks from parts and the outline fallback; the JSON export and a well-formed GLB holding one mesh.
- **Cesium adapter (12), against a fake SDK:** a tap on a marker picking its point; surface picking gates, credentials and credits, loading failures and cleanup; the lighter rendering settings; labelled markers; the structure drawn as the outside of its blocks, clicks on faces, including through the mesh, outlines of chosen surfaces, dragging, the draft outline, height sampling and camera framing; the route, viewpoints, coverage primitive, drone and frustum in plan ENU coordinates; the building model drawn per surface in the model frame, redrawn only on change, drawn over the map in x-ray, clicked through the mesh and hidden by a plan; place search through the Google geocoder; the camera view's pose, lens, tile budget and sanitized errors.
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

The 75 Python tests check five things:

- **The compiled bindings:** they match the Rust contract.
- **Both FastAPI services:** each is exercised directly, and the BFF is also tested forwarding to an in-process planner. The tests cover mission and inspection planning, structures of blocks, loopback Host enforcement, body limits, bundled font and image assets, the bundled Cesium build and its path checks, source maps, 415 and 405 responses, an unavailable planner and an unreachable planner.
- **Local settings and map configuration.**
- **Building outlines:** against fake Overpass and OpenStreetMap API servers: the building under the point, the nearest one otherwise, stitched multipolygons with their holes, height tags in metres and feet, roof tags and compass directions, building parts inside the outline with their heights and roofs (and not those outside it or tagged `no`), the parts query, the OSM API answer reused when it covers the building, a failed parts request that keeps the outline and is not cached, the cache, busy and failing servers, and turning the lookup off.

- **Building sources:** against fake LoD2, Microsoft and OpenStreetMap servers: the UTM conversion and tile names, area checks, LoD2 buildings in the area with their faces and heights from the lowest ground, the tile kept after one download, LoD2 outside Bavaria, empty areas and failed downloads, Microsoft footprints with their estimated heights, OpenStreetMap buildings of the area with their parts, and the list of sources.

**Building sources live check (2026-11-24).** An area was drawn around St. Peter in headless Chrome 158 over the Google Photorealistic 3D Tiles and looked up in each source. LoD2 gave 4 buildings (415 surfaces), OpenStreetMap 7 buildings with 22 parts and Microsoft 1 footprint. To compare them, the photorealistic mesh was sampled top-down in the test harness only (the app never reads it), and each model's roof height was compared at the 2,673 samples more than 1.5 m inside the church's walls, with the ground marked on the street 3 m south of the church: LoD2 was within 3 m on 83% (median error 1.35 m, median offset +0.38 m), OpenStreetMap on 56% (median 2.55 m) and Microsoft on 26% (median 13 m). An error map showed LoD2 within about a metre almost everywhere, with a sub-metre sideways offset, misses along ridges and eaves, and the generalised spire (82 m against 91 m). With the map hiding what lies inside the real building, almost none of the LoD2 model showed.

**Building model live check (2026-11-24).** With `DRONE_BUILDING_LOOKUP=osm-api`, St. Peter in Munich (`way/228534603`) was looked up in headless Chrome 158 with software WebGL over the Google Photorealistic 3D Tiles. OpenStreetMap maps it as 16 parts; all 16 were drawn (161 surfaces part by part; joined into one shell on 2026-11-24, 119 surfaces, with the wall area falling from 18,951 m² to 7,396 m² as the walls inside the church were cut away, in 80 ms) and made into 20 blocks with their mapped heights: the 91 m spire with its 25 m pyramidal roof, the 60 m tower, the 28 m nave and the aisles with skillion roofs. Drawn through the map, the model's spire lines up with the photorealistic one; with the map hiding what lies inside the real building, the nave's walls still show, so its OSM outline sits slightly outside the real walls, and the nave, mapped without a roof shape, is drawn flat where the real roof is gabled. Clicking the spire's roof on the map selected that part and showed the surface's area, normal and centre. The GLB (161 nodes, valid indices, 91 m top) and the JSON (frame origin, 16 parts, 161 surfaces, the selected one marked) downloaded.

**Live check (2026-11-23).** Both services were started over loopback, and the built UI was driven in headless Chrome 157 with software WebGL, using the configured Cesium ion token over Munich's Google Photorealistic 3D Tiles. The flow ran end to end: marking a 25 m structure, placing takeoff and landing, and planning. The result was 18 viewpoints, a 7:16 flight, 437 m and 100% coverage. The scene showed the box with coverage colours, the route, the viewpoints and the drone. Playback and seeking worked, and the camera pane rendered the photorealistic facade from the drone pose. Under software rendering the camera view needs several seconds to refine its tiles. This was not a visual review in a GPU browser, and the free-space demonstration checks only the marked box, so viewpoints may sit inside neighbouring buildings unless a site model is configured.

**Live check of the revamped UI (2026-11-23).** The same setup drove the new interface: the mock sign-in, place search ("Frauenkirche, Munich" resolved to Frauenplatz 1), the ground and top taps with automatic step changes and camera framing, corner tracing (including a rejected trace that was too small), the surface, camera and flight steps, and planning, which gave 10 photos, a 3:03 flight, 186 m and 100% coverage on the searched structure. Playback, the picture-in-picture camera and minimising the control centre worked.

**Live check of the Shape module (2026-11-23).** The same setup, with `DRONE_BUILDING_LOOKUP=osm-api` because the public Overpass servers were at capacity (one answer in 40 s, the rest refused). After a search for "Frauenkirche, Munich", tapping the ground and then the church returned its OpenStreetMap outline in under a second. The outline became 13 blocks after the roof was measured on the 3D map: the towers' block at 92.7 m (the towers are about 99 m) and the nave at 43.5 m. Stacking, deleting and dragging a block on the map worked. In the surfaces step, **Roofs only** gave 13 surfaces, and clicking a wall on the map through the photorealistic mesh added a fourteenth. Planning gave 32 photos, a 13:13 flight, 808 m and 100% coverage on every surface, and playback ran with the drone camera. With every surface selected the estimate was about 600 photos and the planner refused the request as too large, as the Camera and Review steps warned.
