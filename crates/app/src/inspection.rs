//! Geographic inspection missions: a marked box structure, takeoff and landing.
//!
//! The request describes the structure on the map. Planning happens in a frame
//! aligned with the structure (see `docs/INSPECTION.md`), and every output is
//! rotated back into the local east-north-up frame whose origin is returned.

use common::{Limits, Position};
use planner::{
    advanced::{Bounds, Building, RouteOptions, World},
    inspection::{
        Camera, Face, FaceCoverage, Inspection, InspectionError, InspectionSpec, PoseLimits,
        plan_inspection,
    },
};
use serde::{Deserialize, Serialize};

use crate::{
    PLANNING_ACCELERATION_FRACTION, PLANNING_SPEED_FRACTION,
    mission::{
        CLEARANCE, Coverage, EnuFrame, FREE_SPACE_LABEL, GeoPoint, Geometry, MissionError,
        MissionService,
    },
    sample_times,
};

const SAMPLE_INTERVAL: f64 = 0.25;
const MAX_DURATION: f64 = 1_800.0;
const MAX_SPAN: f64 = 600.0;
const VEHICLE_SPEED: f64 = 3.0;
const VEHICLE_ACCELERATION: f64 = 2.0;
const HEADING_RATE_DEG: f64 = 45.0;
const PITCH_RATE_DEG: f64 = 60.0;
const MAX_INCIDENCE_DEG: f64 = 60.0;
const RANGE_FACTOR: f64 = 2.0;
const MARGIN: f64 = 12.0;

/// The structure to inspect: a box standing on its base.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InspectionTarget {
    /// Centre of the base. Its height is the ellipsoid height of the ground at the structure.
    pub center: GeoPoint,
    /// Size along the width axis, in metres.
    pub width: f64,
    /// Size along the depth axis, in metres.
    pub depth: f64,
    /// Height above the base, in metres.
    pub height: f64,
    /// Angle from east to the width axis, counter-clockwise, in degrees.
    #[serde(default)]
    pub rotation: f64,
}

/// How to inspect the structure. Omitted fields use the documented defaults.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct InspectionSettings {
    /// Camera distance from each face, in metres.
    pub standoff: f64,
    /// Fraction of each image shared with its neighbours.
    pub overlap: f64,
    /// Faces to inspect.
    pub faces: Vec<Face>,
    /// Lowest camera height above the structure's base, in metres.
    pub min_height: f64,
    /// Hover time at each viewpoint, in seconds.
    pub dwell: f64,
}

impl Default for InspectionSettings {
    fn default() -> Self {
        Self {
            standoff: 10.0,
            overlap: 0.7,
            faces: Face::ALL.to_vec(),
            min_height: 2.0,
            dwell: 1.0,
        }
    }
}

/// The inspection camera.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CameraSettings {
    /// Horizontal field of view in degrees.
    pub horizontal_fov: f64,
    /// Image width divided by height.
    pub aspect: f64,
}

impl Default for CameraSettings {
    fn default() -> Self {
        Self {
            horizontal_fov: 84.0,
            aspect: 4.0 / 3.0,
        }
    }
}

/// A request to inspect one structure.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InspectionRequest {
    /// Selected takeoff surface location.
    pub takeoff: GeoPoint,
    /// Selected landing surface location.
    pub landing: GeoPoint,
    /// The marked structure.
    pub target: InspectionTarget,
    /// Inspection settings.
    #[serde(default)]
    pub settings: InspectionSettings,
    /// Camera model.
    #[serde(default)]
    pub camera: CameraSettings,
}

/// The marked structure in the output frame.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct TargetBox {
    /// Centre of the base in local ENU metres.
    pub center: [f64; 3],
    /// Size along the width axis.
    pub width: f64,
    /// Size along the depth axis.
    pub depth: f64,
    /// Height above the base.
    pub height: f64,
    /// Angle from east to the width axis, counter-clockwise, in degrees.
    pub rotation: f64,
}

/// The camera as planned, in degrees.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct CameraOutput {
    /// Horizontal field of view.
    pub horizontal_fov: f64,
    /// Vertical field of view.
    pub vertical_fov: f64,
    /// Image width divided by height.
    pub aspect: f64,
}

/// One planned capture.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct ViewpointOutput {
    /// Camera position in local ENU metres.
    pub position: [f64; 3],
    /// Intended footprint centre on the face.
    pub aim: [f64; 3],
    /// Heading in degrees, counter-clockwise from east.
    pub heading: f64,
    /// Gimbal pitch in degrees, positive up.
    pub pitch: f64,
    /// Face being imaged.
    pub face: Face,
    /// Time of the capture, in seconds.
    pub capture_time: f64,
}

/// One sample of the flight, with the camera pose.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct PoseSampleOutput {
    /// Elapsed time in seconds.
    pub time: f64,
    /// Position in local ENU metres.
    pub position: [f64; 3],
    /// Velocity in m/s.
    pub velocity: [f64; 3],
    /// Acceleration in m/s².
    pub acceleration: [f64; 3],
    /// Camera heading in degrees, counter-clockwise from east.
    pub heading: f64,
    /// Gimbal pitch in degrees, positive up.
    pub pitch: f64,
}

/// How many captures see each cell of one face, in local ENU.
#[derive(Debug, Clone, Serialize)]
pub struct FaceCoverageOutput {
    /// The face.
    pub face: Face,
    /// Fraction of cells seen at least once.
    pub fraction: f64,
    /// Corner where the cell grid starts.
    pub origin: [f64; 3],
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
    /// Captures seeing each cell, row-major from the origin corner.
    pub views: Vec<u16>,
}

/// Coverage of the whole inspection.
#[derive(Debug, Clone, Serialize)]
pub struct CoverageOutput {
    /// Fraction of all cells seen at least once.
    pub fraction: f64,
    /// Per-face detail.
    pub faces: Vec<FaceCoverageOutput>,
}

/// Vehicle and camera limits used for timing.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct InspectionLimits {
    /// Planned ground speed limit in m/s.
    pub speed: f64,
    /// Planned acceleration limit in m/s².
    pub acceleration: f64,
    /// Heading-rate limit in degrees per second.
    pub heading_rate: f64,
    /// Gimbal pitch-rate limit in degrees per second.
    pub pitch_rate: f64,
}

/// A planned inspection flight.
#[derive(Debug, Clone, Serialize)]
pub struct InspectionPlan {
    /// Origin of the local east-north-up frame.
    pub origin: GeoPoint,
    /// Geometry checked by the planner.
    pub geometry: Coverage,
    /// Name of the site or the free-space mode.
    pub site_label: String,
    /// The marked structure.
    pub target: TargetBox,
    /// The camera.
    pub camera: CameraOutput,
    /// Effective settings after defaults.
    pub settings: InspectionSettings,
    /// Timing limits.
    pub limits: InspectionLimits,
    /// Captures in flight order.
    pub viewpoints: Vec<ViewpointOutput>,
    /// Viewpoints dropped as blocked, outside the airspace or unreachable.
    pub skipped_viewpoints: usize,
    /// Time-stamped samples of the flight, including every leg end.
    pub reference: Vec<PoseSampleOutput>,
    /// Stop positions in flight order.
    pub waypoints: Vec<[f64; 3]>,
    /// Path length in metres.
    pub distance: f64,
    /// Flight duration in seconds.
    pub duration: f64,
    /// What the captures see.
    pub coverage: CoverageOutput,
}

/// Rigid map from the target-aligned frame to local ENU: rotation about up, then translation.
#[derive(Debug, Clone, Copy)]
struct TargetFrame {
    center: [f64; 3],
    cos: f64,
    sin: f64,
    rotation: f64,
}

impl TargetFrame {
    fn new(center: [f64; 3], rotation_deg: f64) -> Self {
        let rotation = rotation_deg.to_radians();
        Self {
            center,
            cos: rotation.cos(),
            sin: rotation.sin(),
            rotation,
        }
    }

    fn vector_to_enu([x, y, z]: [f64; 3], cos: f64, sin: f64) -> [f64; 3] {
        [cos * x - sin * y, sin * x + cos * y, z]
    }

    fn rotate(self, vector: [f64; 3]) -> [f64; 3] {
        Self::vector_to_enu(vector, self.cos, self.sin)
    }

    fn to_enu(self, point: [f64; 3]) -> [f64; 3] {
        let r = self.rotate(point);
        std::array::from_fn(|i| r[i] + self.center[i])
    }

    fn to_local(self, point: [f64; 3]) -> [f64; 3] {
        let d: [f64; 3] = std::array::from_fn(|i| point[i] - self.center[i]);
        Self::vector_to_enu(d, self.cos, -self.sin)
    }

    fn heading_to_enu(self, heading: f64) -> f64 {
        wrap_degrees((heading + self.rotation).to_degrees())
    }
}

fn wrap_degrees(angle: f64) -> f64 {
    let wrapped = (angle + 180.0).rem_euclid(360.0) - 180.0;
    if wrapped == -180.0 { 180.0 } else { wrapped }
}

fn invalid(message: &'static str) -> MissionError {
    MissionError::Invalid(message)
}

fn failed(message: &'static str) -> impl Fn(common::Error) -> MissionError {
    move |_| MissionError::Failed(message)
}

fn position([x, y, z]: [f64; 3]) -> Result<Position, MissionError> {
    Position::new(x, y, z).map_err(|_| MissionError::Failed("Could not represent a position."))
}

fn validate(request: &InspectionRequest) -> Result<(), MissionError> {
    request.takeoff.validate()?;
    request.landing.validate()?;
    request.target.center.validate()?;
    let target = request.target;
    let settings = &request.settings;
    let camera = request.camera;
    let within =
        |value: f64, low: f64, high: f64| value.is_finite() && (low..=high).contains(&value);
    if !within(target.width, 1.0, 150.0) || !within(target.depth, 1.0, 150.0) {
        return Err(invalid(
            "Give the structure a width and depth from 1 to 150 m.",
        ));
    }
    if !within(target.height, 1.0, 120.0) {
        return Err(invalid("Give the structure a height from 1 to 120 m."));
    }
    if !within(target.rotation, -360.0, 360.0) {
        return Err(invalid("Give the structure a rotation from −360° to 360°."));
    }
    if !within(settings.standoff, 3.0, 40.0) {
        return Err(invalid("Choose a stand-off distance from 3 to 40 m."));
    }
    if !within(settings.overlap, 0.0, 0.9) {
        return Err(invalid("Choose an image overlap from 0 to 90%."));
    }
    if settings.faces.is_empty() {
        return Err(invalid("Select at least one face to inspect."));
    }
    if settings.faces.len() > Face::ALL.len() * 2 {
        return Err(invalid("List each face to inspect once."));
    }
    if !within(settings.min_height, 1.0, 50.0) {
        return Err(invalid("Choose a lowest camera height from 1 to 50 m."));
    }
    if !within(settings.dwell, 0.1, 10.0) {
        return Err(invalid("Choose a capture hold from 0.1 to 10 s."));
    }
    if !within(camera.horizontal_fov, 20.0, 120.0) || !within(camera.aspect, 0.5, 2.5) {
        return Err(invalid(
            "Choose a camera field of view from 20° to 120° and an aspect ratio from 0.5 to 2.5.",
        ));
    }
    Ok(())
}

impl MissionService {
    /// Plans an inspection of the marked structure between the selected points.
    pub fn inspect(&self, request: InspectionRequest) -> Result<InspectionPlan, MissionError> {
        validate(&request)?;
        let (origin, site, coverage, label) = match &self.geometry {
            Geometry::Unavailable(message) => return Err(MissionError::Unavailable(message)),
            Geometry::FreeSpace => (
                request.target.center,
                None,
                Coverage::FreeSpace,
                FREE_SPACE_LABEL,
            ),
            Geometry::Model(site) => (
                site.origin,
                Some(site),
                Coverage::SiteModel,
                site.label.as_str(),
            ),
        };
        let enu = EnuFrame::new(origin);
        let target = request.target;
        let center = enu.project(target.center);
        let frame = TargetFrame::new(center, target.rotation);
        let start_enu = enu.hover_position(request.takeoff)?.components();
        let goal_enu = enu.hover_position(request.landing)?.components();
        for point in [start_enu, goal_enu] {
            let horizontal = (point[0] - center[0]).hypot(point[1] - center[1]);
            if horizontal > 300.0 {
                return Err(invalid(
                    "Choose takeoff and landing within 300 m of the structure.",
                ));
            }
            if (point[2] - center[2]).abs() > 100.0 {
                return Err(invalid(
                    "Choose takeoff and landing within 100 m of the structure's base height.",
                ));
            }
        }
        let start = frame.to_local(start_enu);
        let goal = frame.to_local(goal_enu);
        let settings = &request.settings;
        let (hw, hd, h) = (target.width / 2.0, target.depth / 2.0, target.height);
        let building = Building::new(position([-hw, -hd, 0.0])?, position([hw, hd, h])?)
            .map_err(|_| MissionError::Failed("Could not model the structure."))?;

        // Airspace in the target frame: room around the viewpoints, the endpoints and the roof pass.
        let reach = settings.standoff + MARGIN;
        let mut low = [
            -hw - reach,
            -hd - reach,
            start[2].min(goal[2]).min(0.0) - 2.0,
        ];
        let mut high = [hw + reach, hd + reach, h + settings.standoff + MARGIN];
        for point in [start, goal] {
            for axis in 0..2 {
                low[axis] = low[axis].min(point[axis] - MARGIN);
                high[axis] = high[axis].max(point[axis] + MARGIN);
            }
            high[2] = high[2].max(point[2] + MARGIN);
        }
        let mut buildings = vec![building];
        if let Some(site) = site {
            // Site boxes are axis-aligned in ENU. Their bounding boxes in the target
            // frame enclose them, so collision checks stay conservative.
            let corners = |b: Bounds| {
                let [x0, y0, z0] = b.min().components();
                let [x1, y1, z1] = b.max().components();
                let local = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
                    .map(|[x, y]| frame.to_local([x, y, z0]));
                let lo =
                    [0, 1].map(|axis| local.iter().map(|p| p[axis]).fold(f64::INFINITY, f64::min));
                let hi = [0, 1].map(|axis| {
                    local
                        .iter()
                        .map(|p| p[axis])
                        .fold(f64::NEG_INFINITY, f64::max)
                });
                let dz = local[0][2] - z0;
                ([lo[0], lo[1], z0 + dz], [hi[0], hi[1], z1 + dz])
            };
            let (site_low, site_high) = corners(site.world.bounds());
            for axis in 0..3 {
                low[axis] = low[axis].max(site_low[axis]);
                high[axis] = high[axis].min(site_high[axis]);
            }
            for existing in site.world.buildings() {
                let (lo, hi) = corners(existing.bounds());
                let lo: [f64; 3] = std::array::from_fn(|i| lo[i].max(low[i]));
                let hi: [f64; 3] = std::array::from_fn(|i| hi[i].min(high[i]));
                if (0..3).all(|i| lo[i] < hi[i]) {
                    buildings.push(
                        Building::new(position(lo)?, position(hi)?)
                            .map_err(|_| MissionError::Failed("Could not model the site."))?,
                    );
                }
            }
        }
        if (0..3).any(|i| high[i] - low[i] > MAX_SPAN) {
            return Err(invalid(
                "The inspection area is too large. Choose closer points.",
            ));
        }
        if low[2] < 0.0 {
            // Fill the space under the structure's base so no route passes beneath it.
            buildings.push(
                Building::new(position([-hw, -hd, low[2]])?, position([hw, hd, 0.0])?)
                    .map_err(|_| MissionError::Failed("Could not model the structure."))?,
            );
        }
        let bounds = Bounds::new(position(low)?, position(high)?)
            .map_err(|_| invalid("Mark the structure inside the configured site."))?;
        if !bounds.contains(position(start)?) || !bounds.contains(position(goal)?) {
            return Err(invalid(
                "Choose takeoff and landing inside the configured site.",
            ));
        }
        let max_altitude = high[2] - CLEARANCE - 0.5;
        if max_altitude < settings.min_height {
            return Err(invalid(
                "The site's airspace is too low for the lowest camera height. Lower it or check the site model.",
            ));
        }
        let world = World::new(bounds, buildings)
            .map_err(|_| invalid("Mark the structure inside the configured site."))?;

        let camera = Camera::new(
            request.camera.horizontal_fov.to_radians(),
            request.camera.aspect,
        )
        .map_err(|_| MissionError::Failed("Could not configure the camera."))?;
        let spec = InspectionSpec {
            camera,
            standoff: settings.standoff,
            overlap: settings.overlap,
            faces: settings.faces.clone(),
            min_altitude: settings.min_height,
            max_altitude,
            clearance: CLEARANCE,
            dwell: settings.dwell,
            max_heading_rate: HEADING_RATE_DEG.to_radians(),
            max_pitch_rate: PITCH_RATE_DEG.to_radians(),
            max_incidence: MAX_INCIDENCE_DEG.to_radians(),
            max_range: RANGE_FACTOR * settings.standoff,
        };
        let motion = Limits::new(
            PLANNING_SPEED_FRACTION * VEHICLE_SPEED,
            PLANNING_ACCELERATION_FRACTION * VEHICLE_ACCELERATION,
        )
        .map_err(failed("Could not configure the vehicle limits."))?;
        let limits = PoseLimits {
            motion,
            heading_rate: spec.max_heading_rate,
            pitch_rate: spec.max_pitch_rate,
        };
        let span = (0..3).map(|i| high[i] - low[i]).fold(0.0, f64::max);
        let options = RouteOptions {
            cell_size: (span / 40.0).max(1.5),
            max_cells: 70_000,
            ..RouteOptions::default()
        };
        let inspection = plan_inspection(
            &world,
            building,
            position(start)?,
            position(goal)?,
            &spec,
            limits,
            options,
        )
        .map_err(inspection_error)?;
        let duration = inspection.trajectory.duration();
        if duration > MAX_DURATION {
            return Err(invalid(
                "The inspection would take longer than 30 minutes. Increase the stand-off or reduce the overlap.",
            ));
        }
        if let Some(site) = site {
            // Straight legs between stops inside the convex site bounds stay inside it.
            let bounds = site.world.bounds();
            if inspection
                .waypoints
                .iter()
                .any(|p| position(frame.to_enu(p.components())).is_ok_and(|p| !bounds.contains(p)))
            {
                return Err(invalid(
                    "The inspection leaves the modeled airspace. Mark a structure farther inside the site.",
                ));
            }
        }
        output(
            &inspection,
            &frame,
            origin,
            coverage,
            label,
            &request,
            camera,
            limits,
        )
    }
}

fn inspection_error(error: InspectionError) -> MissionError {
    match error {
        InspectionError::Invalid(_) => {
            MissionError::Failed("The inspection settings could not be applied.")
        }
        InspectionError::NoViewpoints => invalid(
            "No viewpoint around the structure is clear and reachable. Check the stand-off and the site.",
        ),
        InspectionError::Route {
            context: "takeoff", ..
        } => invalid("The takeoff point is inside or too close to a structure. Move it away."),
        InspectionError::Route {
            context: "landing", ..
        } => invalid("The landing point is inside or too close to a structure. Move it away."),
        InspectionError::Route { .. } => {
            invalid("No collision-free route connects the selected points and viewpoints.")
        }
        InspectionError::Budget(_) => {
            invalid("The inspection is too large. Increase the stand-off or reduce the overlap.")
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn output(
    inspection: &Inspection,
    frame: &TargetFrame,
    origin: GeoPoint,
    geometry: Coverage,
    label: &str,
    request: &InspectionRequest,
    camera: Camera,
    limits: PoseLimits,
) -> Result<InspectionPlan, MissionError> {
    let trajectory = &inspection.trajectory;
    let duration = trajectory.duration();
    let mut times = sample_times(duration, SAMPLE_INTERVAL);
    times.extend(trajectory.legs().iter().map(|leg| leg.end_time));
    times.sort_unstable_by(f64::total_cmp);
    times.dedup();
    let reference = times
        .into_iter()
        .map(|time| {
            let sample = trajectory.sample_pose(time)?;
            let state = sample.sample.state;
            Ok(PoseSampleOutput {
                time,
                position: frame.to_enu(state.position().components()),
                velocity: frame.rotate(state.velocity().components()),
                acceleration: frame.rotate(sample.sample.acceleration.components()),
                heading: frame.heading_to_enu(sample.pose.heading),
                pitch: sample.pose.pitch.to_degrees(),
            })
        })
        .collect::<Result<Vec<_>, common::Error>>()
        .map_err(failed("Could not sample the inspection flight."))?;
    let viewpoints = inspection
        .captures
        .iter()
        .map(|capture| {
            let vp = capture.viewpoint;
            ViewpointOutput {
                position: frame.to_enu(vp.position.components()),
                aim: frame.to_enu(vp.aim.components()),
                heading: frame.heading_to_enu(vp.pose.heading),
                pitch: vp.pose.pitch.to_degrees(),
                face: vp.face,
                capture_time: capture.time,
            }
        })
        .collect();
    let faces: Vec<FaceCoverageOutput> = inspection
        .coverage
        .iter()
        .map(|face: &FaceCoverage| FaceCoverageOutput {
            face: face.face,
            fraction: face.fraction(),
            origin: frame.to_enu(face.origin.components()),
            u: frame.rotate(face.u),
            v: frame.rotate(face.v),
            cell_width: face.cell_width,
            cell_height: face.cell_height,
            columns: face.columns,
            rows: face.rows,
            views: face.views.clone(),
        })
        .collect();
    let cells: usize = faces.iter().map(|face| face.views.len()).sum();
    let seen: usize = faces
        .iter()
        .map(|face| face.views.iter().filter(|&&count| count > 0).count())
        .sum();
    let target = request.target;
    Ok(InspectionPlan {
        origin,
        geometry,
        site_label: label.to_owned(),
        target: TargetBox {
            center: frame.center,
            width: target.width,
            depth: target.depth,
            height: target.height,
            rotation: target.rotation,
        },
        camera: CameraOutput {
            horizontal_fov: camera.horizontal_fov().to_degrees(),
            vertical_fov: camera.vertical_fov().to_degrees(),
            aspect: camera.aspect(),
        },
        settings: request.settings.clone(),
        limits: InspectionLimits {
            speed: limits.motion.max_speed(),
            acceleration: limits.motion.max_acceleration(),
            heading_rate: limits.heading_rate.to_degrees(),
            pitch_rate: limits.pitch_rate.to_degrees(),
        },
        viewpoints,
        skipped_viewpoints: inspection.skipped,
        reference,
        waypoints: inspection
            .waypoints
            .iter()
            .map(|p| frame.to_enu(p.components()))
            .collect(),
        distance: inspection.distance,
        duration,
        coverage: CoverageOutput {
            fraction: if cells == 0 {
                0.0
            } else {
                seen as f64 / cells as f64
            },
            faces,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_frame_round_trips_and_rotates_headings() {
        let frame = TargetFrame::new([5.0, -3.0, 2.0], 90.0);
        let local = [1.0, 0.0, 4.0];
        let enu = frame.to_enu(local);
        assert!((enu[0] - 5.0).abs() < 1e-12 && (enu[1] - -2.0).abs() < 1e-12);
        let back = frame.to_local(enu);
        assert!((0..3).all(|i| (back[i] - local[i]).abs() < 1e-12));
        assert!((frame.heading_to_enu(0.0) - 90.0).abs() < 1e-12);
        assert!((frame.heading_to_enu(std::f64::consts::PI) - -90.0).abs() < 1e-12);
        assert_eq!(wrap_degrees(-180.0), 180.0);
    }
}
