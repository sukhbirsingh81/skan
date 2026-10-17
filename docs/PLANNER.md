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
| `drone` | A sphere of `radius`, kept a further `clearance` from every surface, with `max_speed`, `max_acceleration`, `max_yaw_rate`, `endurance` and a `camera`: its datasheet values (sensor size, focal length, image size, shortest exposure, closest focus, gimbal `pitch_range` and `max_pitch_rate`, and whether it can `pan`) and what follows from them (fields of view, `aspect`, and `gsd_at_1m`, millimetres per pixel one metre away) |
| `settings` | `standoff`, `overlap`, `max_incidence`, `min_height` and `dwell`, with the meanings they have in the box planner; `max_gsd`, the coarsest detail accepted anywhere on a scanned surface; and `stations`, whether several shots may be taken from one position (see below) |

### Test drone and camera

The test drone is modelled on the **DJI Matrice 4E** and its wide camera.

**Why this drone:**
- DJI makes most of the drones used for building inspection.
- The Matrice 4E is its current enterprise mapping and inspection drone, and DJI offers a facade-mapping workflow for it.
- It replaces the Mavic 3 Enterprise, the most common drone for this work, which has the same wide camera, so the camera model fits both.

No source gives reliable market shares, so "most popular" is a judgement from buyers' guides and DJI's product line.

**Camera** ([DJI specifications](https://enterprise.dji.com/matrice-4-series/specs)):

| Item | Value |
| --- | --- |
| Sensor | 4/3-inch CMOS, 17.3 × 13.0 mm, 20 MP, 5280 × 3956 pixels (3.3 µm) |
| Lens | 24 mm equivalent, 12.0 mm true |
| Fields of view | 71.6° × 56.9° (DJI's 84° is the diagonal) |
| Shutter | Mechanical, 2–1/2000 s |
| Focus | From 1 m |
| Gimbal | Tilt −90° to +35° at up to 100°/s; pan not controllable, so the aircraft yaws to aim |
| Detail | 0.273 mm per pixel per metre: **2.7 mm/px at the 10 m stand-off** |

For an oblique view the pixel stretches by 1/cos(incidence), so on a flat wall seen from the stand-off, detail falls off as 1/cos². The default `max_gsd` of 4 mm/px therefore accepts views up to about 34° off the normal. That is stricter than `max_incidence` (60°), which stays as a hard limit.

**Aircraft:**
- **Size:** the 438.8 mm wheelbase with propellers fits in the 0.5 m sphere.
- **Clearance:** GNSS hover accuracy is ±0.5 m, so 2.5 m clearance leaves 2 m after the worst drift.
- **Flight time:** it hovers for 42 minutes; plans may use 30.
- **Speed:** it can fly at 21 m/s; inspection is planned at 3 m/s and 2 m/s².
- **Yaw rate:** DJI publishes none, so 45°/s is an assumption.

The box planner's camera default is an 84° *horizontal* field of view. For this camera that is the diagonal, so the box planner assumes images about 25% wider than they are. Its default is unchanged for now.

### Stations: several shots from one position

The drone cannot pan its gimbal, so it yaws to aim. A *station* is one position from which it takes several shots, yawing and pitching between them.
- **Allowed only where the stand-off cannot be flown safely**, such as the narrow gap between St. Peter and the buildings north of it. Image quality is traded for safety there: views are more oblique, and there is no parallax for 3D reconstruction.
- **Not used in general.** On open facades, flying along the wall gives even detail and parallax.

With `stations: "where-constrained"`, a candidate position whose stand-off point lies in occupied space can be replaced by a nearer free position with several shots. Each shot is still checked against `max_gsd` and `max_incidence`. Turning costs Δψ / `max_yaw_rate` seconds, and every shot is taken at rest, since the camera turning at 45°/s during a 1/500 s exposure would blur it by about 7 px (0.09° at 0.0136° per pixel).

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
   - Where the stand-off point is blocked and `stations` allows it, add a nearer station with several shots instead.
   - Drop any that are outside the airspace, below `min_height` or in occupied space.
   - Aim each camera at its patch and keep the gimbal pitch within range.
4. **Visibility.** A candidate sees a patch when the patch centre:
   - falls inside the image,
   - is within range,
   - is within the incidence limit,
   - is seen at `max_gsd` or finer,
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
