//! Geographic inspection missions: a marked structure, takeoff and landing.
//!
//! The request describes the structure on the map, either as one box (`target`)
//! or as several blocks sharing one frame (`structure`). Planning happens in a frame
//! aligned with the structure (see `docs/INSPECTION.md`), and every output is
//! rotated back into the local east-north-up frame whose origin is returned.

use common::{Limits, Position};
use planner::{
    advanced::{Bounds, Building, RouteOptions, World},
    inspection::{
        Camera, Capture, Face, FaceCoverage, InspectionError, InspectionSpec, MAX_BLOCKS,
        PoseLimits, PoseTrajectory, Surface, plan_inspection, plan_structure_inspection,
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

/// One block of a structure, in the structure's frame: x along its width axis,
/// y along its depth axis, z up from the structure's base.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlockInput {
    /// Centre of the block's footprint along the width axis, in metres.
    pub x: f64,
    /// Centre of the block's footprint along the depth axis, in metres.
    pub y: f64,
    /// Size along the width axis, in metres.
    pub width: f64,
    /// Size along the depth axis, in metres.
    pub depth: f64,
    /// Height of the block's bottom above the structure's base, in metres.
    #[serde(default)]
    pub base: f64,
    /// Height of the block itself, in metres.
    pub height: f64,
    /// Faces of this block to inspect. Parts inside other blocks are left out.
    #[serde(default)]
    pub faces: Vec<Face>,
}

/// A structure made of blocks that share one frame and may touch or overlap.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StructureInput {
    /// Origin of the structure's frame. Its height is the ellipsoid height of the ground there.
    pub center: GeoPoint,
    /// Angle from east to the width axis, counter-clockwise, in degrees.
    #[serde(default)]
    pub rotation: f64,
    /// The blocks.
    pub blocks: Vec<BlockInput>,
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
    /// The marked structure as one box. Give this or `structure`.
    #[serde(default)]
    pub target: Option<InspectionTarget>,
    /// The marked structure as several blocks. Give this or `target`.
    #[serde(default)]
    pub structure: Option<StructureInput>,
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

/// One block of the structure in the output frame.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct BlockOutput {
    /// Footprint centre along the width axis, in metres.
    pub x: f64,
    /// Footprint centre along the depth axis, in metres.
    pub y: f64,
    /// Size along the width axis.
    pub width: f64,
    /// Size along the depth axis.
    pub depth: f64,
    /// Bottom above the structure's base.
    pub base: f64,
    /// Height of the block.
    pub height: f64,
}

/// The structure in the output frame.
#[derive(Debug, Clone, Serialize)]
pub struct StructureOutput {
    /// Origin of the structure's frame in local ENU metres.
    pub center: [f64; 3],
    /// Angle from east to the width axis, counter-clockwise, in degrees.
    pub rotation: f64,
    /// The blocks.
    pub blocks: Vec<BlockOutput>,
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
    /// Block whose face is imaged, for a structure.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<usize>,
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
    /// Block the face belongs to, for a structure.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block: Option<usize>,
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
    /// For a structure, whether each cell lies inside another block and is not counted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<Vec<bool>>,
}

/// Coverage of the whole inspection.
#[derive(Debug, Clone, Serialize)]
pub struct CoverageOutput {
    /// Fraction of all counted cells seen at least once.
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
    /// The marked structure, when it was given as one box.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<TargetBox>,
    /// The marked structure, when it was given as blocks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structure: Option<StructureOutput>,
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

fn within(value: f64, low: f64, high: f64) -> bool {
    value.is_finite() && (low..=high).contains(&value)
}

/// Shared by a box target and every block of a structure.
fn validate_size(width: f64, depth: f64, height: f64) -> Result<(), MissionError> {
    if !within(width, 1.0, 150.0) || !within(depth, 1.0, 150.0) {
        return Err(invalid(
            "Give the structure a width and depth from 1 to 150 m.",
        ));
    }
    if !within(height, 1.0, 120.0) {
        return Err(invalid("Give the structure a height from 1 to 120 m."));
    }
    Ok(())
}

fn validate_rotation(rotation: f64) -> Result<(), MissionError> {
    if !within(rotation, -360.0, 360.0) {
        return Err(invalid("Give the structure a rotation from −360° to 360°."));
    }
    Ok(())
}

fn validate_structure(structure: &StructureInput) -> Result<(), MissionError> {
    structure.center.validate()?;
    validate_rotation(structure.rotation)?;
    if structure.blocks.is_empty() {
        return Err(invalid("Add at least one block to the structure."));
    }
    if structure.blocks.len() > MAX_BLOCKS {
        return Err(invalid("A structure can have at most 32 blocks."));
    }
    for block in &structure.blocks {
        validate_size(block.width, block.depth, block.height)?;
        if !within(block.x, -200.0, 200.0) || !within(block.y, -200.0, 200.0) {
            return Err(invalid(
                "Keep every block within 200 m of the structure's centre.",
            ));
        }
        if !within(block.base, 0.0, 119.0) || block.base + block.height > 120.0 {
            return Err(invalid("Keep every block below 120 m."));
        }
        if block.faces.len() > Face::ALL.len() * 2 {
            return Err(invalid("List each face to inspect once."));
        }
    }
    if structure.blocks.iter().all(|block| block.faces.is_empty()) {
        return Err(invalid("Select at least one surface to inspect."));
    }
    Ok(())
}

fn validate(request: &InspectionRequest) -> Result<(), MissionError> {
    request.takeoff.validate()?;
    request.landing.validate()?;
    match (&request.target, &request.structure) {
        (Some(target), None) => {
            target.center.validate()?;
            validate_size(target.width, target.depth, target.height)?;
            validate_rotation(target.rotation)?;
            if request.settings.faces.is_empty() {
                return Err(invalid("Select at least one face to inspect."));
            }
        }
        (None, Some(structure)) => validate_structure(structure)?,
        (None, None) => return Err(invalid("Mark the structure to inspect.")),
        (Some(_), Some(_)) => {
            return Err(invalid(
                "Give the structure either as one box or as blocks, not both.",
            ));
        }
    }
    let settings = &request.settings;
    let camera = request.camera;
    if !within(settings.standoff, 3.0, 40.0) {
        return Err(invalid("Choose a stand-off distance from 3 to 40 m."));
    }
    if !within(settings.overlap, 0.0, 0.9) {
        return Err(invalid("Choose an image overlap from 0 to 90%."));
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

/// The structure in its own frame: a box target becomes one block.
struct Model {
    center: GeoPoint,
    rotation: f64,
    blocks: Vec<Building>,
    surfaces: Vec<Surface>,
}

fn model(request: &InspectionRequest) -> Result<Model, MissionError> {
    let modelled = |_| MissionError::Failed("Could not model the structure.");
    if let Some(target) = request.target {
        let (hw, hd, h) = (target.width / 2.0, target.depth / 2.0, target.height);
        let building =
            Building::new(position([-hw, -hd, 0.0])?, position([hw, hd, h])?).map_err(modelled)?;
        return Ok(Model {
            center: target.center,
            rotation: target.rotation,
            blocks: vec![building],
            surfaces: Vec::new(),
        });
    }
    let Some(structure) = &request.structure else {
        return Err(invalid("Mark the structure to inspect."));
    };
    let mut blocks = Vec::with_capacity(structure.blocks.len());
    let mut surfaces = Vec::new();
    for (index, block) in structure.blocks.iter().enumerate() {
        let (hw, hd) = (block.width / 2.0, block.depth / 2.0);
        blocks.push(
            Building::new(
                position([block.x - hw, block.y - hd, block.base])?,
                position([block.x + hw, block.y + hd, block.base + block.height])?,
            )
            .map_err(modelled)?,
        );
        surfaces.extend(
            block
                .faces
                .iter()
                .map(|&face| Surface { block: index, face }),
        );
    }
    Ok(Model {
        center: structure.center,
        rotation: structure.rotation,
        blocks,
        surfaces,
    })
}

/// What both kinds of plan share once they are flown.
struct Planned {
    trajectory: PoseTrajectory,
    waypoints: Vec<Position>,
    captures: Vec<Capture>,
    skipped: usize,
    distance: f64,
    coverage: Vec<(Option<usize>, FaceCoverage, Option<Vec<bool>>)>,
}

impl MissionService {
    /// Plans an inspection of the marked structure between the selected points.
    pub fn inspect(&self, request: InspectionRequest) -> Result<InspectionPlan, MissionError> {
        validate(&request)?;
        let structure = model(&request)?;
        let (origin, site, coverage, label) = match &self.geometry {
            Geometry::Unavailable(message) => return Err(MissionError::Unavailable(message)),
            Geometry::FreeSpace => (
                structure.center,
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
        let center = enu.project(structure.center);
        let frame = TargetFrame::new(center, structure.rotation);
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
        // Extent of the structure in its frame.
        let mut extent_low = [f64::INFINITY; 3];
        let mut extent_high = [f64::NEG_INFINITY; 3];
        for block in &structure.blocks {
            let (lo, hi) = (
                block.bounds().min().components(),
                block.bounds().max().components(),
            );
            for axis in 0..3 {
                extent_low[axis] = extent_low[axis].min(lo[axis]);
                extent_high[axis] = extent_high[axis].max(hi[axis]);
            }
        }

        // Airspace in the target frame: room around the viewpoints, the endpoints and the roof pass.
        let reach = settings.standoff + MARGIN;
        let mut low = [
            extent_low[0] - reach,
            extent_low[1] - reach,
            start[2].min(goal[2]).min(0.0) - 2.0,
        ];
        let mut high = [
            extent_high[0] + reach,
            extent_high[1] + reach,
            extent_high[2] + settings.standoff + MARGIN,
        ];
        for point in [start, goal] {
            for axis in 0..2 {
                low[axis] = low[axis].min(point[axis] - MARGIN);
                high[axis] = high[axis].max(point[axis] + MARGIN);
            }
            high[2] = high[2].max(point[2] + MARGIN);
        }
        let mut buildings = structure.blocks.clone();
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
            // Fill the space under each block on the base so no route passes beneath it.
            for block in &structure.blocks {
                let (lo, hi) = (
                    block.bounds().min().components(),
                    block.bounds().max().components(),
                );
                if lo[2] == 0.0 {
                    buildings.push(
                        Building::new(
                            position([lo[0], lo[1], low[2]])?,
                            position([hi[0], hi[1], 0.0])?,
                        )
                        .map_err(|_| MissionError::Failed("Could not model the structure."))?,
                    );
                }
            }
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
        let (start, goal) = (position(start)?, position(goal)?);
        let planned = if request.target.is_some() {
            let inspection = plan_inspection(
                &world,
                structure.blocks[0],
                start,
                goal,
                &spec,
                limits,
                options,
            )
            .map_err(inspection_error)?;
            Planned {
                trajectory: inspection.trajectory,
                waypoints: inspection.waypoints,
                captures: inspection.captures,
                skipped: inspection.skipped,
                distance: inspection.distance,
                coverage: inspection
                    .coverage
                    .into_iter()
                    .map(|face| (None, face, None))
                    .collect(),
            }
        } else {
            let inspection = plan_structure_inspection(
                &world,
                &structure.blocks,
                &structure.surfaces,
                start,
                goal,
                &spec,
                limits,
                options,
            )
            .map_err(inspection_error)?;
            Planned {
                trajectory: inspection.trajectory,
                waypoints: inspection.waypoints,
                captures: inspection.captures,
                skipped: inspection.skipped,
                distance: inspection.distance,
                coverage: inspection
                    .coverage
                    .into_iter()
                    .map(|surface| (Some(surface.block), surface.coverage, Some(surface.hidden)))
                    .collect(),
            }
        };
        let duration = planned.trajectory.duration();
        if duration > MAX_DURATION {
            return Err(invalid(
                "The inspection would take longer than 30 minutes. Increase the stand-off or reduce the overlap.",
            ));
        }
        if let Some(site) = site {
            // Straight legs between stops inside the convex site bounds stay inside it.
            let bounds = site.world.bounds();
            if planned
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
            &planned, &frame, origin, coverage, label, &request, camera, limits,
        )
    }
}

fn inspection_error(error: InspectionError) -> MissionError {
    match error {
        InspectionError::Invalid(_) => {
            MissionError::Failed("The inspection settings could not be applied.")
        }
        InspectionError::NoViewpoints => invalid(
            "No viewpoint around the structure is clear and reachable. Check the stand-off, the site and that the selected surfaces are on the outside.",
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
    inspection: &Planned,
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
                block: request.structure.as_ref().map(|_| vp.block),
                capture_time: capture.time,
            }
        })
        .collect();
    let faces: Vec<FaceCoverageOutput> = inspection
        .coverage
        .iter()
        .map(|(block, face, hidden)| FaceCoverageOutput {
            face: face.face,
            block: *block,
            fraction: counted(face, hidden.as_deref()).1 as f64
                / counted(face, hidden.as_deref()).0.max(1) as f64,
            origin: frame.to_enu(face.origin.components()),
            u: frame.rotate(face.u),
            v: frame.rotate(face.v),
            cell_width: face.cell_width,
            cell_height: face.cell_height,
            columns: face.columns,
            rows: face.rows,
            views: face.views.clone(),
            hidden: hidden.clone(),
        })
        .collect();
    let (cells, seen) = inspection
        .coverage
        .iter()
        .map(|(_, face, hidden)| counted(face, hidden.as_deref()))
        .fold((0, 0), |a, b| (a.0 + b.0, a.1 + b.1));
    let target = request.target.map(|target| TargetBox {
        center: frame.center,
        width: target.width,
        depth: target.depth,
        height: target.height,
        rotation: target.rotation,
    });
    let structure = request.structure.as_ref().map(|structure| StructureOutput {
        center: frame.center,
        rotation: structure.rotation,
        blocks: structure
            .blocks
            .iter()
            .map(|block| BlockOutput {
                x: block.x,
                y: block.y,
                width: block.width,
                depth: block.depth,
                base: block.base,
                height: block.height,
            })
            .collect(),
    });
    Ok(InspectionPlan {
        origin,
        geometry,
        site_label: label.to_owned(),
        target,
        structure,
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

/// Cells counted for coverage and how many of them are seen; hidden cells are not counted.
fn counted(face: &FaceCoverage, hidden: Option<&[bool]>) -> (usize, usize) {
    let mut cells = 0;
    let mut seen = 0;
    for (index, &views) in face.views.iter().enumerate() {
        if hidden.is_some_and(|hidden| hidden.get(index) == Some(&true)) {
            continue;
        }
        cells += 1;
        seen += usize::from(views > 0);
    }
    (cells, seen)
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
