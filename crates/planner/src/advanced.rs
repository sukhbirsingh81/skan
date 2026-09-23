//! Smooth reference time scaling and static three-dimensional route planning.
//!
//! The planner models a point moving through a fixed local Cartesian frame. Buildings
//! are closed axis-aligned boxes. Clearance expands each box along all three axes,
//! conservatively enclosing its Euclidean clearance region. Airspace bounds limit
//! the position of the center. The returned waypoints are fully stopped at each join.

use std::cmp::Ordering;
use std::collections::BinaryHeap;

use common::{Acceleration, Limits, Position, Reference, Sample, State, Velocity, WindField};
use serde::Serialize;
use thiserror::Error;

const MAX_BUILDINGS: usize = 4_096;
const MAX_CELLS: usize = 250_000;
const MAX_COLLISION_CHECKS: usize = 20_000_000;
const MAX_QUEUE_ENTRIES: usize = 1_000_000;
const PEAK_SPEED: f64 = 1.875;
const PEAK_ACCELERATION: f64 = 5.773_502_691_896_258; // 10 / sqrt(3), rounded upward.
const TIME_MARGIN: f64 = 1.0 + 64.0 * f64::EPSILON;
const SUBNORMAL_SCALE: f64 = (1_u64 << 54) as f64;

/// Why a smooth reference or a route could not be constructed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum RouteError {
    /// Validation failed for a shared quantity or a computed value.
    #[error(transparent)]
    Representation(#[from] common::Error),
    /// The named geometric input is inconsistent.
    #[error("invalid {0}")]
    InvalidGeometry(&'static str),
    /// The named search or motion option is inconsistent.
    #[error("invalid {0}")]
    InvalidOption(&'static str),
    /// The named endpoint is outside the airspace or intersects an inflated building.
    #[error("{0} is outside the airspace or blocked")]
    BlockedEndpoint(&'static str),
    /// The search exhausted the configured or hard resource limit.
    #[error("{0} budget exceeded")]
    BudgetExceeded(&'static str),
    /// The conservative model could not certify the commanded motion in the mean wind.
    #[error("could not certify motion under the mean wind limits")]
    WindInfeasible,
    /// The available grid and endpoint connections have no collision-free feasible path.
    #[error("no feasible route at the requested grid resolution")]
    NoRoute,
}

/// An inclusive, finite airspace box in local coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Bounds {
    min: Position,
    max: Position,
}

impl Bounds {
    /// Constructs an airspace with a strictly positive, representable span on each axis.
    pub fn new(min: Position, max: Position) -> Result<Self, RouteError> {
        for (lo, hi) in min.components().into_iter().zip(max.components()) {
            if lo >= hi || !(hi - lo).is_finite() {
                return Err(RouteError::InvalidGeometry("box bounds"));
            }
        }
        Ok(Self { min, max })
    }

    /// Lower corner in metres.
    pub fn min(self) -> Position {
        self.min
    }

    /// Upper corner in metres.
    pub fn max(self) -> Position {
        self.max
    }

    /// Whether a point belongs to this inclusive box.
    pub fn contains(self, position: Position) -> bool {
        let min = self.min.components();
        let max = self.max.components();
        position
            .components()
            .into_iter()
            .enumerate()
            .all(|(axis, p)| p >= min[axis] && p <= max[axis])
    }
}

/// A solid, closed, axis-aligned building box.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Building {
    bounds: Bounds,
}

impl Building {
    /// Creates a building with finite, positive spans in metres on all three axes.
    pub fn new(min: Position, max: Position) -> Result<Self, RouteError> {
        Ok(Self {
            bounds: Bounds::new(min, max)?,
        })
    }

    /// The extent of this solid building.
    pub fn bounds(self) -> Bounds {
        self.bounds
    }
}

/// Row-major occupied heights above the bottom of a world.
/// Each positive entry represents a solid vertical column. Zero entries are empty.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HeightMap {
    columns: usize,
    rows: usize,
    heights: Vec<f64>,
}

impl HeightMap {
    /// Creates a rectangular height map with row index increasing in positive y.
    pub fn new(columns: usize, rows: usize, heights: Vec<f64>) -> Result<Self, RouteError> {
        if columns == 0 || rows == 0 || columns.checked_mul(rows) != Some(heights.len()) {
            return Err(RouteError::InvalidGeometry("height map dimensions"));
        }
        if heights.len() > MAX_BUILDINGS {
            return Err(RouteError::BudgetExceeded("height map cells"));
        }
        if heights
            .iter()
            .any(|height| !height.is_finite() || *height < 0.0)
        {
            return Err(RouteError::InvalidGeometry("height map values"));
        }
        Ok(Self {
            columns,
            rows,
            heights,
        })
    }
}

/// Static airspace and solid buildings in a shared frame.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct World {
    bounds: Bounds,
    buildings: Vec<Building>,
}

impl World {
    /// Creates an airspace with all buildings contained in its bounds.
    pub fn new(bounds: Bounds, buildings: Vec<Building>) -> Result<Self, RouteError> {
        if buildings.len() > MAX_BUILDINGS {
            return Err(RouteError::BudgetExceeded("buildings"));
        }
        if buildings.iter().any(|building| {
            !bounds.contains(building.bounds.min) || !bounds.contains(building.bounds.max)
        }) {
            return Err(RouteError::InvalidGeometry("building outside the airspace"));
        }
        Ok(Self { bounds, buildings })
    }

    /// Converts equal-sized height-map cells spanning the full x-y extent into building boxes.
    pub fn from_heightmap(bounds: Bounds, map: HeightMap) -> Result<Self, RouteError> {
        let [min_x, min_y, min_z] = bounds.min.components();
        let [max_x, max_y, max_z] = bounds.max.components();
        let mut buildings = Vec::new();
        for (index, height) in map.heights.into_iter().enumerate() {
            if height == 0.0 {
                continue;
            }
            if height > max_z - min_z {
                return Err(RouteError::InvalidGeometry("height above the airspace"));
            }
            let column = index % map.columns;
            let row = index / map.columns;
            let lower = Position::new(
                division(min_x, max_x, column, map.columns),
                division(min_y, max_y, row, map.rows),
                min_z,
            )?;
            let upper = Position::new(
                division(min_x, max_x, column + 1, map.columns),
                division(min_y, max_y, row + 1, map.rows),
                (min_z + height).min(max_z),
            )?;
            buildings.push(Building::new(lower, upper)?);
        }
        Self::new(bounds, buildings)
    }

    /// The inclusive airspace for the point mass.
    pub fn bounds(&self) -> Bounds {
        self.bounds
    }

    /// Solid building boxes before clearance inflation.
    pub fn buildings(&self) -> &[Building] {
        &self.buildings
    }

    /// Checks the whole line segment, including both endpoints, against the static map.
    pub fn is_segment_clear(
        &self,
        start: Position,
        goal: Position,
        clearance: f64,
    ) -> Result<bool, RouteError> {
        CollisionQuery::new(self, clearance, MAX_COLLISION_CHECKS)?.clear(start, goal)
    }
}

fn division(min: f64, max: f64, index: usize, parts: usize) -> f64 {
    if index == parts {
        return max;
    }
    (max - min).mul_add(index as f64 / parts as f64, min)
}

struct CollisionQuery {
    world: Bounds,
    buildings: Vec<Bounds>,
    checks: usize,
    limit: usize,
}

impl CollisionQuery {
    fn new(world: &World, clearance: f64, limit: usize) -> Result<Self, RouteError> {
        if !clearance.is_finite() || clearance < 0.0 {
            return Err(RouteError::InvalidOption("clearance"));
        }
        let world_min = world.bounds.min.components();
        let world_max = world.bounds.max.components();
        let buildings = world
            .buildings
            .iter()
            .map(|building| {
                let low = building.bounds.min.components();
                let high = building.bounds.max.components();
                let [x0, y0, z0] = std::array::from_fn(|axis| {
                    (low[axis] - clearance).next_down().max(world_min[axis])
                });
                let [x1, y1, z1] = std::array::from_fn(|axis| {
                    (high[axis] + clearance).next_up().min(world_max[axis])
                });
                Ok(Bounds {
                    min: Position::new(x0, y0, z0)?,
                    max: Position::new(x1, y1, z1)?,
                })
            })
            .collect::<Result<_, RouteError>>()?;
        Ok(Self {
            world: world.bounds,
            buildings,
            checks: 0,
            limit,
        })
    }

    fn clear(&mut self, start: Position, goal: Position) -> Result<bool, RouteError> {
        if !self.world.contains(start) || !self.world.contains(goal) {
            return Ok(false);
        }
        for building in &self.buildings {
            if self.checks == self.limit {
                return Err(RouteError::BudgetExceeded("collision checks"));
            }
            self.checks += 1;
            if intersects(*building, start, goal) {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

// Clip the segment parameter interval against each of the six box planes. The
// coordinate clipping avoids subtracting an arbitrarily distant box coordinate.
// Outward rounding preserves closed contacts when divisions round differently.
fn intersects(bounds: Bounds, start: Position, goal: Position) -> bool {
    let mut enter = 0.0_f64;
    let mut exit = 1.0_f64;
    let min = bounds.min.components();
    let max = bounds.max.components();
    let a = start.components();
    let b = goal.components();
    for axis in 0..3 {
        let lo = a[axis].min(b[axis]).max(min[axis]);
        let hi = a[axis].max(b[axis]).min(max[axis]);
        if lo > hi {
            return false;
        }
        let span = (b[axis] - a[axis]).abs();
        if span != 0.0 {
            let (near, far) = if b[axis] > a[axis] {
                (lo - a[axis], hi - a[axis])
            } else {
                (a[axis] - hi, a[axis] - lo)
            };
            let lower = (near.next_down().max(0.0) / span.next_up()).next_down();
            let upper = (far.next_up() / span.next_down()).next_up();
            enter = enter.max(lower);
            exit = exit.min(upper);
            if enter > exit {
                return false;
            }
        }
    }
    true
}

/// A straight leg with a quintic, rest-to-rest schedule.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SmoothLeg {
    /// Start position in metres.
    pub start: Position,
    /// End position in metres.
    pub goal: Position,
    /// Absolute time at the beginning of the leg in seconds.
    pub start_time: f64,
    /// Absolute time at the end of the leg in seconds.
    pub end_time: f64,
}

/// A continuous reference in position, velocity, and acceleration.
/// Jerk may change at leg joins. An empty leg list denotes a stationary reference.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SmoothTrajectory {
    waypoints: Vec<Position>,
    legs: Vec<SmoothLeg>,
}

impl SmoothTrajectory {
    /// Consecutive distinct positions connected by the reference.
    pub fn waypoints(&self) -> &[Position] {
        &self.waypoints
    }

    /// The ordered straight-line legs and their absolute switch times.
    pub fn legs(&self) -> &[SmoothLeg] {
        &self.legs
    }

    /// Total elapsed time in seconds.
    pub fn duration(&self) -> f64 {
        self.legs.last().map_or(0.0, |leg| leg.end_time)
    }

    /// Evaluates the analytic reference at an elapsed time within its closed interval.
    pub fn sample(&self, time: f64) -> Result<Sample, common::Error> {
        if !time.is_finite() || time < 0.0 || time > self.duration() {
            return Err(common::Error::InvalidTime);
        }
        let index = self.legs.partition_point(|leg| leg.end_time <= time);
        let stopped = |position| {
            Ok(Sample {
                state: State::new(position, Velocity::ZERO, time)?,
                acceleration: Acceleration::ZERO,
            })
        };
        let Some(leg) = self.legs.get(index) else {
            return stopped(self.waypoints[index]);
        };
        if time == leg.start_time {
            return stopped(leg.start);
        }
        let duration = leg.end_time - leg.start_time;
        let u = (time - leg.start_time) / duration;
        let first_half = u <= 0.5;
        let tau = u.min(1.0 - u);
        let progress = tau.powi(3) * (10.0 + tau * (-15.0 + 6.0 * tau));
        let speed = 30.0 * (u * (1.0 - u)).powi(2);
        let acceleration = 60.0 * u * (1.0 - u) * (1.0 - 2.0 * u);
        let a = leg.start.components();
        let b = leg.goal.components();
        let mut position = [0.0; 3];
        let mut velocity = [0.0; 3];
        let mut accel = [0.0; 3];
        for axis in 0..3 {
            let delta = b[axis] - a[axis];
            let p = if first_half {
                delta.mul_add(progress, a[axis])
            } else {
                (-delta).mul_add(progress, b[axis])
            };
            position[axis] = p.clamp(a[axis].min(b[axis]), a[axis].max(b[axis]));
            velocity[axis] = first_derivative(delta, duration, speed);
            accel[axis] = second_derivative(delta, duration, acceleration);
        }
        let [x, y, z] = position;
        let [vx, vy, vz] = velocity;
        let [ax, ay, az] = accel;
        Ok(Sample {
            state: State::new(Position::new(x, y, z)?, Velocity::new(vx, vy, vz)?, time)?,
            acceleration: Acceleration::new(ax, ay, az)?,
        })
    }
}

fn first_derivative(displacement: f64, duration: f64, shape: f64) -> f64 {
    let rate = displacement / duration;
    if rate.abs() < f64::MIN_POSITIVE && shape.abs() > 1.0 {
        // Keep precision until the shape factor has been applied.
        (((displacement * SUBNORMAL_SCALE) / duration) * shape) / SUBNORMAL_SCALE
    } else {
        rate * shape
    }
}

fn second_derivative(displacement: f64, duration: f64, shape: f64) -> f64 {
    let shape_rate = shape / duration;
    if shape_rate.is_finite() && shape_rate.abs() >= f64::MIN_POSITIVE {
        first_derivative(displacement, duration, shape_rate)
    } else {
        first_derivative(displacement, duration, shape) / duration
    }
}

impl Reference for SmoothTrajectory {
    fn duration(&self) -> f64 {
        self.duration()
    }

    fn sample(&self, time: f64) -> Result<Sample, common::Error> {
        self.sample(time)
    }
}

/// Creates a smooth geometric reference through one or more Cartesian waypoints.
/// Consecutive duplicate points collapse into a single stop. The analytic speed and
/// acceleration extrema are used to choose each leg duration.
pub fn plan_smooth(waypoints: &[Position], limits: Limits) -> Result<SmoothTrajectory, RouteError> {
    if waypoints.len() > MAX_CELLS + 2 {
        return Err(RouteError::BudgetExceeded("waypoints"));
    }
    let (trajectory, _) = build_trajectory(waypoints, limits, None)?;
    Ok(trajectory)
}

/// Duration of a calm-air, rest-to-rest quintic leg between two positions.
/// Zero when the positions coincide.
pub fn rest_to_rest_duration(
    start: Position,
    goal: Position,
    limits: Limits,
) -> Result<f64, RouteError> {
    Motion::new(start, goal, None)?.base_duration(limits)
}

/// Optional limits on nominal flight through the mean wind field.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct WindConstraints {
    /// Affine mean wind and linear-drag model from the common crate.
    pub field: WindField,
    /// Available Euclidean command acceleration after gravity compensation, in m/s².
    pub max_command_acceleration: f64,
    /// Optional Euclidean speed relative to the mean air, in m/s.
    pub max_airspeed: Option<f64>,
}

impl WindConstraints {
    fn validate(self) -> Result<(), RouteError> {
        if !self.max_command_acceleration.is_finite() || self.max_command_acceleration <= 0.0 {
            return Err(RouteError::InvalidOption("maximum command acceleration"));
        }
        if self
            .max_airspeed
            .is_some_and(|cap| !cap.is_finite() || cap <= 0.0)
        {
            return Err(RouteError::InvalidOption("maximum airspeed"));
        }
        Ok(())
    }
}

/// Resolution, clearance, search budgets, and optional wind limits.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RouteOptions {
    /// Maximum grid cell width, in metres, applied along each axis.
    pub cell_size: f64,
    /// Expansion of each building face, in metres.
    pub clearance: f64,
    /// Maximum total number of grid cells, including blocked cells.
    pub max_cells: usize,
    /// Maximum number of graph expansions.
    pub max_expansions: usize,
    /// Maximum number of segment-box overlap tests.
    pub max_collision_checks: usize,
    /// Optional mean-wind feasibility and edge timing model.
    pub wind: Option<WindConstraints>,
}

impl Default for RouteOptions {
    fn default() -> Self {
        Self {
            cell_size: 2.0,
            clearance: 0.0,
            max_cells: MAX_CELLS,
            max_expansions: 50_000,
            max_collision_checks: 2_000_000,
            wind: None,
        }
    }
}

impl RouteOptions {
    fn validate(self) -> Result<(), RouteError> {
        if !self.cell_size.is_finite() || self.cell_size <= 0.0 {
            return Err(RouteError::InvalidOption("grid cell size"));
        }
        for (value, limit, name) in [
            (self.max_cells, MAX_CELLS, "grid cells"),
            (self.max_expansions, MAX_CELLS, "search expansions"),
            (
                self.max_collision_checks,
                MAX_COLLISION_CHECKS,
                "collision checks",
            ),
        ] {
            if value == 0 || value > limit {
                return Err(RouteError::InvalidOption(name));
            }
        }
        if let Some(wind) = self.wind {
            wind.validate()?;
        }
        Ok(())
    }
}

/// Timing, modeled limits and work consumed by a successful route search.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct RouteMetadata {
    /// Sum of straight leg lengths in metres.
    pub distance: f64,
    /// Total time in seconds.
    pub duration: f64,
    /// Count of grid cells after subdivision. Zero for a direct fast path.
    pub grid_cells: usize,
    /// Number of expanded graph nodes.
    pub expanded_nodes: usize,
    /// Number of continuous segment-box overlap checks.
    pub collision_checks: usize,
    /// Analytic peak ground speed across the trajectory in m/s.
    pub peak_ground_speed: f64,
    /// Analytic peak net acceleration across the trajectory in m/s².
    pub peak_net_acceleration: f64,
    /// Upper bound on peak airspeed in the mean wind in m/s, when modeled.
    pub peak_mean_airspeed_bound: Option<f64>,
    /// Upper bound on peak command acceleration in the mean wind in m/s², when modeled.
    pub peak_mean_command_acceleration_bound: Option<f64>,
}

/// A collision-checked reference and its nominal planning metrics.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Route {
    /// Reference constructed from the collision-checked path.
    pub trajectory: SmoothTrajectory,
    /// Nominal motion and search metrics.
    pub metadata: RouteMetadata,
}

#[derive(Default)]
struct MotionMetrics {
    distance: f64,
    speed: f64,
    acceleration: f64,
    airspeed: Option<f64>,
    command_acceleration: Option<f64>,
}

impl MotionMetrics {
    fn accumulate(&mut self, leg: Self) -> Result<(), RouteError> {
        self.distance += leg.distance;
        if !self.distance.is_finite() {
            return Err(common::Error::NonFinite("route distance").into());
        }
        self.speed = self.speed.max(leg.speed);
        self.acceleration = self.acceleration.max(leg.acceleration);
        if let Some(airspeed) = leg.airspeed {
            self.airspeed = Some(self.airspeed.map_or(airspeed, |peak| peak.max(airspeed)));
        }
        if let Some(acceleration) = leg.command_acceleration {
            self.command_acceleration = Some(
                self.command_acceleration
                    .map_or(acceleration, |peak| peak.max(acceleration)),
            );
        }
        Ok(())
    }
}

struct Motion {
    distance: f64,
    distance_bound: f64,
    direction: [f64; 3],
    wind: Option<EdgeWind>,
}

struct EdgeWind {
    endpoints: [[f64; 3]; 2],
    rest_airspeed: f64,
    rest_command: f64,
    constraints: WindConstraints,
}

impl Motion {
    fn new(
        start: Position,
        goal: Position,
        wind: Option<WindConstraints>,
    ) -> Result<Self, RouteError> {
        let a = start.components();
        let b = goal.components();
        let delta = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let distance = Position::new(delta[0], delta[1], delta[2])?.norm()?;
        let (distance_bound, direction) = match distance {
            0.0 => (0.0, [0.0; 3]),
            d if d < f64::MIN_POSITIVE => {
                // The subnormal norm may round down by a large fraction of its
                // value. Use an upper bound for timing and normalize before rounding.
                let [x, y, z] = delta.map(|component| component / d);
                let norm = x.hypot(y).hypot(z);
                (d.next_up(), [x / norm, y / norm, z / norm])
            }
            d => (d, delta.map(|component| component / d)),
        };
        let wind = match wind {
            Some(constraints) => {
                let endpoints =
                    [start, goal].map(|position| constraints.field.velocity(position, 0.0));
                let [start_wind, goal_wind] = endpoints;
                let (start_wind, goal_wind) = (start_wind?, goal_wind?);
                let rest_airspeed = start_wind.norm()?.max(goal_wind.norm()?);
                let rest_command = constraints.field.drag_rate() * rest_airspeed;
                Some(EdgeWind {
                    endpoints: [start_wind.components(), goal_wind.components()],
                    rest_airspeed,
                    rest_command,
                    constraints,
                })
            }
            None => None,
        };
        Ok(Self {
            distance,
            distance_bound,
            direction,
            wind,
        })
    }

    fn metrics(&self, duration: f64) -> MotionMetrics {
        let (speed, acceleration) = if self.distance == 0.0 {
            (0.0, 0.0)
        } else {
            let round_small_peak = |value: f64| {
                if value < f64::MIN_POSITIVE {
                    value.next_up()
                } else {
                    value
                }
            };
            (
                round_small_peak(first_derivative(self.distance_bound, duration, PEAK_SPEED)),
                round_small_peak(second_derivative(
                    self.distance_bound,
                    duration,
                    PEAK_ACCELERATION,
                )),
            )
        };
        let mut metrics = MotionMetrics {
            distance: self.distance,
            speed,
            acceleration,
            ..Default::default()
        };
        if let Some(wind) = &self.wind {
            // Wind is affine in path progress, while ground speed lies in [0, speed].
            // The norm of relative velocity is convex across this rectangle, so
            // checking its four corners bounds airspeed throughout the leg.
            let mut airspeed = wind.rest_airspeed;
            for [wx, wy, wz] in wind.endpoints {
                let [x, y, z] = self.direction;
                let relative_speed = x
                    .mul_add(speed, -wx)
                    .hypot(y.mul_add(speed, -wy))
                    .hypot(z.mul_add(speed, -wz));
                airspeed = airspeed.max(relative_speed);
            }
            metrics.airspeed = Some(airspeed);
            // The triangle inequality bounds the sum of the desired net
            // acceleration and the command needed to cancel mean drag.
            let drag_rate = wind.constraints.field.drag_rate();
            metrics.command_acceleration = Some(drag_rate.mul_add(airspeed, acceleration));
            if drag_rate == 0.0 {
                metrics.command_acceleration = Some(acceleration);
            }
        }
        metrics
    }

    fn base_duration(&self, limits: Limits) -> Result<f64, RouteError> {
        if self.distance == 0.0 {
            return Ok(0.0);
        }
        // Leave room for component rounding when a subnormal limit has only a
        // few representable magnitudes below it.
        let speed_margin = if limits.max_speed() < f64::MIN_POSITIVE {
            2.0
        } else {
            1.0
        };
        let acceleration_margin = if limits.max_acceleration() < f64::MIN_POSITIVE {
            2.0
        } else {
            1.0
        };
        let seconds_for_speed =
            (self.distance_bound / limits.max_speed()) * (PEAK_SPEED * speed_margin);
        let seconds_for_acceleration = (self.distance_bound.sqrt()
            / limits.max_acceleration().sqrt())
            * (PEAK_ACCELERATION * acceleration_margin).sqrt();
        let duration = seconds_for_speed.max(seconds_for_acceleration) * TIME_MARGIN;
        if !duration.is_finite() {
            return Err(common::Error::NonFinite("smooth leg duration").into());
        }
        let metrics = self.metrics(duration);
        if duration <= 0.0
            || metrics.speed > limits.max_speed()
            || metrics.acceleration > limits.max_acceleration()
        {
            return Err(common::Error::InvalidSchedule.into());
        }
        Ok(duration)
    }

    fn duration(&self, limits: Limits) -> Result<f64, RouteError> {
        let base = self.base_duration(limits)?;
        let Some(wind) = &self.wind else {
            return Ok(base);
        };
        if wind
            .constraints
            .max_airspeed
            .is_some_and(|cap| wind.rest_airspeed > cap)
            || wind.rest_command > wind.constraints.max_command_acceleration
        {
            return Err(RouteError::WindInfeasible);
        }
        if self.distance > 0.0 && wind.rest_command >= wind.constraints.max_command_acceleration {
            return Err(RouteError::WindInfeasible);
        }
        if self.distance > 0.0
            && let Some(cap) = wind.constraints.max_airspeed
        {
            for [x, y, z] in wind.endpoints {
                let [dx, dy, dz] = self.direction;
                let along = dx.mul_add(x, dy.mul_add(y, dz * z));
                if x.hypot(y).hypot(z) == cap && along <= 0.0 {
                    return Err(RouteError::WindInfeasible);
                }
            }
        }
        let fits = |duration| {
            let metrics = self.metrics(duration);
            let airspeed = metrics.airspeed.expect("wind metrics are present");
            airspeed.is_finite()
                && wind
                    .constraints
                    .max_airspeed
                    .is_none_or(|cap| airspeed <= cap)
                && metrics
                    .command_acceleration
                    .expect("wind metrics are present")
                    <= wind.constraints.max_command_acceleration
        };
        if fits(base) {
            return Ok(base);
        }
        // For increasing duration, the ground-speed interval shrinks and net
        // acceleration falls. Positive finite floats have ordered bit patterns,
        // so this search converges in at most 63 evaluations over any time scale.
        let mut lower = base.to_bits();
        let mut upper = (f64::MAX / TIME_MARGIN).to_bits();
        if lower >= upper || !fits(f64::from_bits(upper)) {
            return Err(RouteError::WindInfeasible);
        }
        while upper - lower > 1 {
            let middle = lower + (upper - lower) / 2;
            if fits(f64::from_bits(middle)) {
                upper = middle;
            } else {
                lower = middle;
            }
        }
        let duration = f64::from_bits(upper) * TIME_MARGIN;
        if !duration.is_finite() || !fits(duration) {
            return Err(RouteError::WindInfeasible);
        }
        Ok(duration)
    }
}

fn build_trajectory(
    waypoints: &[Position],
    limits: Limits,
    wind: Option<WindConstraints>,
) -> Result<(SmoothTrajectory, MotionMetrics), RouteError> {
    let start = *waypoints
        .first()
        .ok_or(RouteError::InvalidGeometry("empty waypoint list"))?;
    let mut trajectory = SmoothTrajectory {
        waypoints: vec![start],
        legs: Vec::new(),
    };
    let mut metrics = Motion::new(start, start, wind)?.metrics(0.0);
    let mut start = start;
    let mut start_time = 0.0;
    for &goal in &waypoints[1..] {
        if start == goal {
            continue;
        }
        let motion = Motion::new(start, goal, wind)?;
        let duration = motion.duration(limits)?;
        let mut end_time = start_time + duration;
        if end_time - start_time < duration {
            end_time = end_time.next_up();
        }
        if !end_time.is_finite() || end_time <= start_time {
            return Err(common::Error::InvalidSchedule.into());
        }
        trajectory.waypoints.push(goal);
        trajectory.legs.push(SmoothLeg {
            start,
            goal,
            start_time,
            end_time,
        });
        metrics.accumulate(motion.metrics(end_time - start_time))?;
        start_time = end_time;
        start = goal;
    }
    Ok((trajectory, metrics))
}

struct Grid {
    bounds: Bounds,
    counts: [usize; 3],
    len: usize,
}

impl Grid {
    fn new(bounds: Bounds, cell_size: f64, max_cells: usize) -> Result<Self, RouteError> {
        let min = bounds.min.components();
        let max = bounds.max.components();
        let mut counts = [1; 3];
        let mut len = 1;
        for axis in 0..3 {
            let span = max[axis] - min[axis];
            let count = (span / cell_size).ceil().max(1.0);
            if count > (max_cells / len) as f64 {
                return Err(RouteError::BudgetExceeded("grid cells"));
            }
            let count = count as usize;
            counts[axis] = count;
            len *= count;
            let largest = max[axis].abs().max(min[axis].abs());
            let spacing = largest - largest.next_down();
            if span / count as f64 <= 2.0 * spacing {
                return Err(RouteError::InvalidGeometry(
                    "unrepresentable grid cell centers",
                ));
            }
        }
        Ok(Self {
            bounds,
            counts,
            len,
        })
    }

    fn index(&self, [x, y, z]: [usize; 3]) -> usize {
        (z * self.counts[1] + y) * self.counts[0] + x
    }

    fn coordinates(&self, index: usize) -> [usize; 3] {
        let [nx, ny, _] = self.counts;
        [index % nx, (index / nx) % ny, (index / nx) / ny]
    }

    fn containing(&self, position: Position) -> [usize; 3] {
        let min = self.bounds.min.components();
        let max = self.bounds.max.components();
        let p = position.components();
        std::array::from_fn(|axis| {
            let progress = (p[axis] - min[axis]) / (max[axis] - min[axis]);
            ((progress * self.counts[axis] as f64) as usize).min(self.counts[axis] - 1)
        })
    }

    fn position(&self, index: usize) -> Result<Position, common::Error> {
        let min = self.bounds.min.components();
        let max = self.bounds.max.components();
        let coordinate = self.coordinates(index);
        let [x, y, z] = std::array::from_fn(|axis| {
            let fraction = (coordinate[axis] as f64 + 0.5) / self.counts[axis] as f64;
            (max[axis] - min[axis])
                .mul_add(fraction, min[axis])
                .clamp(min[axis], max[axis])
        });
        Position::new(x, y, z)
    }

    fn nearby(&self, [x, y, z]: [usize; 3]) -> impl Iterator<Item = usize> + '_ {
        let [nx, ny, nz] = self.counts;
        let xx = x.saturating_sub(1)..=(x + 1).min(nx - 1);
        let yy = y.saturating_sub(1)..=(y + 1).min(ny - 1);
        let zz = z.saturating_sub(1)..=(z + 1).min(nz - 1);
        zz.flat_map(move |k| {
            let xx = xx.clone();
            yy.clone()
                .flat_map(move |j| xx.clone().map(move |i| self.index([i, j, k])))
        })
    }
}

#[derive(Clone, Copy)]
struct QueueEntry {
    index: usize,
    elapsed: f64,
    estimated: f64,
}

impl PartialEq for QueueEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for QueueEntry {}

impl PartialOrd for QueueEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for QueueEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Reverse the ordering for the max-heap and use the index as a stable tie break.
        other
            .estimated
            .total_cmp(&self.estimated)
            .then_with(|| self.elapsed.total_cmp(&other.elapsed))
            .then_with(|| other.index.cmp(&self.index))
    }
}

/// Plans an obstacle-checked, time-scaled path between in-bounds Cartesian positions.
///
/// The route uses a direct leg when it attains the no-wind timing bound. Otherwise it
/// searches the grid cell centers and their 26 neighbors with A*. The start can join its
/// own cell and adjacent cells. The goal can be reached by a clear, feasible straight
/// leg from any expanded node. Each edge cost is the duration of its rest-to-rest
/// transition, including any extra time required by the optional wind constraints.
/// An obstacle-free segment makes the whole quintic leg obstacle-free because the
/// time scaling advances monotonically along that segment.
///
/// Wind certification uses the affine mean field and linear drag. It bounds airspeed
/// and the magnitude of net reference acceleration plus the command to cancel mean drag.
/// Gusts and tracking error are outside the nominal certificate.
pub fn plan_route(
    world: &World,
    start: Position,
    goal: Position,
    limits: Limits,
    options: RouteOptions,
) -> Result<Route, RouteError> {
    options.validate()?;
    let mut collision =
        CollisionQuery::new(world, options.clearance, options.max_collision_checks)?;
    for (endpoint, label) in [(start, "start"), (goal, "goal")] {
        if !collision.clear(endpoint, endpoint)? {
            return Err(RouteError::BlockedEndpoint(label));
        }
        Motion::new(endpoint, endpoint, options.wind)?.duration(limits)?;
    }
    let mut direct_duration = None;
    if start == goal || collision.clear(start, goal)? {
        let direct = Motion::new(start, goal, options.wind)?;
        match direct.duration(limits) {
            Ok(duration) if duration == direct.base_duration(limits)? => {
                return finish_route(&[start, goal], limits, options.wind, 0, 0, collision.checks);
            }
            Ok(duration) => direct_duration = Some(duration),
            Err(RouteError::WindInfeasible) => {}
            Err(error) => return Err(error),
        }
    }
    let grid = Grid::new(world.bounds, options.cell_size, options.max_cells)?;
    let search = Search {
        start,
        goal,
        limits,
        options,
        grid: &grid,
        collision: &mut collision,
    };
    let (waypoints, expanded_nodes) = search.find_path(direct_duration)?;
    finish_route(
        &waypoints,
        limits,
        options.wind,
        grid.len,
        expanded_nodes,
        collision.checks,
    )
}

fn finish_route(
    waypoints: &[Position],
    limits: Limits,
    wind: Option<WindConstraints>,
    grid_cells: usize,
    expanded_nodes: usize,
    collision_checks: usize,
) -> Result<Route, RouteError> {
    let (trajectory, metrics) = build_trajectory(waypoints, limits, wind)?;
    Ok(Route {
        metadata: RouteMetadata {
            distance: metrics.distance,
            duration: trajectory.duration(),
            grid_cells,
            expanded_nodes,
            collision_checks,
            peak_ground_speed: metrics.speed,
            peak_net_acceleration: metrics.acceleration,
            peak_mean_airspeed_bound: metrics.airspeed,
            peak_mean_command_acceleration_bound: metrics.command_acceleration,
        },
        trajectory,
    })
}

struct Search<'a> {
    start: Position,
    goal: Position,
    limits: Limits,
    options: RouteOptions,
    grid: &'a Grid,
    collision: &'a mut CollisionQuery,
}

impl Search<'_> {
    fn find_path(self, direct_duration: Option<f64>) -> Result<(Vec<Position>, usize), RouteError> {
        let grid = self.grid;
        let start_index = grid.len;
        let goal_index = start_index + 1;
        let mut elapsed = vec![f64::INFINITY; grid.len + 2];
        let mut parent = vec![None; grid.len + 2];
        let mut queue = BinaryHeap::new();
        elapsed[start_index] = 0.0;
        queue.push(QueueEntry {
            index: start_index,
            elapsed: 0.0,
            estimated: self.heuristic(self.start)?,
        });
        if let Some(duration) = direct_duration {
            elapsed[goal_index] = duration;
            parent[goal_index] = Some(start_index);
            queue.push(QueueEntry {
                index: goal_index,
                elapsed: duration,
                estimated: duration,
            });
        }
        let mut expanded = 0;
        while let Some(current) = queue.pop() {
            if current.elapsed > elapsed[current.index] {
                continue;
            }
            if current.index == goal_index {
                return Ok((
                    self.reconstruct(&parent, start_index, goal_index)?,
                    expanded,
                ));
            }
            if expanded == self.options.max_expansions {
                return Err(RouteError::BudgetExceeded("search expansions"));
            }
            expanded += 1;
            let from_start = current.index == start_index;
            let (position, coordinates) = if from_start {
                (self.start, grid.containing(self.start))
            } else {
                (
                    grid.position(current.index)?,
                    grid.coordinates(current.index),
                )
            };
            let goal_neighbor = (!from_start).then_some(goal_index);
            let neighbors = goal_neighbor.into_iter().chain(grid.nearby(coordinates));
            for next in neighbors {
                if next == current.index || parent[current.index] == Some(next) {
                    continue;
                }
                let next_position = if next == goal_index {
                    self.goal
                } else {
                    grid.position(next)?
                };
                let motion = Motion::new(position, next_position, None)?;
                let least_time = motion.base_duration(self.limits)?;
                if current.elapsed + least_time >= elapsed[next]
                    || !self.collision.clear(position, next_position)?
                {
                    continue;
                }
                let travel_time = if self.options.wind.is_some() {
                    match Motion::new(position, next_position, self.options.wind)?
                        .duration(self.limits)
                    {
                        Ok(duration) => duration,
                        Err(RouteError::WindInfeasible) => continue,
                        Err(error) => return Err(error),
                    }
                } else {
                    least_time
                };
                let time = current.elapsed + travel_time;
                if time >= elapsed[next] {
                    continue;
                }
                let estimated = time + self.heuristic(next_position)?;
                if estimated > elapsed[goal_index] {
                    continue;
                }
                if queue.len() == MAX_QUEUE_ENTRIES {
                    return Err(RouteError::BudgetExceeded("open set entries"));
                }
                elapsed[next] = time;
                parent[next] = Some(current.index);
                queue.push(QueueEntry {
                    index: next,
                    elapsed: time,
                    estimated,
                });
            }
        }
        Err(RouteError::NoRoute)
    }

    fn heuristic(&self, from: Position) -> Result<f64, RouteError> {
        let distance = Motion::new(from, self.goal, None)?.distance;
        // The ground-speed cap applies on every edge, irrespective of wind. The
        // straight-line distance is a lower bound on remaining path length.
        Ok(distance / self.limits.max_speed())
    }

    fn reconstruct(
        &self,
        parent: &[Option<usize>],
        start_index: usize,
        goal_index: usize,
    ) -> Result<Vec<Position>, common::Error> {
        let mut path = vec![self.goal];
        let mut current = goal_index;
        while let Some(previous) = parent[current] {
            if previous == start_index {
                path.push(self.start);
                path.reverse();
                return Ok(path);
            }
            path.push(self.grid.position(previous)?);
            current = previous;
        }
        Err(common::Error::InvalidSchedule)
    }
}

#[cfg(test)]
#[path = "advanced_tests.rs"]
mod tests;
