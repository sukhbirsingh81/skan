# Inspection planning

The inspection planner flies a camera around a marked structure. The structure is either one box with a footprint, a rotation and a height, or several boxes (blocks) that share one rotation and may touch, overlap or stand on each other. The planner chooses viewpoints that cover its faces, connects them with collision-checked legs, schedules the camera pose, and reports which parts of each face the captures actually see.

## Decisions

| Decision | Choice for v1 | Why | Later |
| --- | --- | --- | --- |
| Target geometry | A box, or blocks in one shared frame, that the operator models over the photorealistic mesh | Google Photorealistic 3D Tiles are one continuous mesh with no separate buildings. Boxes work anywhere, give the planner exact collision geometry with the existing axis-aligned checks and are easy to reason about. Several blocks describe podiums, wings, setbacks and courtyards. | Blocks with their own rotation; sloped roofs; free-form solids |
| Flight style | Stop and shoot: rest at each viewpoint, hold, move on | Reuses the rest-to-rest quintic timing, gives sharp images and makes each capture's pose exact. | Fly-through viewpoints with continuous velocity |
| Camera | Pinhole camera on a gimbal that pitches from −90° to +30°; heading turns the whole vehicle | Simple, matches common multirotors | Gimbal yaw, lens distortion, ground-sample-distance targets |
| Simulation | The drone follows the planned reference exactly | The planner output is what we want to inspect first | Tracking dynamics from `archive/simulator-mpc` |
| Coverage | Per-face grid; a cell is covered when a capture sees its centre inside the image, within range and incidence, with a clear sight line | Cheap, explainable and directly visualizable | Resolution-weighted coverage, triangle meshes |

Defaults: 84° horizontal field of view, 4:3 images, 10 m stand-off, 70% overlap, 1 s dwell, 45°/s heading rate, 60°/s pitch rate, 60° maximum incidence and a coverage range of twice the stand-off.

## Frames

The planner works in a target-aligned frame. Its origin is the centre of the box base, x runs along the box width, y along its depth and z up. The box is the axis-aligned building `[−w/2, −d/2, 0]–[w/2, d/2, h]`, so the existing collision checks and grid search apply without change.

The geographic layer converts WGS84 selections to a local east-north-up (ENU) frame. It then translates to the box base and rotates by the box rotation. The rotation is the angle from east to the width axis, counter-clockwise, in degrees. Results are rotated back into ENU before they leave the service. Headings in the API are measured the same way, from east and counter-clockwise; Cesium headings are clockwise from north, so `cesium_heading = 90° − heading`.

The faces are named in the box frame: **front** faces −y, **right** +x, **back** +y, **left** −x and **roof** +z. With zero rotation the front faces south.

## Algorithm

1. **Viewpoints.** At stand-off distance `d` an image covers `2·d·tan(hfov/2)` by that width divided by the aspect ratio. Along each face axis, image centres are spaced evenly so that the first and last images reach the face edges and neighbours share at least the requested overlap. Side cameras sit `d` from the wall and face it. Their height is clamped to the allowed band, and the gimbal pitches toward the row centre. Rows that clamp to the same height merge into one viewpoint aimed at their middle. Roof cameras sit `d` above the roof looking straight down.
2. **Order.** The sides are visited counter-clockwise, starting with the side nearest the takeoff. Each side is walked column by column along that direction, alternating up and down (a boustrophedon), so a side ends next to the following one. The roof comes last as a lawnmower pattern that starts from its nearest corner.
3. **Connections.** The vehicle climbs vertically to the first viewpoint's height, then each consecutive pair of stops is joined with the grid A* route planner under the clearance. Viewpoints that are blocked, unreachable or outside the altitude band (for example a roof pass above a low site ceiling) are skipped and counted. After the last viewpoint the vehicle flies above the landing point and descends.
4. **Pose.** Each viewpoint fixes heading and pitch. Transit stops blend between the neighbouring viewpoints by path length, along the shorter turn.
5. **Timing.** Every leg uses the quintic `s(u) = 10u³ − 15u⁴ + 6u⁵` for position, heading and pitch together, so all rates are zero at each stop. A leg lasts as long as the slowest of its requirements: speed (`1.875·D/v`), acceleration (`√(5.774·D/a)`), heading rate (`1.875·Δψ/ω`) and pitch rate. Each viewpoint adds a hold of the dwell time; the capture time is the middle of the hold.
6. **Coverage.** Each face is divided into cells of about 1 m, at most 40 per axis. A capture sees a cell centre when the centre projects inside the image, lies within range, is viewed within the incidence limit and the sight line clears every building.

Clearance holds by construction: every moving leg is a straight segment checked against the expanded buildings, and the quintic moves monotonically along it.

## Structures of several blocks

A structure is a list of axis-aligned blocks in one structure frame, each with its own footprint centre, size, base height and height, and a list of selected surfaces, each a block and one of its faces. Sharing one frame keeps every block an axis-aligned building, so collision checks and the route search are unchanged.

1. **Outside of each face.** Another block covers part of a face when it reaches more than 5 cm beyond the face plane; blocks closer than that count as touching. The covered parts are cut out of the face, and the rest is split into rectangles: strips between every covering edge, divided into uncovered runs, with equal runs of neighbouring strips merged. Strips under 30 cm are dropped. A shared wall therefore disappears, a tower's wall starts at the podium roof and a podium roof becomes a ring.
2. **Viewpoints.** Each rectangle gets the same viewpoint grid as a whole face of a box. The viewpoint budget counts all rectangles.
3. **Order and stitching.** The sides of one block are flown counter-clockwise as for a box. The next block is the one with a viewpoint nearest to where the previous sweep ended. All roof rectangles follow, each as a lawnmower, nearest first. The ordered viewpoints then go through the same connection, pose and timing steps as a box, so the per-block sweeps become one flight.
4. **Coverage.** Each selected face keeps its full cell grid. Cells inside another block are marked hidden and are not counted. Faces with nothing outside are left out.

A structure with a single block flies exactly like the same box.

## Planner API

`planner::inspection` exposes the pieces separately so they can be studied and replaced one at a time:

- `generate_viewpoints(target, spec)` and `order_viewpoints(target, spec, start)`
- `time_keyframes(keyframes, limits)` for pose-aware stop-to-stop timing
- `evaluate_coverage(world, target, spec, captures)`
- `plan_inspection(world, target, start, goal, spec, limits, options)`, which combines all of them
- `order_structure_viewpoints(blocks, surfaces, spec, start)`, `evaluate_structure_coverage(world, blocks, surfaces, spec, captures)` and `plan_structure_inspection(world, blocks, surfaces, start, goal, spec, limits, options)` for structures of several blocks; `spec.faces` is not used there

`PoseTrajectory` implements the common `Reference` trait, so a future tracker can consume an inspection flight like any other reference. `sample_pose` also returns the camera pose.

## HTTP API

`POST /api/inspection/plan` on the planner service, also forwarded by the BFF:

```json
{
  "takeoff": { "longitude": 11.0, "latitude": 48.0, "height": 500 },
  "landing": { "longitude": 11.001, "latitude": 48.0, "height": 500 },
  "target": {
    "center": { "longitude": 11.0005, "latitude": 48.0003, "height": 500 },
    "width": 20, "depth": 20, "height": 15, "rotation": 0
  },
  "settings": { "standoff": 10, "overlap": 0.7, "faces": ["front", "right", "back", "left", "roof"], "min_height": 2, "dwell": 1 },
  "camera": { "horizontal_fov": 84, "aspect": 1.3333 }
}
```

The target `center` is the centre of the base, and its `height` is the ellipsoid height of the ground there. `settings` and `camera` may be omitted, as may any of their fields.

A structure of several blocks replaces `target` with `structure`; give one or the other. Block positions are in metres in the structure frame (x along the width axis after `rotation`, y along the depth axis), and `base` is the height of a block's bottom above the structure's base. Each block lists its own `faces`, and `settings.faces` is ignored:

```json
"structure": {
  "center": { "longitude": 11.0005, "latitude": 48.0003, "height": 500 },
  "rotation": 15,
  "blocks": [
    { "x": 0, "y": 0, "width": 30, "depth": 20, "height": 6, "faces": ["front", "right", "back", "left", "roof"] },
    { "x": 4, "y": 0, "width": 12, "depth": 12, "base": 6, "height": 30, "faces": ["front", "right", "back", "left", "roof"] }
  ]
}
```

| Field | Range |
| --- | --- |
| `width`, `depth` | 1–150 m |
| `height` | 1–120 m |
| blocks | 1–32; each sized like a target, `x` and `y` within ±200 m, `base` 0–119 m and `base + height` at most 120 m |
| `standoff` | 3–40 m |
| `overlap` | 0–0.9 |
| `min_height` | 1–50 m above the base |
| `dwell` | 0.1–10 s |
| `horizontal_fov` | 20–120° |
| `aspect` | 0.5–2.5 |

Takeoff and landing must be within 300 m horizontally and 100 m vertically of the base. A flight may last at most 30 minutes.

The response gives, in the local ENU frame of `origin` (degrees for angles):

- `target` or `structure` as given, `camera` (including the derived `vertical_fov`), the effective `settings` and the timing `limits`
- `viewpoints`: `position`, `aim`, `heading`, `pitch`, `face` and `capture_time` for each capture, in flight order, plus `block` for a structure
- `reference`: samples every 0.25 s and at every leg end, each with `time`, `position`, `velocity`, `acceleration`, `heading` and `pitch`
- `waypoints`, `distance`, `duration` and `skipped_viewpoints`
- `coverage`: an overall `fraction`, and for each face its cell grid (`origin` corner, unit axes `u` and `v`, cell sizes, `columns`, `rows`) with `views`, the number of captures seeing each cell, row-major; for a structure also `block` and `hidden`, which marks the cells inside another block that are not counted
- `geometry` (`free_space` or `site_model`) and `site_label`

The grid size is checked before any viewpoint is built, and requests that need more than 400 viewpoints are rejected. The space below the structure's base, under every block that stands on it, is filled, so no route passes underneath it. Without a site model the airspace is free apart from the marked structure. With a site model the origin is the site origin. The site boxes are enclosed in boxes aligned with the structure, which is conservative. The flight must also stay inside the site's airspace.

The vehicle limits match operator missions: 3 m/s and 2 m/s², of which the planner allocates 70% and 40%.

As an example, a 20 m × 20 m × 15 m structure with the defaults and takeoff and landing 50 m away gives 22 viewpoints, a 274 m, 5.1-minute flight and full coverage of all five faces. It plans in about 7 ms in a release build, and the response is about 300 KB.
