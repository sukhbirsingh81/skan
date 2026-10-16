# Planning around a reconstructed building

The current inspection planner ([Inspection planning](INSPECTION.md)) flies around boxes. The next planner should work from the reconstructed building and what stands around it. This page describes its input and the test fixture, and gives the algorithm chosen to start with.

## Input

The planner reads one input document, `drone-traj.inspection-input` version 1, with two files beside it. All three use the target's local frame: metres east (x), north (y) and up (z) from the ground point the operator marked. `frame.origin` gives that point's WGS84 latitude, longitude and ellipsoid height, so results can go back on the map. The frame is a local tangent plane and is accurate to centimetres within a few hundred metres.

| Field | Meaning |
| --- | --- |
| `target.file` | The building's outer shell, in the format the model panel exports (`drone-traj.building-surfaces`): parts, and surfaces with id, kind (wall, roof, floor), triangles, outward normal and area |
| `target.scan` | Ids of the surfaces to inspect. The other surfaces are still obstacles and still hide what is behind them. |
| `surroundings.file` | `drone-traj.surroundings`: every building within `radius` metres, rebuilt in the same way as closed shells, plus the ground plane `z = 0`. A part with no mapped height or levels is given `assumed_height` (25 m) and its building is marked `height_assumed`. |
| `takeoff`, `landing` | Points on the ground, in metres |
| `airspace` | `min` and `max` corners of the box the flight must stay in |
| `drone` | A sphere of `radius`, kept a further `clearance` from every surface, with `max_speed`, `max_acceleration`, `max_yaw_rate`, `endurance` and a pinhole `camera` (`horizontal_fov`, `aspect`, gimbal `pitch_range`, `max_pitch_rate`) |
| `settings` | `standoff`, `overlap`, `max_incidence`, `min_height` and `dwell`, with the meanings they have in the box planner |

The test drone is a 0.5 m sphere with 2.5 m clearance, 3 m/s, 2 m/s², 45°/s yaw, 25 minutes of flight and the box planner's 84° 4:3 camera on a −90° to +30° gimbal.

The surroundings of one old-town block are about 0.6 MB of JSON, more than the services' 64 KiB request limit. The planner core should therefore read the files directly. If the surroundings ever go over HTTP, they need a larger limit or a compact binary form, such as the GLB.

## Test fixture: St. Peter, Munich

`fixtures/st-peter/` holds:

- **`source.json`:** the OpenStreetMap answer it was built from (ODbL, © OpenStreetMap contributors).
- **`building.json` and `building.glb`:** the church as one shell of 119 surfaces from its 16 parts, with the spire at 91 m.
- **`surroundings.json` and `surroundings.glb`:** 85 buildings within 150 m. 14 of them have no mapped height and stand at the assumed 25 m.
- **`input.json`:** scans every wall and roof. Takeoff and landing are on Rindermarkt, 6 m from the nearest building, and the airspace is the 300 m square up to 111 m.

The ground is 562.2 m above the ellipsoid. That is the photorealistic map's street surface on Petersplatz, and every building stands on it. The old town is not perfectly flat, so expect a metre or two of error at the edges of the area.

To rebuild it, or build another fixture:

```sh
uv run python -m drone_traj.surroundings --latitude 48.13650 --longitude 11.57580 \
  --radius 150 --out fixtures/st-peter/source.json      # add --elements <saved answer> to work offline
node frontend/fixture.mjs fixtures/st-peter --ground 562.2 --name "St. Peter, Munich"
```

The second step only reads `source.json`. Rebuilding gives the same files until the reconstruction changes, and the frontend tests check that it still does.

## Algorithm

### What the literature does

Inspection of a known structure is usually split into four parts, solved one after another:

1. Choose viewpoints that together see every surface.
2. Order them (a travelling-salesman problem, TSP).
3. Join them with collision-free paths.
4. Time the flight.

- **Structural Inspection Planner (Bircher et al., ETH; [ICRA 2015](https://www.research-collection.ethz.ch/bitstream/20.500.11850/101881/1/eth-47824-01.pdf), [Autonomous Robots 2016](https://link.springer.com/doi/10.1007/s10514-015-9517-1), [code](https://github.com/ethz-asl/StructuralInspectionPlanner)):**
  - Samples one viewpoint per mesh triangle, orders them with the LKH TSP solver and connects them with RRT*.
  - Then resamples each viewpoint to shorten the tour while it keeps seeing its triangle.
  - It takes a triangle mesh as input, as ours is, and is the standard reference.
- **Set cover, then TSP ([Drones 2025](https://www.mdpi.com/2504-446X/9/8/541/htm), [multi-UAV 3D inspection](https://arxiv.org/pdf/2204.10070)):**
  - Samples many candidate viewpoints and computes what each one sees.
  - Picks a small covering set (set cover), then orders it as a TSP.
- **[FC-Planner](https://arxiv.org/abs/2309.13882) (HKUST, ICRA 2024):**
  - Splits a large, complex scene along its skeleton into simple subspaces and plans them in parallel.
  - It reports being over ten times faster than earlier methods. It is built for large scenes and is a substantial ROS/C++ system.
- **Optimisation-based refinement ([star-convex visibility planning](https://arxiv.org/pdf/2204.04393) and B-spline or minimum-snap planners):**
  - These smooth a path into a continuous fly-through inside a safe corridor.
  - They refine a route; they do not choose what to see.

### Choice: candidate viewpoints, set cover, TSP on obstacle-aware costs, A* connections

The starter is the set-cover pipeline. It is laid out so that Bircher's resampling can be added as a second step.

1. **World.**
   - Rasterise the target, the surroundings and the ground into a voxel grid of about 1 m.
   - Grow the occupied cells by the drone's radius plus clearance; the free cells are where the drone's centre may go.
   - Keep the triangles in a bounding-volume hierarchy for exact sight-line and segment checks.
2. **Patches.** Divide each scanned surface into patches of about 1 m², each with a centre and a normal. This replaces the per-face grid of the box planner and works for any polygon, roof slope or spire.
3. **Candidates.**
   - For each patch or small group of patches, place a camera `standoff` along the normal.
   - Add a few cameras tilted within `max_incidence`.
   - Drop any that are outside the airspace, below `min_height` or in occupied space.
   - Aim each camera at its patch and keep the gimbal pitch within range.
4. **Visibility.** A candidate sees a patch when the patch centre:
   - falls inside the image,
   - is within range,
   - is within the incidence limit,
   - and has a clear sight line through the triangle hierarchy.
5. **Selection.** Greedy set cover: repeatedly take the candidate that sees the most patches not yet seen, until every reachable patch is seen. Count patches seen by two images when overlap matters. Greedy is within a logarithmic factor of the optimum, and it is simple and deterministic.
6. **Order.**
   - An open tour from takeoff to landing.
   - Costs are A* path lengths in the free grid; straight-line distance is used first, and A* only for the edges the tour considers.
   - Build the tour with nearest neighbour, then improve it with 2-opt and Or-opt. An LKH solver can replace this later behind the same interface.
7. **Connections.**
   - Run A* in the free grid between consecutive viewpoints, then shortcut the path wherever the straight segment is free.
   - The box planner's straight-segment collision checks carry over.
8. **Timing.** Use the existing stop-and-shoot quintic timing, with rate limits on heading and gimbal and a hold at each viewpoint. Each leg follows its straight, checked segment, so clearance holds by construction.
9. **Report.** Coverage for each scanned surface, skipped patches and why, path length and flight time, against `endurance`.

**Why this one first:**
- **Fits the existing Rust core.** It reuses A*, segment checks, quintic timing and the coverage report.
- **Testable.** Every step is deterministic, so it can be checked on the fixture.
- **Works with the surroundings.** Neighbours block both flight and sight lines.
- **Manageable at our scale.**
  - St. Peter's scanned walls and roofs are about 10,000 m², so about 10,000 patches.
  - At a 10 m stand-off with 70% overlap, that is a few thousand candidates and several hundred chosen viewpoints. Greedy cover and 2-opt handle that in seconds.
  - The box planner's limit of 400 viewpoints will need raising.

Sampling planners such as RRT* or RRT-of-trees are slower to converge and harder to test deterministically. FC-Planner and the optimisation methods solve problems we do not have yet: very large scenes and continuous fly-through.

**Later steps, in order:**
- Resample viewpoints to shorten the tour (Bircher).
- Replace 2-opt with LKH.
- Use a distance field and minimum-snap or B-spline smoothing for fly-through flights without stops.
