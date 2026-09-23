# Inspection planning

The inspection planner flies a camera around a marked structure. The structure is a box with a footprint, a rotation and a height. The planner chooses viewpoints that cover its faces, connects them with collision-checked legs, schedules the camera pose, and reports which parts of each face the captures actually see.

## Decisions

| Decision | Choice for v1 | Why | Later |
| --- | --- | --- | --- |
| Target geometry | A box the operator marks over the photorealistic mesh | Google Photorealistic 3D Tiles are one continuous mesh with no separate buildings. A box works anywhere, gives the planner exact collision geometry and is easy to reason about. | Polygon footprints; Cesium OSM Buildings features |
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

1. **Viewpoints.** At stand-off distance `d` an image covers `2·d·tan(hfov/2)` by that width divided by the aspect ratio. Along each face axis, image centres are spaced evenly so that the first and last images reach the face edges and neighbours share at least the requested overlap. Side cameras sit `d` from the wall and face it. Their height is clamped to the allowed band and the gimbal pitches toward the row centre. Roof cameras sit `d` above the roof looking straight down.
2. **Order.** The sides are visited counter-clockwise, starting with the side nearest the takeoff. Each side is walked column by column along that direction, alternating up and down (a boustrophedon), so a side ends next to the following one. The roof comes last as a lawnmower pattern that starts from its nearest corner.
3. **Connections.** The vehicle climbs vertically to the first viewpoint's height, then each consecutive pair of stops is joined with the grid A* route planner under the clearance. Viewpoints that are blocked or unreachable are skipped and counted. After the last viewpoint the vehicle flies above the landing point and descends.
4. **Pose.** Each viewpoint fixes heading and pitch. Transit stops blend between the neighbouring viewpoints by path length, along the shorter turn.
5. **Timing.** Every leg uses the quintic `s(u) = 10u³ − 15u⁴ + 6u⁵` for position, heading and pitch together, so all rates are zero at each stop. A leg lasts as long as the slowest of its requirements: speed (`1.875·D/v`), acceleration (`√(5.774·D/a)`), heading rate (`1.875·Δψ/ω`) and pitch rate. Each viewpoint adds a hold of the dwell time; the capture time is the middle of the hold.
6. **Coverage.** Each face is divided into cells of about 1 m, at most 40 per axis. A capture sees a cell centre when the centre projects inside the image, lies within range, is viewed within the incidence limit and the sight line clears every building.

Clearance holds by construction: every moving leg is a straight segment checked against the expanded buildings, and the quintic moves monotonically along it.

## Planner API

`planner::inspection` exposes the pieces separately so they can be studied and replaced one at a time:

- `generate_viewpoints(target, spec)` and `order_viewpoints(target, spec, start)`
- `time_keyframes(keyframes, limits)` for pose-aware stop-to-stop timing
- `evaluate_coverage(world, target, spec, captures)`
- `plan_inspection(world, target, start, goal, spec, limits, options)`, which combines all of them

`PoseTrajectory` implements the common `Reference` trait, so a future tracker can consume an inspection flight like any other reference. `sample_pose` also returns the camera pose.
