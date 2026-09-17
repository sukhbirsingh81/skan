//! Input validation, 4D route planning and reference sampling for local scenarios.

pub mod map_config;
pub mod mission;
pub mod settings;

use common::{Limits, Position, Sample, Velocity, WindField};
use planner::advanced::{
    Bounds, Building, RouteError, RouteMetadata, RouteOptions, WindConstraints, World, plan_route,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Version of the JSON scenario output contract.
pub const SCHEMA_VERSION: u32 = 2;

const MAX_DURATION: f64 = 120.0;
const MAX_WAYPOINTS: usize = 256;
const PLANNING_SPEED_FRACTION: f64 = 0.7;
const PLANNING_ACCELERATION_FRACTION: f64 = 0.4;

/// Editable scenario parameters in SI units. Omitted fields use the urban preset.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ScenarioRequest {
    /// Reference start in the local z-up Cartesian frame, in metres.
    pub start: [f64; 3],
    /// Reference goal in metres.
    pub goal: [f64; 3],
    /// Lower and upper corners of the planning airspace in metres.
    pub bounds: [[f64; 3]; 2],
    /// Solid boxes as [min x, min y, min z, max x, max y, max z] in metres.
    pub buildings: Vec<[f64; 6]>,
    /// Vehicle ground speed cap in m/s. The reference uses a fixed fraction of it.
    pub max_speed: f64,
    /// Vehicle net acceleration cap in m/s². The reference uses a fixed fraction
    /// of it, and the mean-wind command bound must fit within the full cap.
    pub max_acceleration: f64,
    /// Building clearance used by the planner, in metres.
    pub clearance: f64,
    /// Maximum planning grid cell width in metres.
    pub cell_size: f64,
    /// Mean wind velocity at zero altitude in m/s.
    pub wind: [f64; 3],
    /// Mean wind velocity change per metre of altitude.
    pub shear: [f64; 3],
    /// Linear air-relative drag coefficient in 1/s.
    pub drag_rate: f64,
    /// Interval between output reference samples in seconds. Leg joins and the
    /// final instant are always included.
    pub sample_interval: f64,
}

impl Default for ScenarioRequest {
    fn default() -> Self {
        Self {
            start: [2.0, 3.0, 3.0],
            goal: [32.0, 23.0, 5.0],
            bounds: [[0.0, 0.0, 0.0], [36.0, 28.0, 18.0]],
            buildings: vec![
                [10.0, 4.0, 0.0, 17.0, 18.0, 12.0],
                [22.0, 13.0, 0.0, 27.0, 26.0, 10.0],
            ],
            max_speed: 3.0,
            max_acceleration: 2.0,
            clearance: 1.0,
            cell_size: 2.0,
            wind: [0.6, 0.0, 0.0],
            shear: [0.0; 3],
            drag_rate: 0.03,
            sample_interval: 0.1,
        }
    }
}

/// A scenario offered by the local API and command line.
#[derive(Debug, Clone, Serialize)]
pub struct ScenarioPreset {
    /// Stable identifier accepted by the command line.
    pub id: &'static str,
    /// Human-readable scenario name.
    pub label: &'static str,
    /// Editable starting request.
    pub request: ScenarioRequest,
}

/// Returns the available scenario presets.
pub fn presets() -> Vec<ScenarioPreset> {
    let urban = ScenarioRequest::default();
    vec![
        ScenarioPreset {
            id: "clear",
            label: "Open airspace",
            request: ScenarioRequest {
                buildings: Vec::new(),
                wind: [0.0; 3],
                drag_rate: 0.0,
                ..urban.clone()
            },
        },
        ScenarioPreset {
            id: "urban",
            label: "Urban corridor",
            request: urban.clone(),
        },
        ScenarioPreset {
            id: "wind",
            label: "Urban wind and shear",
            request: ScenarioRequest {
                wind: [2.4, -0.6, 0.0],
                shear: [0.01, -0.005, 0.0],
                drag_rate: 0.08,
                ..urban
            },
        },
    ]
}

/// Planner output metrics and the reduced geometric limits used to generate the reference.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct ScenarioRoute {
    /// Nominal route length, timing, bounds and search work.
    #[serde(flatten)]
    pub metadata: RouteMetadata,
    /// Allocated ground speed for reference generation in m/s.
    pub planned_speed_limit: f64,
    /// Allocated net acceleration for reference generation in m/s².
    pub planned_acceleration_limit: f64,
}

/// Full result returned by both the API and the command-line runner.
#[derive(Debug, Serialize)]
pub struct ScenarioOutput {
    /// Output contract version.
    pub schema_version: u32,
    /// Effective inputs after filling omitted fields.
    pub request: ScenarioRequest,
    /// Planner metrics and allocated limits.
    pub route: ScenarioRoute,
    /// Collision-checked geometric waypoints.
    pub waypoints: Vec<[f64; 3]>,
    /// Time-stamped samples of the planned 4D reference, including exact
    /// endpoints and leg joins.
    pub reference: Vec<Sample>,
}

/// Invalid scenario input or a failure during planning or sampling.
#[derive(Debug, Error)]
pub enum ScenarioError {
    /// An input exceeds the supported scenario domain or work budget.
    #[error("invalid scenario: {0}")]
    Invalid(&'static str),
    /// The route could not be constructed or checked.
    #[error("route planning failed: {0}")]
    Route(#[from] RouteError),
    /// A common quantity could not be constructed or sampled.
    #[error("invalid scenario quantity: {0}")]
    Common(#[from] common::Error),
}

/// Plans one finite scenario and samples its time-parameterized reference.
pub fn run_scenario(request: ScenarioRequest) -> Result<ScenarioOutput, ScenarioError> {
    validate(&request)?;
    let start = position(request.start)?;
    let goal = position(request.goal)?;
    let bounds = Bounds::new(position(request.bounds[0])?, position(request.bounds[1])?)?;
    let buildings = request
        .buildings
        .iter()
        .map(|&[a, b, c, d, e, f]| Building::new(Position::new(a, b, c)?, Position::new(d, e, f)?))
        .collect::<Result<_, RouteError>>()?;
    let world = World::new(bounds, buildings)?;
    for point in [start, goal] {
        if !world.is_segment_clear(point, point, 0.0)? {
            return Err(ScenarioError::Invalid(
                "start and goal must lie inside the airspace and outside solid buildings",
            ));
        }
    }
    let wind = WindField::new(
        velocity(request.wind)?,
        request.shear,
        0.0,
        request.drag_rate,
        0.0,
        1.0,
    )?;
    let limits = Limits::new(request.max_speed, request.max_acceleration)?;
    let planning_limits = Limits::new(
        PLANNING_SPEED_FRACTION * limits.max_speed(),
        PLANNING_ACCELERATION_FRACTION * limits.max_acceleration(),
    )?;
    let route = plan_route(
        &world,
        start,
        goal,
        planning_limits,
        RouteOptions {
            cell_size: request.cell_size,
            clearance: request.clearance,
            max_cells: 32_000,
            max_expansions: 24_000,
            max_collision_checks: 3_000_000,
            wind: Some(WindConstraints {
                field: wind,
                max_command_acceleration: limits.max_acceleration(),
                max_airspeed: None,
            }),
        },
    )?;
    let trajectory = &route.trajectory;
    if trajectory.duration() > MAX_DURATION {
        return Err(ScenarioError::Invalid(
            "planned duration must be at most 120 seconds",
        ));
    }
    if trajectory.waypoints().len() > MAX_WAYPOINTS {
        return Err(ScenarioError::Invalid("route exceeds 256 waypoints"));
    }
    let mut times = sample_times(trajectory.duration(), request.sample_interval);
    times.extend(trajectory.legs().iter().map(|leg| leg.end_time));
    times.sort_unstable_by(f64::total_cmp);
    times.dedup();
    let reference = times
        .into_iter()
        .map(|time| trajectory.sample(time))
        .collect::<Result<Vec<_>, _>>()?;

    Ok(ScenarioOutput {
        schema_version: SCHEMA_VERSION,
        request,
        route: ScenarioRoute {
            metadata: route.metadata,
            planned_speed_limit: planning_limits.max_speed(),
            planned_acceleration_limit: planning_limits.max_acceleration(),
        },
        waypoints: trajectory
            .waypoints()
            .iter()
            .map(|point| point.components())
            .collect(),
        reference,
    })
}

fn validate(request: &ScenarioRequest) -> Result<(), ScenarioError> {
    for (value, min, max, message) in [
        (request.max_speed, 0.2, 25.0, "max_speed must be 0.2–25 m/s"),
        (
            request.max_acceleration,
            0.1,
            25.0,
            "max_acceleration must be 0.1–25 m/s²",
        ),
        (request.clearance, 0.0, 25.0, "clearance must be 0–25 m"),
        (request.cell_size, 0.5, 50.0, "cell_size must be 0.5–50 m"),
        (
            request.drag_rate,
            0.0,
            2.0,
            "drag_rate must be 0–2 inverse seconds",
        ),
        (
            request.sample_interval,
            0.02,
            2.0,
            "sample_interval must be 0.02–2 seconds",
        ),
    ] {
        if !(min..=max).contains(&value) {
            return Err(ScenarioError::Invalid(message));
        }
    }
    if request.buildings.len() > 64 {
        return Err(ScenarioError::Invalid("at most 64 buildings are supported"));
    }
    for (lo, hi) in request.bounds[0].into_iter().zip(request.bounds[1]) {
        if !(-10_000.0..=10_000.0).contains(&lo)
            || !(-10_000.0..=10_000.0).contains(&hi)
            || !(0.0 < hi - lo && hi - lo <= 500.0)
        {
            return Err(ScenarioError::Invalid(
                "bounds must span 0–500 metres per axis with corners within ±10 km",
            ));
        }
    }
    for (values, limit, message) in [
        (request.wind, 30.0, "wind components must be within ±30 m/s"),
        (
            request.shear,
            1.0,
            "shear components must be within ±1 inverse seconds",
        ),
    ] {
        if values
            .into_iter()
            .any(|value| !(-limit..=limit).contains(&value))
        {
            return Err(ScenarioError::Invalid(message));
        }
    }
    Ok(())
}

fn position([x, y, z]: [f64; 3]) -> Result<Position, common::Error> {
    Position::new(x, y, z)
}

fn velocity([x, y, z]: [f64; 3]) -> Result<Velocity, common::Error> {
    Velocity::new(x, y, z)
}

fn norm([x, y, z]: [f64; 3]) -> f64 {
    x.hypot(y).hypot(z)
}

fn sample_times(duration: f64, step: f64) -> Vec<f64> {
    let last = (duration / step).ceil() as usize;
    (0..last)
        .map(|index| (index as f64 * step).min(duration))
        .chain([duration])
        .collect()
}
