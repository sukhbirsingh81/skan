//! Input validation, route planning, simulation and playback data for local scenarios.

pub mod map_config;
pub mod mission;
pub mod settings;

use common::{Acceleration, Limits, Position, Reference, Sample, State, Velocity, WindField};
use planner::advanced::{
    Bounds, Building, RouteError, RouteMetadata, RouteOptions, WindConstraints, World, plan_route,
};
use serde::{Deserialize, Serialize};
use simulator::{
    control::{ControlError, MpcMode, MpcOptions, MpcRun, simulate_mpc},
    vehicle::{FlightSample, VehicleError, VehicleParameters, VehicleState, simulate_vehicle},
};
use thiserror::Error;

/// Version of the JSON scenario output contract.
pub const SCHEMA_VERSION: u32 = 1;

const MAX_DURATION: f64 = 120.0;
const MAX_WAYPOINTS: usize = 256;
const GRAVITY: f64 = 9.80665;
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
    /// Nominal plant speed cap in m/s.
    pub max_speed: f64,
    /// Point-mass commanded acceleration cap in m/s².
    pub max_acceleration: f64,
    /// Building clearance used by the planner and by recorded segment checks.
    pub clearance: f64,
    /// Maximum planning grid cell width in metres.
    pub cell_size: f64,
    /// Mean wind velocity at zero altitude in m/s.
    pub wind: [f64; 3],
    /// Mean wind velocity change per metre of altitude.
    pub shear: [f64; 3],
    /// Linear air-relative drag coefficient in 1/s.
    pub drag_rate: f64,
    /// Euclidean bound of the periodic gust acceleration in m/s².
    pub gust_bound: f64,
    /// Period of the gust model in seconds.
    pub gust_period: f64,
    /// Controller name, one of `nominal`, `tube` or `vehicle`.
    pub controller: String,
    /// Measured position offset relative to the reference start in metres.
    pub initial_offset: [f64; 3],
    /// Measured starting velocity in m/s.
    pub initial_velocity: [f64; 3],
    /// Maximum control update or rigid-body logging interval in seconds.
    pub timestep: f64,
    /// Number of predicted intervals for the point-mass controllers.
    pub horizon_steps: usize,
    /// Additional duration for tracking the final position in seconds.
    pub settling_time: f64,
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
            gust_bound: 0.025,
            gust_period: 4.0,
            controller: "tube".to_owned(),
            initial_offset: [0.1, -0.1, 0.1],
            initial_velocity: [0.0; 3],
            timestep: 0.1,
            horizon_steps: 15,
            settling_time: 2.0,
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
                gust_bound: 0.0,
                controller: "nominal".to_owned(),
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
            label: "Urban wind and gusts",
            request: ScenarioRequest {
                wind: [2.4, -0.6, 0.0],
                shear: [0.01, -0.005, 0.0],
                drag_rate: 0.08,
                gust_bound: 0.13,
                gust_period: 3.0,
                ..urban.clone()
            },
        },
        ScenarioPreset {
            id: "vehicle",
            label: "Rigid-body quadrotor",
            request: ScenarioRequest {
                controller: "vehicle".to_owned(),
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

/// A timestamp-aligned state and command for playback or plotting.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct TracePoint {
    /// Elapsed time in seconds.
    pub time: f64,
    /// Simulated position in metres.
    pub position: [f64; 3],
    /// Simulated velocity in m/s.
    pub velocity: [f64; 3],
    /// Reference position at the same time in metres.
    pub reference_position: [f64; 3],
    /// Euclidean position tracking error in metres.
    pub position_error: f64,
    /// Point-mass acceleration command or net acceleration implied by vehicle
    /// thrust targets at the recorded attitude, in m/s².
    pub command: [f64; 3],
    /// Scalar-first body-to-world quaternion when simulating the rigid body.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attitude: Option<[f64; 4]>,
    /// Realized rotor thrusts in newtons when simulating the rigid body.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotor_thrusts: Option<[f64; 4]>,
}

/// Aggregated sampled metrics from the simulation.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct ScenarioSummary {
    /// Euclidean position error at the last sample, in metres.
    pub final_position_error: f64,
    /// Root-mean-square position error across samples, in metres.
    pub position_rmse: f64,
    /// Largest recorded speed in m/s.
    pub max_speed: f64,
    /// Largest recorded command magnitude in m/s².
    pub max_command: f64,
    /// Number of line segments between consecutive recorded states that hit a
    /// clearance-inflated building or leave the airspace.
    pub recorded_collision_segments: usize,
    /// Number of point-mass updates that used a feasible plan above solver tolerance.
    pub iteration_limit_steps: usize,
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
    /// Samples of the planned reference, including exact endpoints and leg joins.
    pub reference: Vec<Sample>,
    /// Simulated playback data including the initial state.
    pub trace: Vec<TracePoint>,
    /// Point-mass optimization log or rigid-body flight log.
    pub simulation: serde_json::Value,
    /// Sampled tracking, command and recorded clearance metrics.
    pub summary: ScenarioSummary,
    /// Diagnostic messages about the selected model or run.
    pub warnings: Vec<String>,
    /// Modeled physical parameters when using the rigid-body simulator.
    pub vehicle_parameters: Option<VehicleParameters>,
}

/// Invalid scenario input or a failure during planning, execution or serialization.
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
    /// Point-mass optimization or execution failed.
    #[error("point-mass control failed: {0}")]
    Control(#[from] ControlError),
    /// Rigid-body integration failed.
    #[error("vehicle simulation failed: {0}")]
    Vehicle(#[from] VehicleError),
    /// The raw execution data could not be encoded.
    #[error("could not serialize execution data: {0}")]
    Serialize(#[from] serde_json::Error),
}

/// Plans and executes one finite scenario against its declared model.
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
    let initial = State::new(
        position(std::array::from_fn(|i| {
            request.start[i] + request.initial_offset[i]
        }))?,
        velocity(request.initial_velocity)?,
        0.0,
    )?;
    if !world.is_segment_clear(initial.position(), initial.position(), 0.0)? {
        return Err(ScenarioError::Invalid(
            "initial state must start inside the airspace and outside solid buildings",
        ));
    }

    let wind = WindField::new(
        velocity(request.wind)?,
        request.shear,
        0.0,
        request.drag_rate,
        request.gust_bound,
        request.gust_period,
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
    let duration = trajectory.duration() + request.settling_time;
    if duration > MAX_DURATION {
        return Err(ScenarioError::Invalid(
            "planned duration including settling must be at most 120 seconds",
        ));
    }
    if trajectory.waypoints().len() > MAX_WAYPOINTS {
        return Err(ScenarioError::Invalid("route exceeds 256 waypoints"));
    }
    let mut times = sample_times(trajectory.duration(), request.timestep);
    times.extend(trajectory.legs().iter().map(|leg| leg.end_time));
    times.sort_unstable_by(f64::total_cmp);
    times.dedup();
    let reference = times
        .into_iter()
        .map(|time| trajectory.sample(time))
        .collect::<Result<Vec<_>, _>>()?;

    let mut warnings = Vec::new();
    let mut iteration_limit_steps = 0;
    let (trace, simulation, vehicle_parameters) = if request.controller == "vehicle" {
        let params = VehicleParameters::default();
        let state = VehicleState::hover(initial, &params)?;
        let settled = ExtendedReference {
            inner: trajectory,
            duration,
        };
        let flight = simulate_vehicle(&settled, state, &wind, &params, request.timestep)?;
        let trace = flight
            .iter()
            .map(|sample| vehicle_trace(sample, params.mass))
            .collect();
        warnings.push("The rigid-body model uses illustrative parameters. Rotor limits are modeled and the requested point-mass speed and acceleration caps serve as comparison thresholds.".to_owned());
        if flight
            .iter()
            .any(|sample| sample.saturated.into_iter().any(|motor| motor))
        {
            warnings.push(
                "At least one rotor thrust target reached its modeled constraint.".to_owned(),
            );
        }
        (trace, serde_json::to_value(&flight)?, Some(params))
    } else {
        let options = MpcOptions {
            timestep: request.timestep,
            horizon_steps: request.horizon_steps,
            settling_time: request.settling_time,
            mode: if request.controller == "tube" {
                MpcMode::Tube
            } else {
                MpcMode::Nominal
            },
            ..MpcOptions::default()
        };
        let run = simulate_mpc(trajectory, initial, limits, &wind, &options)?;
        iteration_limit_steps = run.diagnostics.iteration_limit_steps;
        if iteration_limit_steps > 0 {
            warnings.push(format!("{iteration_limit_steps} MPC updates used feasible plans above the optimizer tolerance."));
        }
        if run.diagnostics.speed_violations > 0 {
            warnings.push(format!("Wind pushed the nominal-controller plant above the speed cap at {} recorded endpoints.", run.diagnostics.speed_violations));
        }
        (mpc_trace(&run), serde_json::to_value(&run)?, None)
    };
    let summary = summarize(&trace, &world, request.clearance, iteration_limit_steps)?;
    if summary.recorded_collision_segments > 0 {
        warnings.push(format!("{} recorded trace segments intersect the building clearance volumes or leave the airspace.", summary.recorded_collision_segments));
    }
    if vehicle_parameters.is_some()
        && (summary.max_speed > limits.max_speed()
            || summary.max_command > limits.max_acceleration())
    {
        warnings.push("The rigid-body playback exceeds at least one requested point-mass comparison threshold.".to_owned());
    }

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
        trace,
        simulation,
        summary,
        warnings,
        vehicle_parameters,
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
            request.gust_bound,
            0.0,
            10.0,
            "gust_bound must be 0–10 m/s²",
        ),
        (
            request.gust_period,
            0.05,
            120.0,
            "gust_period must be 0.05–120 seconds",
        ),
        (
            request.timestep,
            0.02,
            2.0,
            "timestep must be 0.02–2 seconds",
        ),
        (
            request.settling_time,
            0.0,
            20.0,
            "settling_time must be 0–20 seconds",
        ),
    ] {
        if !(min..=max).contains(&value) {
            return Err(ScenarioError::Invalid(message));
        }
    }
    if !(4..=40).contains(&request.horizon_steps) {
        return Err(ScenarioError::Invalid("horizon_steps must be 4–40"));
    }
    if !matches!(request.controller.as_str(), "nominal" | "tube" | "vehicle") {
        return Err(ScenarioError::Invalid(
            "controller must be nominal, tube or vehicle",
        ));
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
        (
            request.initial_offset,
            25.0,
            "initial_offset components must be within ±25 m",
        ),
        (
            request.initial_velocity,
            25.0,
            "initial_velocity components must be within ±25 m/s",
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

struct ExtendedReference<'a> {
    inner: &'a dyn Reference,
    duration: f64,
}

impl Reference for ExtendedReference<'_> {
    fn duration(&self) -> f64 {
        self.duration
    }

    fn sample(&self, time: f64) -> Result<Sample, common::Error> {
        if !time.is_finite() || time < 0.0 || time > self.duration {
            return Err(common::Error::InvalidTime);
        }
        let terminal = self.inner.duration();
        let mut sample = self.inner.sample(time.min(terminal))?;
        if time > terminal {
            sample.state = sample.state.advance_to(time, Acceleration::ZERO)?;
            sample.acceleration = Acceleration::ZERO;
        }
        Ok(sample)
    }
}

impl TracePoint {
    fn new(state: State, reference: Sample, position_error: f64, command: [f64; 3]) -> Self {
        Self {
            time: state.time(),
            position: state.position().components(),
            velocity: state.velocity().components(),
            reference_position: reference.state.position().components(),
            position_error,
            command,
            attitude: None,
            rotor_thrusts: None,
        }
    }
}

fn mpc_trace(run: &MpcRun) -> Vec<TracePoint> {
    let initial_position = run.initial.position().components();
    let target = run.initial_reference.state.position().components();
    let error = norm(std::array::from_fn(|i| initial_position[i] - target[i]));
    let initial = TracePoint::new(run.initial, run.initial_reference, error, [0.0; 3]);
    std::iter::once(initial)
        .chain(run.steps.iter().map(|step| {
            TracePoint::new(
                step.state,
                step.reference,
                step.position_error,
                step.command.components(),
            )
        }))
        .collect()
}

fn vehicle_trace(sample: &FlightSample, mass: f64) -> TracePoint {
    let attitude = sample.state.attitude();
    let [w, x, y, z] = attitude;
    let acceleration = sample.motor_commands.iter().sum::<f64>() / mass;
    // Third column of the body-to-world rotation, times thrust per mass.
    let command = [
        2.0 * acceleration * (x * z + w * y),
        2.0 * acceleration * (y * z - w * x),
        acceleration * (1.0 - 2.0 * (x * x + y * y)) - GRAVITY,
    ];
    TracePoint {
        attitude: Some(attitude),
        rotor_thrusts: Some(sample.state.rotor_thrusts()),
        ..TracePoint::new(
            sample.state.translation(),
            sample.reference,
            sample.position_error,
            command,
        )
    }
}

fn summarize(
    trace: &[TracePoint],
    world: &World,
    clearance: f64,
    iteration_limit_steps: usize,
) -> Result<ScenarioSummary, ScenarioError> {
    let mut recorded_collision_segments = 0;
    for segment in trace.windows(2) {
        if !world.is_segment_clear(
            position(segment[0].position)?,
            position(segment[1].position)?,
            clearance,
        )? {
            recorded_collision_segments += 1;
        }
    }
    Ok(ScenarioSummary {
        final_position_error: trace.last().map_or(0.0, |sample| sample.position_error),
        position_rmse: (trace
            .iter()
            .map(|sample| sample.position_error.powi(2))
            .sum::<f64>()
            / trace.len() as f64)
            .sqrt(),
        max_speed: trace
            .iter()
            .map(|sample| norm(sample.velocity))
            .fold(0.0, f64::max),
        max_command: trace
            .iter()
            .map(|sample| norm(sample.command))
            .fold(0.0, f64::max),
        recorded_collision_segments,
        iteration_limit_steps,
    })
}
