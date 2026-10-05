//! Inspection of a box-shaped structure: viewpoints, camera poses, timing and coverage.
//!
//! Everything here works in a target-aligned local frame: the structure is an
//! axis-aligned [`Building`] with x along its width, y along its depth and z up.
//! Callers rotate and translate geographic inputs into that frame first.
//!
//! The flight is stop-and-shoot. The vehicle comes to rest at each viewpoint,
//! holds for a capture dwell and moves on along collision-checked straight legs.
//! Position, heading and gimbal pitch share one quintic time scaling per leg,
//! so every rate is zero at each stop. Leg durations respect the speed,
//! acceleration, heading-rate and pitch-rate limits.

use std::f64::consts::{FRAC_PI_2, PI};

use common::{Acceleration, Limits, Position, Reference, Sample, State, Velocity};
use serde::Serialize;
use thiserror::Error;

use crate::advanced::{
    Building, RouteError, RouteOptions, World, plan_route, rest_to_rest_duration,
};

const MAX_VIEWPOINTS: usize = 400;
const MAX_LEGS: usize = 4_000;
const MAX_COVERAGE_CELLS: usize = 40;
const MIN_PITCH: f64 = -FRAC_PI_2;
const MAX_PITCH: f64 = PI / 6.0;
/// Peak of the quintic's normalized first derivative, 15/8.
const PEAK_RATE: f64 = 1.875;
/// Offset of coverage cell centres from the face, so sight lines end outside the box.
const SURFACE_EPSILON: f64 = 0.02;

/// A face of the target box, named in the target-aligned frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Face {
    /// The side facing −y.
    Front,
    /// The side facing +x.
    Right,
    /// The side facing +y.
    Back,
    /// The side facing −x.
    Left,
    /// The top, facing +z.
    Roof,
}

impl Face {
    /// Sides in counter-clockwise order around the box, seen from above.
    pub const SIDES: [Face; 4] = [Face::Front, Face::Right, Face::Back, Face::Left];
    /// Every face.
    pub const ALL: [Face; 5] = [Face::Front, Face::Right, Face::Back, Face::Left, Face::Roof];

    /// Outward unit normal.
    pub fn normal(self) -> [f64; 3] {
        match self {
            Face::Front => [0.0, -1.0, 0.0],
            Face::Right => [1.0, 0.0, 0.0],
            Face::Back => [0.0, 1.0, 0.0],
            Face::Left => [-1.0, 0.0, 0.0],
            Face::Roof => [0.0, 0.0, 1.0],
        }
    }
}

/// A pinhole camera on a gimbal that can pitch between −90° and +30°.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Camera {
    horizontal_fov: f64,
    aspect: f64,
}

impl Camera {
    /// Creates a camera from its horizontal field of view in radians and its
    /// image aspect ratio (width / height).
    pub fn new(horizontal_fov: f64, aspect: f64) -> Result<Self, InspectionError> {
        if !(0.1..=2.5).contains(&horizontal_fov) {
            return Err(InspectionError::Invalid("camera field of view"));
        }
        if !(0.25..=4.0).contains(&aspect) {
            return Err(InspectionError::Invalid("camera aspect ratio"));
        }
        Ok(Self {
            horizontal_fov,
            aspect,
        })
    }

    /// Horizontal field of view in radians.
    pub fn horizontal_fov(self) -> f64 {
        self.horizontal_fov
    }

    /// Vertical field of view in radians.
    pub fn vertical_fov(self) -> f64 {
        2.0 * ((self.horizontal_fov / 2.0).tan() / self.aspect).atan()
    }

    /// Image width divided by height.
    pub fn aspect(self) -> f64 {
        self.aspect
    }

    /// Footprint width and height on a plane facing the camera at `distance`.
    pub fn footprint(self, distance: f64) -> (f64, f64) {
        let half = (self.horizontal_fov / 2.0).tan();
        (2.0 * distance * half, 2.0 * distance * half / self.aspect)
    }
}

/// Camera direction: heading counter-clockwise from +x, and pitch, positive up, in radians.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Pose {
    /// Heading of the optical axis projected on the horizontal plane.
    pub heading: f64,
    /// Elevation of the optical axis; −π/2 looks straight down.
    pub pitch: f64,
}

impl Pose {
    fn basis(self) -> [[f64; 3]; 3] {
        let (sin_h, cos_h) = self.heading.sin_cos();
        let (sin_p, cos_p) = self.pitch.sin_cos();
        let forward = [cos_p * cos_h, cos_p * sin_h, sin_p];
        let right = [sin_h, -cos_h, 0.0];
        let up = cross(right, forward);
        [forward, right, up]
    }
}

/// How the target should be inspected.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InspectionSpec {
    /// The inspection camera.
    pub camera: Camera,
    /// Distance from each face to the camera, in metres.
    pub standoff: f64,
    /// Fraction of each image shared with its neighbours, from 0 to 0.9.
    pub overlap: f64,
    /// Faces to inspect. Duplicates are ignored.
    pub faces: Vec<Face>,
    /// Lowest camera height, as a z coordinate.
    pub min_altitude: f64,
    /// Highest camera height, as a z coordinate.
    pub max_altitude: f64,
    /// Expansion of every building, including the target, for collision checks.
    pub clearance: f64,
    /// Hover time at each viewpoint for a capture, in seconds; must be positive.
    pub dwell: f64,
    /// Heading-rate limit in rad/s.
    pub max_heading_rate: f64,
    /// Gimbal pitch-rate limit in rad/s.
    pub max_pitch_rate: f64,
    /// Largest incidence angle off the face normal that counts as covered, in radians.
    pub max_incidence: f64,
    /// Largest camera-to-surface distance that counts as covered, in metres.
    pub max_range: f64,
}

impl InspectionSpec {
    fn validate(&self) -> Result<(), InspectionError> {
        if self.faces.is_empty() {
            return Err(InspectionError::Invalid("no faces selected"));
        }
        self.validate_flight()
    }

    /// Checks everything except the face list, which structures replace with surfaces.
    fn validate_flight(&self) -> Result<(), InspectionError> {
        let positive = |value: f64| value.is_finite() && value > 0.0;
        if !positive(self.standoff) || self.standoff <= self.clearance {
            return Err(InspectionError::Invalid(
                "stand-off must be positive and larger than the clearance",
            ));
        }
        if !(0.0..=0.9).contains(&self.overlap) {
            return Err(InspectionError::Invalid("overlap"));
        }
        if !self.min_altitude.is_finite()
            || !self.max_altitude.is_finite()
            || self.min_altitude > self.max_altitude
        {
            return Err(InspectionError::Invalid("altitude band"));
        }
        if !self.clearance.is_finite() || self.clearance < 0.0 || !self.dwell.is_finite() {
            return Err(InspectionError::Invalid("clearance or dwell"));
        }
        if !positive(self.dwell)
            || !positive(self.max_heading_rate)
            || !positive(self.max_pitch_rate)
            || !positive(self.max_range)
            || !(0.0..FRAC_PI_2).contains(&self.max_incidence)
        {
            return Err(InspectionError::Invalid("rates, range or incidence"));
        }
        Ok(())
    }
}

/// A camera position and pose that images part of one face.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Viewpoint {
    /// Camera position.
    pub position: Position,
    /// Point on the face at the centre of the intended footprint.
    pub aim: Position,
    /// Camera direction.
    pub pose: Pose,
    /// Face being imaged.
    pub face: Face,
    /// Index of the block whose face is imaged; always 0 for a single box.
    pub block: usize,
}

/// Why an inspection could not be planned.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum InspectionError {
    /// An input is outside the supported domain.
    #[error("invalid inspection input: {0}")]
    Invalid(&'static str),
    /// No viewpoint was both clear and reachable.
    #[error("no viewpoint of the target is reachable")]
    NoViewpoints,
    /// A required connection could not be planned.
    #[error("{context}: {source}")]
    Route {
        /// Which connection failed.
        context: &'static str,
        /// The planner error.
        source: RouteError,
    },
    /// The plan exceeds a work or size budget.
    #[error("inspection budget exceeded: {0}")]
    Budget(&'static str),
}

impl From<common::Error> for InspectionError {
    fn from(error: common::Error) -> Self {
        Self::Route {
            context: "invalid quantity",
            source: error.into(),
        }
    }
}

fn route_error(context: &'static str) -> impl Fn(RouteError) -> InspectionError {
    move |source| InspectionError::Route { context, source }
}

/// Centres of images spaced along a span so their footprints cover it with the overlap.
fn stations(length: f64, footprint: f64, overlap: f64) -> Vec<f64> {
    let count = station_count(length, footprint, overlap);
    if count == 1 {
        return vec![length / 2.0];
    }
    let first = footprint / 2.0;
    let last = length - footprint / 2.0;
    (0..count)
        .map(|i| first + (last - first) * i as f64 / (count - 1) as f64)
        .collect()
}

/// How many stations `stations` returns, computed without allocating; saturates
/// just above the viewpoint budget so callers can reject huge grids cheaply.
fn station_count(length: f64, footprint: f64, overlap: f64) -> usize {
    if length <= footprint {
        return 1;
    }
    let steps = ((length - footprint) / (footprint * (1.0 - overlap))).ceil();
    if steps.is_finite() && steps < MAX_VIEWPOINTS as f64 {
        steps as usize + 1
    } else {
        MAX_VIEWPOINTS + 1
    }
}

/// Rejects a request whose viewpoint grid exceeds the budget before building it.
fn check_budget(target: Building, spec: &InspectionSpec) -> Result<(), InspectionError> {
    let (footprint_w, footprint_h) = spec.camera.footprint(spec.standoff);
    let mut total = 0_usize;
    for face in unique(&spec.faces) {
        let plane = face_plane(target, face);
        total =
            total.saturating_add(
                station_count(plane.width, footprint_w, spec.overlap)
                    .saturating_mul(station_count(plane.height, footprint_h, spec.overlap)),
            );
    }
    if total > MAX_VIEWPOINTS {
        return Err(InspectionError::Budget(
            "too many viewpoints; increase the stand-off or reduce the overlap",
        ));
    }
    Ok(())
}

/// Geometry of one face in the target frame: an origin corner and in-plane axes.
#[derive(Debug, Clone, Copy)]
struct FacePlane {
    origin: [f64; 3],
    u: [f64; 3],
    v: [f64; 3],
    width: f64,
    height: f64,
    normal: [f64; 3],
}

fn face_plane(target: Building, face: Face) -> FacePlane {
    let [x0, y0, z0] = target.bounds().min().components();
    let [x1, y1, z1] = target.bounds().max().components();
    let (w, d, h) = (x1 - x0, y1 - y0, z1 - z0);
    // u runs counter-clockwise around the box for the sides, so walking each
    // side from u = 0 continues onto the next side. For the roof u is +x, v is +y.
    let (origin, u, v, width, height) = match face {
        Face::Front => ([x0, y0, z0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0], w, h),
        Face::Right => ([x1, y0, z0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0], d, h),
        Face::Back => ([x1, y1, z0], [-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], w, h),
        Face::Left => ([x0, y1, z0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0], d, h),
        Face::Roof => ([x0, y0, z1], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], w, d),
    };
    FacePlane {
        origin,
        u,
        v,
        width,
        height,
        normal: face.normal(),
    }
}

impl FacePlane {
    fn point(&self, s: f64, t: f64, offset: f64) -> [f64; 3] {
        std::array::from_fn(|i| {
            self.origin[i] + self.u[i] * s + self.v[i] * t + self.normal[i] * offset
        })
    }
}

/// A rectangle of a face in its own coordinates: `s` along u, `t` along v, in metres.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Region {
    s0: f64,
    s1: f64,
    t0: f64,
    t1: f64,
}

impl Region {
    fn whole(plane: &FacePlane) -> Self {
        Self {
            s0: 0.0,
            s1: plane.width,
            t0: 0.0,
            t1: plane.height,
        }
    }
}

/// Viewpoints for one face as columns along u, each a list of rows along v.
fn face_viewpoints(
    target: Building,
    face: Face,
    spec: &InspectionSpec,
) -> Result<Vec<Vec<Viewpoint>>, InspectionError> {
    let plane = face_plane(target, face);
    region_viewpoints(&plane, face, 0, Region::whole(&plane), spec)
}

/// Viewpoints covering one rectangle of a face, as columns along u, each a list of rows along v.
fn region_viewpoints(
    plane: &FacePlane,
    face: Face,
    block: usize,
    region: Region,
    spec: &InspectionSpec,
) -> Result<Vec<Vec<Viewpoint>>, InspectionError> {
    let camera = spec.camera;
    let (footprint_w, footprint_h) = camera.footprint(spec.standoff);
    let along = |length: f64, footprint: f64, start: f64| {
        stations(length, footprint, spec.overlap)
            .into_iter()
            .map(move |station| start + station)
    };
    let mut columns = Vec::new();
    if face == Face::Roof {
        // Roof viewpoints above the altitude band are generated anyway and
        // counted as skipped by the planner, so the loss is reported.
        let height = plane.origin[2] + spec.standoff;
        // Heading +y puts the image width along x and its height along y.
        let pose = Pose {
            heading: FRAC_PI_2,
            pitch: MIN_PITCH,
        };
        for s in along(region.s1 - region.s0, footprint_w, region.s0) {
            let mut column = Vec::new();
            for t in along(region.t1 - region.t0, footprint_h, region.t0) {
                let aim = plane.point(s, t, 0.0);
                column.push(Viewpoint {
                    position: Position::new(aim[0], aim[1], height)?,
                    aim: Position::new(aim[0], aim[1], aim[2])?,
                    pose,
                    face,
                    block,
                });
            }
            columns.push(column);
        }
        return Ok(columns);
    }
    let n = plane.normal;
    let heading = (-n[1]).atan2(-n[0]);
    for s in along(region.s1 - region.s0, footprint_w, region.s0) {
        // Clamping to the altitude band can stack several rows at one camera
        // height. Merge each stack into one viewpoint aimed at the mean of its rows.
        let mut rows: Vec<([f64; 3], [f64; 3], usize)> = Vec::new();
        for t in along(region.t1 - region.t0, footprint_h, region.t0) {
            let aim = plane.point(s, t, 0.0);
            let mut camera_at = plane.point(s, t, spec.standoff);
            camera_at[2] = camera_at[2].clamp(spec.min_altitude, spec.max_altitude);
            match rows.last_mut() {
                Some((at, sum, count)) if *at == camera_at => {
                    (0..3).for_each(|i| sum[i] += aim[i]);
                    *count += 1;
                }
                _ => rows.push((camera_at, aim, 1)),
            }
        }
        let mut column = Vec::with_capacity(rows.len());
        for (camera_at, sum, count) in rows {
            let aim = sum.map(|value| value / count as f64);
            let pitch = (aim[2] - camera_at[2])
                .atan2(spec.standoff)
                .clamp(MIN_PITCH, MAX_PITCH);
            column.push(Viewpoint {
                position: Position::new(camera_at[0], camera_at[1], camera_at[2])?,
                aim: Position::new(aim[0], aim[1], aim[2])?,
                pose: Pose { heading, pitch },
                face,
                block,
            });
        }
        columns.push(column);
    }
    Ok(columns)
}

/// Generates every viewpoint, grouped by face in the order given.
pub fn generate_viewpoints(
    target: Building,
    spec: &InspectionSpec,
) -> Result<Vec<Viewpoint>, InspectionError> {
    spec.validate()?;
    check_budget(target, spec)?;
    let mut all = Vec::new();
    for face in unique(&spec.faces) {
        for column in face_viewpoints(target, face, spec)? {
            all.extend(column);
        }
    }
    Ok(all)
}

fn unique(faces: &[Face]) -> Vec<Face> {
    let mut seen = Vec::new();
    for &face in faces {
        if !seen.contains(&face) {
            seen.push(face);
        }
    }
    seen
}

fn distance(a: [f64; 3], b: [f64; 3]) -> f64 {
    let d: [f64; 3] = std::array::from_fn(|i| a[i] - b[i]);
    d[0].hypot(d[1]).hypot(d[2])
}

/// Orders viewpoints into one sweep: sides counter-clockwise starting with the
/// side nearest `start`, each walked column by column with alternating vertical
/// direction (a boustrophedon), then the roof as a lawnmower from its nearest corner.
pub fn order_viewpoints(
    target: Building,
    spec: &InspectionSpec,
    start: Position,
) -> Result<Vec<Viewpoint>, InspectionError> {
    spec.validate()?;
    check_budget(target, spec)?;
    let faces = unique(&spec.faces);
    let mut order = Vec::new();
    let mut current = start.components();
    let mut per_side = Vec::new();
    for face in Face::SIDES.into_iter().filter(|face| faces.contains(face)) {
        per_side.push(face_viewpoints(target, face, spec)?);
    }
    sweep_sides(per_side, &mut current, &mut order);
    if faces.contains(&Face::Roof) {
        sweep_roof(
            face_viewpoints(target, Face::Roof, spec)?,
            &mut current,
            &mut order,
        );
    }
    if order.len() > MAX_VIEWPOINTS {
        return Err(InspectionError::Budget(
            "too many viewpoints; increase the stand-off or reduce the overlap",
        ));
    }
    Ok(order)
}

/// Distance from `current` to the nearest viewpoint in `columns`.
fn nearest(columns: &[Vec<Viewpoint>], current: [f64; 3]) -> Option<f64> {
    columns
        .iter()
        .flatten()
        .map(|vp| distance(vp.position.components(), current))
        .min_by(f64::total_cmp)
}

/// Walks sides given in counter-clockwise order, starting with the side nearest
/// `current`: column by column, each column taken from the end nearer in height.
fn sweep_sides(
    mut per_side: Vec<Vec<Vec<Viewpoint>>>,
    current: &mut [f64; 3],
    order: &mut Vec<Viewpoint>,
) {
    if let Some(first) = per_side
        .iter()
        .enumerate()
        .filter_map(|(i, columns)| Some((i, nearest(columns, *current)?)))
        .min_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(i, _)| i)
    {
        per_side.rotate_left(first);
    }
    for columns in per_side {
        for mut column in columns {
            let (Some(bottom), Some(top)) = (column.first(), column.last()) else {
                continue;
            };
            let bottom_z = bottom.position.components()[2];
            let top_z = top.position.components()[2];
            if (current[2] - top_z).abs() < (current[2] - bottom_z).abs() {
                column.reverse();
            }
            if let Some(last) = column.last() {
                *current = last.position.components();
            }
            order.extend(column);
        }
    }
}

/// Flies a roof grid as a lawnmower, starting from the corner nearest `current`.
fn sweep_roof(
    mut columns: Vec<Vec<Viewpoint>>,
    current: &mut [f64; 3],
    order: &mut Vec<Viewpoint>,
) {
    let corner = |columns: &Vec<Vec<Viewpoint>>| {
        columns
            .first()
            .and_then(|column| column.first())
            .map_or(f64::INFINITY, |vp| {
                distance(vp.position.components(), *current)
            })
    };
    // Try the four corners and start from the nearest one.
    let mut best = (corner(&columns), false, false);
    for (flip_columns, flip_rows) in [(true, false), (false, true), (true, true)] {
        let mut candidate = columns.clone();
        if flip_columns {
            candidate.reverse();
        }
        if flip_rows {
            candidate.iter_mut().for_each(|column| column.reverse());
        }
        let d = corner(&candidate);
        if d < best.0 {
            best = (d, flip_columns, flip_rows);
        }
    }
    if best.1 {
        columns.reverse();
    }
    if best.2 {
        columns.iter_mut().for_each(|column| column.reverse());
    }
    for (i, mut column) in columns.into_iter().enumerate() {
        if i % 2 == 1 {
            column.reverse();
        }
        if let Some(last) = column.last() {
            *current = last.position.components();
        }
        order.extend(column);
    }
}

/// One leg of the inspection flight: a straight move, a turn in place or a hold.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PoseLeg {
    /// Start position.
    pub start: Position,
    /// End position.
    pub goal: Position,
    /// Camera pose at the start; headings are unwrapped along the flight.
    pub start_pose: Pose,
    /// Camera pose at the end.
    pub goal_pose: Pose,
    /// Absolute start time in seconds.
    pub start_time: f64,
    /// Absolute end time in seconds.
    pub end_time: f64,
}

/// Position, velocity, acceleration and camera pose at one instant.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct PoseSample {
    /// Translational reference.
    pub sample: Sample,
    /// Camera pose, with the heading wrapped to (−π, π].
    pub pose: Pose,
}

/// A rest-to-rest reference that also schedules the camera pose.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PoseTrajectory {
    legs: Vec<PoseLeg>,
    start: Position,
    start_pose: Pose,
}

fn wrap(angle: f64) -> f64 {
    let wrapped = (angle + PI).rem_euclid(2.0 * PI) - PI;
    if wrapped == -PI { PI } else { wrapped }
}

impl PoseTrajectory {
    /// The legs in time order.
    pub fn legs(&self) -> &[PoseLeg] {
        &self.legs
    }

    /// Total time in seconds.
    pub fn duration(&self) -> f64 {
        self.legs.last().map_or(0.0, |leg| leg.end_time)
    }

    /// Evaluates position, its derivatives and the camera pose.
    pub fn sample_pose(&self, time: f64) -> Result<PoseSample, common::Error> {
        if !time.is_finite() || time < 0.0 || time > self.duration() {
            return Err(common::Error::InvalidTime);
        }
        let index = self.legs.partition_point(|leg| leg.end_time <= time);
        let Some(leg) = self.legs.get(index) else {
            let (position, pose) = self
                .legs
                .last()
                .map_or((self.start, self.start_pose), |leg| {
                    (leg.goal, leg.goal_pose)
                });
            return Ok(PoseSample {
                sample: Sample {
                    state: State::new(position, Velocity::ZERO, time)?,
                    acceleration: Acceleration::ZERO,
                },
                pose: Pose {
                    heading: wrap(pose.heading),
                    pitch: pose.pitch,
                },
            });
        };
        let duration = leg.end_time - leg.start_time;
        let u = ((time - leg.start_time) / duration).clamp(0.0, 1.0);
        let s = u.powi(3) * (10.0 + u * (-15.0 + 6.0 * u));
        let ds = 30.0 * (u * (1.0 - u)).powi(2) / duration;
        let dds = 60.0 * u * (1.0 - u) * (1.0 - 2.0 * u) / (duration * duration);
        let a = leg.start.components();
        let b = leg.goal.components();
        let delta: [f64; 3] = std::array::from_fn(|i| b[i] - a[i]);
        let position: [f64; 3] = std::array::from_fn(|i| delta[i].mul_add(s, a[i]));
        let [x, y, z] = position;
        let [vx, vy, vz] = delta.map(|d| d * ds);
        let [ax, ay, az] = delta.map(|d| d * dds);
        let heading = leg.start_pose.heading + (leg.goal_pose.heading - leg.start_pose.heading) * s;
        let pitch = leg.start_pose.pitch + (leg.goal_pose.pitch - leg.start_pose.pitch) * s;
        Ok(PoseSample {
            sample: Sample {
                state: State::new(Position::new(x, y, z)?, Velocity::new(vx, vy, vz)?, time)?,
                acceleration: Acceleration::new(ax, ay, az)?,
            },
            pose: Pose {
                heading: wrap(heading),
                pitch,
            },
        })
    }
}

impl Reference for PoseTrajectory {
    fn duration(&self) -> f64 {
        self.duration()
    }

    fn sample(&self, time: f64) -> Result<Sample, common::Error> {
        Ok(self.sample_pose(time)?.sample)
    }
}

/// Rate limits for the camera pose.
#[derive(Debug, Clone, Copy)]
pub struct PoseLimits {
    /// Translational speed and acceleration limits.
    pub motion: Limits,
    /// Heading-rate limit in rad/s.
    pub heading_rate: f64,
    /// Pitch-rate limit in rad/s.
    pub pitch_rate: f64,
}

/// A keyframe of the flight: where the vehicle stops and how the camera points there.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Keyframe {
    /// Stop position.
    pub position: Position,
    /// Camera pose at the stop. Headings may be unwrapped.
    pub pose: Pose,
    /// Hold time at this stop, in seconds.
    pub dwell: f64,
}

/// Times a sequence of stops. Each leg's duration is the longest of its
/// translational, heading and pitch requirements, so all peak rates stay within
/// limits. Headings are unwrapped so every turn takes the shorter direction.
/// Also returns the time each keyframe is reached, before its dwell.
pub fn time_keyframes(
    keyframes: &[Keyframe],
    limits: PoseLimits,
) -> Result<(PoseTrajectory, Vec<f64>), InspectionError> {
    let Some(first) = keyframes.first() else {
        return Err(InspectionError::Invalid("empty flight"));
    };
    let mut timeline = Timeline {
        legs: Vec::new(),
        time: 0.0,
        position: first.position,
        pose: first.pose,
    };
    let mut arrivals = Vec::with_capacity(keyframes.len());
    for (index, keyframe) in keyframes.iter().enumerate() {
        if index > 0 {
            let pose = timeline.pose;
            let goal_pose = Pose {
                heading: pose.heading + wrap(keyframe.pose.heading - pose.heading),
                pitch: keyframe.pose.pitch,
            };
            let translation =
                rest_to_rest_duration(timeline.position, keyframe.position, limits.motion)
                    .map_err(route_error("timing a leg"))?;
            let turn = PEAK_RATE * (goal_pose.heading - pose.heading).abs() / limits.heading_rate;
            let tilt = PEAK_RATE * (goal_pose.pitch - pose.pitch).abs() / limits.pitch_rate;
            timeline.push(
                keyframe.position,
                goal_pose,
                translation.max(turn).max(tilt),
            );
        }
        arrivals.push(timeline.time);
        if keyframe.dwell > 0.0 {
            timeline.push(timeline.position, timeline.pose, keyframe.dwell);
        }
        if timeline.legs.len() > MAX_LEGS {
            return Err(InspectionError::Budget("flight legs"));
        }
    }
    if !timeline.time.is_finite() {
        return Err(InspectionError::Invalid("flight duration"));
    }
    Ok((
        PoseTrajectory {
            legs: timeline.legs,
            start: first.position,
            start_pose: first.pose,
        },
        arrivals,
    ))
}

struct Timeline {
    legs: Vec<PoseLeg>,
    time: f64,
    position: Position,
    pose: Pose,
}

impl Timeline {
    fn push(&mut self, goal: Position, goal_pose: Pose, duration: f64) {
        if duration > 0.0 {
            self.legs.push(PoseLeg {
                start: self.position,
                goal,
                start_pose: self.pose,
                goal_pose,
                start_time: self.time,
                end_time: self.time + duration,
            });
            self.time += duration;
        }
        self.position = goal;
        self.pose = goal_pose;
    }
}

/// A viewpoint that was flown, with the time of its capture.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Capture {
    /// The viewpoint.
    pub viewpoint: Viewpoint,
    /// Time at the middle of the hold, in seconds.
    pub time: f64,
}

/// How many captures see each cell of one face.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FaceCoverage {
    /// The face.
    pub face: Face,
    /// Corner of the face where the cell grid starts.
    pub origin: Position,
    /// Unit vector along the columns.
    pub u: [f64; 3],
    /// Unit vector along the rows.
    pub v: [f64; 3],
    /// Cell size along u, in metres.
    pub cell_width: f64,
    /// Cell size along v, in metres.
    pub cell_height: f64,
    /// Number of cells along u.
    pub columns: usize,
    /// Number of cells along v.
    pub rows: usize,
    /// Captures seeing each cell centre, row-major from the origin corner.
    pub views: Vec<u16>,
}

impl FaceCoverage {
    /// Fraction of cells seen at least once.
    pub fn fraction(&self) -> f64 {
        if self.views.is_empty() {
            return 0.0;
        }
        self.views.iter().filter(|&&count| count > 0).count() as f64 / self.views.len() as f64
    }
}

/// Whether a capture sees a surface point with outward normal `normal`:
/// inside the image, within range and incidence, with an unobstructed sight line.
fn sees(
    world: &World,
    spec: &InspectionSpec,
    viewpoint: &Viewpoint,
    point: [f64; 3],
    normal: [f64; 3],
) -> Result<bool, InspectionError> {
    let origin = viewpoint.position.components();
    let ray: [f64; 3] = std::array::from_fn(|i| point[i] - origin[i]);
    let range = ray[0].hypot(ray[1]).hypot(ray[2]);
    if range == 0.0 || range > spec.max_range {
        return Ok(false);
    }
    let camera = spec.camera;
    let [forward, right, up] = viewpoint.pose.basis();
    let depth = dot(ray, forward);
    if depth <= 0.0 {
        return Ok(false);
    }
    let half_w = (camera.horizontal_fov / 2.0).tan();
    let half_h = half_w / camera.aspect;
    if dot(ray, right).abs() > depth * half_w || dot(ray, up).abs() > depth * half_h {
        return Ok(false);
    }
    // Incidence: the angle between the reversed ray and the outward normal.
    if -dot(ray, normal) / range < spec.max_incidence.cos() {
        return Ok(false);
    }
    let end: [f64; 3] = std::array::from_fn(|i| point[i] + normal[i] * SURFACE_EPSILON);
    let end = Position::new(end[0], end[1], end[2])?;
    world
        .is_segment_clear(viewpoint.position, end, 0.0)
        .map_err(route_error("checking a sight line"))
}

/// Counts, for a grid of cells on each inspected face, how many captures see the cell centre.
pub fn evaluate_coverage(
    world: &World,
    target: Building,
    spec: &InspectionSpec,
    captures: &[Capture],
) -> Result<Vec<FaceCoverage>, InspectionError> {
    let mut faces = Vec::new();
    for face in unique(&spec.faces) {
        let plane = face_plane(target, face);
        let columns = (plane.width.ceil() as usize).clamp(1, MAX_COVERAGE_CELLS);
        let rows = (plane.height.ceil() as usize).clamp(1, MAX_COVERAGE_CELLS);
        let cell_width = plane.width / columns as f64;
        let cell_height = plane.height / rows as f64;
        let mut views = vec![0_u16; columns * rows];
        for row in 0..rows {
            for column in 0..columns {
                let point = plane.point(
                    (column as f64 + 0.5) * cell_width,
                    (row as f64 + 0.5) * cell_height,
                    0.0,
                );
                for capture in captures {
                    if sees(world, spec, &capture.viewpoint, point, plane.normal)? {
                        views[row * columns + column] += 1;
                    }
                }
            }
        }
        let [x, y, z] = plane.origin;
        faces.push(FaceCoverage {
            face,
            origin: Position::new(x, y, z)?,
            u: plane.u,
            v: plane.v,
            cell_width,
            cell_height,
            columns,
            rows,
            views,
        });
    }
    Ok(faces)
}

/// A planned inspection flight.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Inspection {
    /// Timed reference with camera poses.
    pub trajectory: PoseTrajectory,
    /// Distinct stop positions in flight order.
    pub waypoints: Vec<Position>,
    /// Viewpoints flown, in order, with capture times.
    pub captures: Vec<Capture>,
    /// Viewpoints dropped because they were blocked, outside the airspace or unreachable.
    pub skipped: usize,
    /// Coverage of each inspected face.
    pub coverage: Vec<FaceCoverage>,
    /// Total path length in metres.
    pub distance: f64,
}

/// Plans a stop-and-shoot inspection of `target` from `start` to `goal`.
///
/// The world must contain the target as a building. The vehicle climbs or
/// descends vertically to the first viewpoint's height when that is clear, visits
/// the ordered viewpoints, and returns the same way. Consecutive stops are joined
/// by [`plan_route`], so every straight leg keeps the clearance. Viewpoints that
/// are blocked or unreachable are skipped and counted.
pub fn plan_inspection(
    world: &World,
    target: Building,
    start: Position,
    goal: Position,
    spec: &InspectionSpec,
    limits: PoseLimits,
    options: RouteOptions,
) -> Result<Inspection, InspectionError> {
    check_endpoints(world, start, goal, spec)?;
    let ordered = order_viewpoints(target, spec, start)?;
    let flight = fly(world, ordered, start, goal, spec, limits, options)?;
    let coverage = evaluate_coverage(world, target, spec, &flight.captures)?;
    Ok(Inspection {
        trajectory: flight.trajectory,
        waypoints: flight.waypoints,
        captures: flight.captures,
        skipped: flight.skipped,
        coverage,
        distance: flight.distance,
    })
}

/// A timed flight through ordered viewpoints, before coverage is evaluated.
struct Flight {
    trajectory: PoseTrajectory,
    waypoints: Vec<Position>,
    captures: Vec<Capture>,
    skipped: usize,
    distance: f64,
}

/// Rejects a takeoff or landing point inside the clearance of a building.
fn check_endpoints(
    world: &World,
    start: Position,
    goal: Position,
    spec: &InspectionSpec,
) -> Result<(), InspectionError> {
    for (point, label) in [(start, "takeoff"), (goal, "landing")] {
        if !world
            .is_segment_clear(point, point, spec.clearance)
            .map_err(route_error("checking clearance"))?
        {
            return Err(InspectionError::Route {
                context: label,
                source: RouteError::BlockedEndpoint(label),
            });
        }
    }
    Ok(())
}

/// Flies the ordered viewpoints from `start` to `goal`: climbs vertically to the
/// first viewpoint's height when that is clear, joins consecutive stops with
/// [`plan_route`], skips viewpoints that are blocked or unreachable, and returns
/// the same way.
fn fly(
    world: &World,
    ordered: Vec<Viewpoint>,
    start: Position,
    goal: Position,
    spec: &InspectionSpec,
    limits: PoseLimits,
    options: RouteOptions,
) -> Result<Flight, InspectionError> {
    let options = RouteOptions {
        clearance: spec.clearance,
        ..options
    };
    let clear = |a: Position, b: Position| {
        world
            .is_segment_clear(a, b, spec.clearance)
            .map_err(route_error("checking clearance"))
    };
    let mut candidates = Vec::with_capacity(ordered.len());
    let mut skipped = 0;
    let band = spec.min_altitude - 1e-9..=spec.max_altitude + 1e-9;
    for viewpoint in ordered {
        let height = viewpoint.position.components()[2];
        if band.contains(&height) && clear(viewpoint.position, viewpoint.position)? {
            candidates.push(viewpoint);
        } else {
            skipped += 1;
        }
    }
    let (Some(first), Some(last)) = (candidates.first().copied(), candidates.last().copied())
    else {
        return Err(InspectionError::NoViewpoints);
    };

    // Geometric stops: (position, Some(viewpoint index) for captures).
    let mut stops: Vec<(Position, Option<usize>)> = vec![(start, None)];
    let [sx, sy, _] = start.components();
    let above_start = Position::new(sx, sy, first.position.components()[2])?;
    if above_start != start && clear(start, above_start)? {
        stops.push((above_start, None));
    }
    let mut flown: Vec<Viewpoint> = Vec::new();
    for viewpoint in candidates {
        let from = stops.last().map_or(start, |stop| stop.0);
        match plan_route(world, from, viewpoint.position, limits.motion, options) {
            Ok(route) => {
                let points = route.trajectory.waypoints();
                let inner = points.len().saturating_sub(1);
                stops.extend(points[1..inner.max(1)].iter().map(|&p| (p, None)));
                stops.push((viewpoint.position, Some(flown.len())));
                flown.push(viewpoint);
            }
            Err(_) => skipped += 1,
        }
        if stops.len() > MAX_LEGS {
            return Err(InspectionError::Budget("flight legs"));
        }
    }
    if flown.is_empty() {
        return Err(InspectionError::NoViewpoints);
    }
    let last = flown.last().copied().unwrap_or(last);
    let [gx, gy, _] = goal.components();
    let above_goal = Position::new(gx, gy, last.position.components()[2])?;
    let descend = above_goal != goal && clear(above_goal, goal)?;
    let approach = if descend { above_goal } else { goal };
    let from = stops.last().map_or(start, |stop| stop.0);
    let route = plan_route(world, from, approach, limits.motion, options)
        .map_err(route_error("returning to land"))?;
    stops.extend(route.trajectory.waypoints()[1..].iter().map(|&p| (p, None)));
    if descend {
        stops.push((goal, None));
    }
    stops.dedup_by(|a, b| a.0 == b.0 && a.1.is_none() && b.1.is_none());

    let keyframes = pose_keyframes(&stops, &flown, spec.dwell)?;
    let (trajectory, arrivals) = time_keyframes(&keyframes, limits)?;
    let captures: Vec<Capture> = stops
        .iter()
        .zip(&arrivals)
        .filter_map(|(stop, &arrival)| {
            stop.1.map(|index| Capture {
                viewpoint: flown[index],
                time: arrival + 0.5 * spec.dwell,
            })
        })
        .collect();
    let mut waypoints: Vec<Position> = stops.iter().map(|stop| stop.0).collect();
    waypoints.dedup();
    let distance = waypoints
        .windows(2)
        .map(|pair| distance(pair[0].components(), pair[1].components()))
        .sum();
    Ok(Flight {
        trajectory,
        waypoints,
        captures,
        skipped,
        distance,
    })
}

/// Assigns a camera pose to every stop. Viewpoints keep their own pose; transit
/// stops blend between the neighbouring viewpoints by path length, so the camera
/// turns gradually along the transfer instead of all at once.
fn pose_keyframes(
    stops: &[(Position, Option<usize>)],
    flown: &[Viewpoint],
    dwell: f64,
) -> Result<Vec<Keyframe>, InspectionError> {
    let mut along = vec![0.0; stops.len()];
    for i in 1..stops.len() {
        along[i] = along[i - 1] + distance(stops[i - 1].0.components(), stops[i].0.components());
    }
    let anchors: Vec<(usize, Pose)> = stops
        .iter()
        .enumerate()
        .filter_map(|(i, stop)| stop.1.map(|index| (i, flown[index].pose)))
        .collect();
    let (Some(&(_, first)), Some(&(_, last))) = (anchors.first(), anchors.last()) else {
        return Err(InspectionError::NoViewpoints);
    };
    let mut keyframes = Vec::with_capacity(stops.len());
    let mut next = 0;
    for (i, (position, index)) in stops.iter().enumerate() {
        while next < anchors.len() && anchors[next].0 < i {
            next += 1;
        }
        let pose = if index.is_some() {
            anchors[next].1
        } else if next == 0 {
            first
        } else if next == anchors.len() {
            last
        } else {
            let (a, pa) = anchors[next - 1];
            let (b, pb) = anchors[next];
            let span = along[b] - along[a];
            let ratio = if span > 0.0 {
                (along[i] - along[a]) / span
            } else {
                0.0
            };
            Pose {
                heading: pa.heading + wrap(pb.heading - pa.heading) * ratio,
                pitch: pa.pitch + (pb.pitch - pa.pitch) * ratio,
            }
        };
        keyframes.push(Keyframe {
            position: *position,
            pose,
            dwell: if index.is_some() { dwell } else { 0.0 },
        });
    }
    Ok(keyframes)
}

fn dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

mod structure;

pub use structure::{
    MAX_BLOCKS, StructureInspection, Surface, SurfaceCoverage, evaluate_structure_coverage,
    order_structure_viewpoints, plan_structure_inspection,
};

#[cfg(test)]
mod tests;
