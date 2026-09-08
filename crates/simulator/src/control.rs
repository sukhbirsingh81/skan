//! Receding-horizon point-mass control in the local Cartesian frame.

use common::{Acceleration, Limits, Reference, Sample, State, WindField};
use serde::Serialize;
use thiserror::Error;

const MAX_HORIZON: usize = 64;
const MAX_ITERATIONS: usize = 500;
const MAX_STEPS: usize = 50_000;
const MAX_SOLVER_WORK: usize = 300_000_000;
const ROUNDOFF: f64 = 256.0 * f64::EPSILON;

type Vector = [f64; 3];
const ZERO: Vector = [0.0; 3];

/// Tracking controller and disturbance model used for the nominal prediction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum MpcMode {
    /// Replan from the measured state using a disturbance-free prediction.
    Nominal,
    /// Replan from an independent nominal state with a bounded feedback tube
    /// and cancel known mean drag at each simulation step.
    Tube,
}

/// Configuration for constrained MPC.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct MpcOptions {
    /// Maximum interval between control updates in seconds.
    pub timestep: f64,
    /// Number of constant-acceleration intervals in each prediction.
    pub horizon_steps: usize,
    /// Maximum optimization iterations per control update.
    pub max_iterations: usize,
    /// Absolute infinity-over-nodes Euclidean tolerance for solver residuals.
    pub solver_tolerance: f64,
    /// Additional simulation time after the reference ends, in seconds.
    pub settling_time: f64,
    /// Weight on squared position tracking error.
    pub position_weight: f64,
    /// Weight on squared velocity tracking error.
    pub velocity_weight: f64,
    /// Weight on squared deviation from the reference acceleration.
    pub acceleration_weight: f64,
    /// Multiplier on the position and velocity costs at the last predicted node.
    pub terminal_weight: f64,
    /// Controller to run against the selected wind field.
    pub mode: MpcMode,
}

impl Default for MpcOptions {
    fn default() -> Self {
        Self {
            timestep: 0.1,
            horizon_steps: 15,
            max_iterations: 160,
            solver_tolerance: 1e-5,
            settling_time: 0.0,
            position_weight: 5.0,
            velocity_weight: 2.0,
            acceleration_weight: 0.15,
            terminal_weight: 4.0,
            mode: MpcMode::Nominal,
        }
    }
}

/// Outcome of the optimizer at a control update.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum SolverStatus {
    /// Consensus and stationarity residuals met the configured tolerances.
    Converged,
    /// A feasible sequence was recovered with residuals or a feasibility
    /// correction above tolerance. Its optimality was not established.
    IterationLimit,
}

/// Numerical result for one feasible constrained prediction.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SolverDiagnostics {
    /// Optimization termination status before applying the first input.
    pub status: SolverStatus,
    /// Number of ADMM iterations performed.
    pub iterations: usize,
    /// Largest acceleration or speed consensus residual across predicted nodes.
    pub primal_residual: f64,
    /// Largest stationarity residual across predicted commands.
    pub dual_residual: f64,
    /// Largest change to an acceleration command during feasibility recovery, in m/s².
    pub feasibility_correction: f64,
    /// Quadratic tracking objective of the feasible horizon sequence.
    pub objective: f64,
    /// Maximum Euclidean speed at a predicted endpoint, in m/s.
    pub max_predicted_speed: f64,
    /// Maximum commanded acceleration in the nominal horizon, in m/s².
    pub max_nominal_acceleration: f64,
}

/// Bounds and tightened constraints for the sampled point-mass tube.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct TubeBounds {
    /// Radius of the position error relative to the nominal state, in metres.
    pub position_error: f64,
    /// Radius of the velocity error relative to the nominal state, in m/s.
    pub velocity_error: f64,
    /// Acceleration reserved for ancillary state feedback, in m/s².
    pub feedback_acceleration: f64,
    /// Acceleration reserved for known mean drag cancellation, in m/s².
    pub mean_drag_acceleration: f64,
    /// Maximum nominal speed after accounting for the velocity error, in m/s.
    pub nominal_speed_limit: f64,
    /// Maximum nominal acceleration after both command reserves, in m/s².
    pub nominal_acceleration_limit: f64,
}

/// Closed-loop measurements at the end of one held-control interval.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct MpcStep {
    /// End state of the disturbed plant.
    pub state: State,
    /// Reference sample at the end time.
    pub reference: Sample,
    /// End state of the disturbance-free prediction after applying its first input.
    pub nominal_state: State,
    /// Commanded acceleration held over the interval, in m/s².
    pub command: Acceleration,
    /// External acceleration held over the interval, in m/s².
    pub disturbance: Acceleration,
    /// Euclidean plant position tracking error at the end of the interval, in metres.
    pub position_error: f64,
    /// Euclidean plant velocity tracking error at the end of the interval, in m/s.
    pub velocity_error: f64,
    /// Optimization diagnostics at the start of the interval.
    pub solver: SolverDiagnostics,
}

/// Tracking, feasibility and solver statistics for the full simulation.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RunDiagnostics {
    /// Position tracking error at the last state, in metres.
    pub final_position_error: f64,
    /// Root-mean-square sampled position error, including the initial state, in metres.
    pub position_rmse: f64,
    /// Largest sampled position tracking error, including the initial state, in metres.
    pub max_position_error: f64,
    /// Largest sampled plant speed, including the initial state, in m/s.
    pub max_speed: f64,
    /// Largest held command magnitude, in m/s².
    pub max_command: f64,
    /// Number of simulated endpoints above the plant speed cap beyond roundoff.
    pub speed_violations: usize,
    /// Number of feasible plans returned without both optimizer tolerances met.
    pub iteration_limit_steps: usize,
}

/// Disturbed plant trajectory and controller diagnostics.
#[derive(Debug, Clone, Serialize)]
pub struct MpcRun {
    /// Measured starting state.
    pub initial: State,
    /// Reference sample at the initial state time.
    pub initial_reference: Sample,
    /// Fixed propagation interval in seconds, or zero for an empty run.
    pub timestep: f64,
    /// Measured states and applied inputs, one per completed control interval.
    pub steps: Vec<MpcStep>,
    /// Bounds used for tube mode.
    pub tube: Option<TubeBounds>,
    /// Diagnostics over the logged simulation.
    pub diagnostics: RunDiagnostics,
}

/// Failure to construct or safely execute a constrained control plan.
#[derive(Debug, Error)]
pub enum ControlError {
    /// A controller setting or simulation duration is outside its allowed range.
    #[error("invalid MPC setting: {0}")]
    InvalidOption(&'static str),
    /// The requested simulation exceeds the supported sample or solver work budget.
    #[error("MPC simulation exceeds sample or solver work budget")]
    WorkBudget,
    /// A reference returned a different timestamp from the requested time.
    #[error("reference sample timestamp differs from requested time {requested}")]
    ReferenceTime {
        /// Requested elapsed time in seconds.
        requested: f64,
    },
    /// The actual initial speed is outside the physical limit.
    #[error("initial speed {speed} exceeds speed limit {limit}")]
    InitialSpeed {
        /// Initial speed in m/s.
        speed: f64,
        /// Physical speed cap in m/s.
        limit: f64,
    },
    /// The tube leaves no positive command or speed budget, or the nominal
    /// initial state exceeds its tightened speed cap.
    #[error("initial state or disturbance does not fit the tightened MPC limits")]
    TubeTightening,
    /// No feasible sequence could be constructed at a control update.
    #[error("unable to produce a feasible MPC sequence at time {time}")]
    Infeasible {
        /// Control update time in seconds.
        time: f64,
    },
    /// A physical constraint or a tube bound failed its execution check.
    #[error("{quantity} at time {time} is {measured}, exceeding its bound {bound}")]
    BoundViolation {
        /// Description of the violated bound.
        quantity: &'static str,
        /// Elapsed time in seconds.
        time: f64,
        /// Measured magnitude.
        measured: f64,
        /// Maximum allowed magnitude.
        bound: f64,
    },
    /// Arithmetic or clock resolution prevents a reliable numerical solution.
    #[error("MPC numerical failure: {0}")]
    Numerical(&'static str),
    /// A reference sample, disturbance or state transition failed validation.
    #[error(transparent)]
    Dynamics(#[from] common::Error),
}

/// Simulates finite-horizon tracking from a measured state against held wind.
///
/// Each control update optimizes a sequence of commands against Euclidean
/// acceleration and predicted speed caps, executes one command, and replans.
/// The reference extends beyond its duration at the terminal velocity with
/// zero acceleration. The plant samples wind at the start of each interval and
/// holds it until the next update. The true speed of a nominal-mode plant may
/// exceed its cap under wind. Such endpoints are counted in the diagnostics.
///
/// In tube mode the nominal trajectory starts at the actual initial state.
/// Mean drag computed from the measured state is canceled. With residual gust
/// acceleration bounded by D and interval h, ancillary feedback is
/// −e_p/h² − 1.5e_v/h. The sampled error dynamics have a nilpotent closed-loop
/// state matrix, giving endpoint bounds h²D and 2hD for position and velocity
/// error and 3D for feedback acceleration. The nominal caps account for these
/// margins and the worst-case mean drag over the modeled run. Actuator and
/// tube bounds are checked with allowance for floating-point roundoff.
///
/// The timestep is adjusted downward to cover the run with equal intervals.
/// The proof applies to this held-disturbance point-mass model with exact
/// measured state and known mean drag. The tube bounds deviation from the
/// nominal trajectory. This finite-horizon cost imposes no terminal set.
pub fn simulate_mpc(
    reference: &dyn Reference,
    initial: State,
    limits: Limits,
    wind: &WindField,
    options: &MpcOptions,
) -> Result<MpcRun, ControlError> {
    let duration = reference.duration();
    let grid = TimeGrid::new(initial.time(), duration, options)?;
    let initial_speed = initial.velocity().norm()?;
    if exceeds(initial_speed, limits.max_speed()) {
        return Err(ControlError::InitialSpeed {
            speed: initial_speed,
            limit: limits.max_speed(),
        });
    }
    let initial_reference = reference_at(reference, duration, initial.time())?;
    let error = position_error(initial, initial_reference.state)?;
    let tube = match options.mode {
        MpcMode::Nominal => None,
        MpcMode::Tube => Some(tube_bounds(wind, initial, limits, &grid)?),
    };
    let mut run = MpcRun {
        initial,
        initial_reference,
        timestep: grid.h,
        steps: Vec::new(),
        tube,
        diagnostics: RunDiagnostics {
            final_position_error: error,
            position_rmse: error,
            max_position_error: error,
            max_speed: initial_speed,
            max_command: 0.0,
            speed_violations: 0,
            iteration_limit_steps: 0,
        },
    };
    if grid.steps == 0 {
        return Ok(run);
    }

    run.steps
        .try_reserve_exact(grid.steps)
        .map_err(|_| ControlError::WorkBudget)?;
    let (speed_cap, acceleration_cap) =
        tube.map_or((limits.max_speed(), limits.max_acceleration()), |bounds| {
            (
                bounds.nominal_speed_limit,
                bounds.nominal_acceleration_limit,
            )
        });
    let mut solver = Solver::new(grid.h, options, speed_cap, acceleration_cap)?;
    let mut actual = initial;
    let mut nominal = initial;
    // A prediction uses references at both boundaries and at each interior node.
    // Carry the previous horizon forward and append the new endpoint.
    let mut targets = Vec::with_capacity(options.horizon_steps + 1);
    targets.push(initial_reference);
    for stage in 1..=options.horizon_steps {
        targets.push(reference_at(reference, duration, grid.time(stage)?)?);
    }

    for index in 0..grid.steps {
        if tube.is_none() {
            nominal = actual;
        }
        let time = actual.time();
        let end_time = grid.time(index + 1)?;
        if end_time <= time {
            return Err(ControlError::Numerical("control clock resolution"));
        }

        let (input, solver_diagnostics) = solver.solve(nominal, &targets)?;
        let (command, disturbance) = plant_input(nominal, actual, input, wind, tube, grid.h)?;
        let command_magnitude = norm(command)?;
        check_bound(
            "command acceleration",
            time,
            command_magnitude,
            limits.max_acceleration(),
            0.0,
        )?;
        nominal = advance(nominal, input, grid.h, end_time)?;
        actual = advance(actual, add(command, disturbance), grid.h, end_time)?;
        let speed = actual.velocity().norm()?;
        if let Some(bounds) = tube {
            check_bound("plant speed", end_time, speed, limits.max_speed(), 0.0)?;
            check_tube(actual, nominal, bounds)?;
        }

        let target = targets[1];
        let error = position_error(actual, target.state)?;
        let velocity_error = norm(sub(
            actual.velocity().components(),
            target.state.velocity().components(),
        ))?;
        run.steps.push(MpcStep {
            state: actual,
            reference: target,
            nominal_state: nominal,
            command: acceleration(command)?,
            disturbance: acceleration(disturbance)?,
            position_error: error,
            velocity_error,
            solver: solver_diagnostics,
        });
        run.diagnostics.record(
            error,
            speed,
            command_magnitude,
            limits,
            solver_diagnostics.status,
            index + 2,
        );
        if index + 1 < grid.steps {
            targets.rotate_left(1);
            targets[options.horizon_steps] = reference_at(
                reference,
                duration,
                grid.time(index + 1 + options.horizon_steps)?,
            )?;
        }
    }
    Ok(run)
}

impl RunDiagnostics {
    fn record(
        &mut self,
        error: f64,
        speed: f64,
        command: f64,
        limits: Limits,
        status: SolverStatus,
        samples: usize,
    ) {
        self.final_position_error = error;
        let count = samples as f64;
        self.position_rmse =
            (self.position_rmse * (1.0 - 1.0 / count).sqrt()).hypot(error / count.sqrt());
        self.max_position_error = self.max_position_error.max(error);
        self.max_speed = self.max_speed.max(speed);
        self.max_command = self.max_command.max(command);
        self.speed_violations += usize::from(exceeds(speed, limits.max_speed()));
        self.iteration_limit_steps += usize::from(status == SolverStatus::IterationLimit);
    }
}

struct TimeGrid {
    start: f64,
    end: f64,
    steps: usize,
    h: f64,
}

impl TimeGrid {
    fn new(start: f64, duration: f64, options: &MpcOptions) -> Result<Self, ControlError> {
        for (value, name) in [
            (options.timestep, "timestep"),
            (options.solver_tolerance, "solver tolerance"),
            (options.position_weight, "position weight"),
            (options.velocity_weight, "velocity weight"),
            (options.acceleration_weight, "acceleration weight"),
            (options.terminal_weight, "terminal weight"),
        ] {
            if !value.is_finite() || value <= 0.0 {
                return Err(ControlError::InvalidOption(name));
            }
        }
        if !(1..=MAX_HORIZON).contains(&options.horizon_steps) {
            return Err(ControlError::InvalidOption("horizon steps"));
        }
        if !(1..=MAX_ITERATIONS).contains(&options.max_iterations) {
            return Err(ControlError::InvalidOption("solver iterations"));
        }
        if !duration.is_finite() || duration < 0.0 {
            return Err(ControlError::InvalidOption("reference duration"));
        }
        let end = duration + options.settling_time;
        if !options.settling_time.is_finite() || options.settling_time < 0.0 || !end.is_finite() {
            return Err(ControlError::InvalidOption("settling time"));
        }
        if options.settling_time > 0.0 && end == duration {
            return Err(ControlError::Numerical("settling clock resolution"));
        }
        if start > end {
            return Err(ControlError::InvalidOption("initial time"));
        }
        let span = end - start;
        let count = (span / options.timestep).ceil();
        if count > MAX_STEPS as f64 {
            return Err(ControlError::WorkBudget);
        }
        let steps = if span > 0.0 {
            (count as usize).max(1)
        } else {
            0
        };
        let work_per_step = options.horizon_steps.pow(2) * options.max_iterations;
        if steps > MAX_SOLVER_WORK / work_per_step {
            return Err(ControlError::WorkBudget);
        }
        let h = if steps == 0 { 0.0 } else { span / steps as f64 };
        if steps > 0 && (!h.is_normal() || start + h <= start) {
            return Err(ControlError::Numerical("control timestep resolution"));
        }
        Ok(Self {
            start,
            end,
            steps,
            h,
        })
    }

    fn time(&self, index: usize) -> Result<f64, ControlError> {
        let time = if index == self.steps {
            self.end
        } else if index < self.steps {
            self.h.mul_add(index as f64, self.start)
        } else {
            self.h.mul_add((index - self.steps) as f64, self.end)
        };
        checked(time, "prediction timestamp")
    }
}

fn reference_at(
    reference: &dyn Reference,
    duration: f64,
    time: f64,
) -> Result<Sample, ControlError> {
    let sample_time = time.min(duration);
    let sample = reference.sample(sample_time)?;
    if sample.state.time() != sample_time {
        return Err(ControlError::ReferenceTime {
            requested: sample_time,
        });
    }
    if time <= duration {
        Ok(sample)
    } else {
        Ok(Sample {
            state: sample.state.advance_to(time, Acceleration::ZERO)?,
            acceleration: Acceleration::ZERO,
        })
    }
}

fn tube_bounds(
    wind: &WindField,
    initial: State,
    limits: Limits,
    grid: &TimeGrid,
) -> Result<TubeBounds, ControlError> {
    let gust = wind.gust_bound();
    // During a successful run, velocity is affine and its endpoint norms are
    // bounded, so altitude displacement is at most duration times the speed cap.
    let mean_drag = if grid.steps == 0 || wind.drag_rate() == 0.0 {
        0.0
    } else {
        let shear = norm(wind.shear())?;
        let wind_speed = wind.velocity(initial.position(), initial.time())?.norm()?;
        let shear_change = shear * (grid.end - grid.start) * limits.max_speed();
        checked(
            wind.drag_rate() * (wind_speed + shear_change + limits.max_speed()),
            "mean drag bound",
        )?
    };
    let feedback = if grid.steps == 0 {
        0.0
    } else {
        checked(3.0 * gust, "feedback bound")?
    };
    let velocity = checked(2.0 * (grid.h * gust), "velocity tube radius")?;
    let position = checked(grid.h * (grid.h * gust), "position tube radius")?;
    let nominal_speed_limit = limits.max_speed() - velocity;
    let nominal_acceleration_limit = limits.max_acceleration() - feedback - mean_drag;
    if nominal_speed_limit <= 0.0
        || nominal_acceleration_limit <= 0.0
        || exceeds(initial.velocity().norm()?, nominal_speed_limit)
    {
        return Err(ControlError::TubeTightening);
    }
    Ok(TubeBounds {
        position_error: position,
        velocity_error: velocity,
        feedback_acceleration: feedback,
        mean_drag_acceleration: mean_drag,
        nominal_speed_limit,
        nominal_acceleration_limit,
    })
}

fn plant_input(
    nominal: State,
    actual: State,
    input: Vector,
    wind: &WindField,
    tube: Option<TubeBounds>,
    h: f64,
) -> Result<(Vector, Vector), ControlError> {
    let time = actual.time();
    let mean = wind
        .mean_disturbance(actual.position(), actual.velocity(), time)?
        .components();
    let gust = wind.gust(time)?.components();
    let command = if let Some(bounds) = tube {
        check_bound(
            "mean drag",
            time,
            norm(mean)?,
            bounds.mean_drag_acceleration,
            0.0,
        )?;
        let p_error = sub(
            actual.position().components(),
            nominal.position().components(),
        );
        let v_error = sub(
            actual.velocity().components(),
            nominal.velocity().components(),
        );
        let feedback = std::array::from_fn(|i| (-(p_error[i] / h) - 1.5 * v_error[i]) / h);
        let coordinate_scale = magnitude_scale(
            actual.position().components(),
            nominal.position().components(),
        );
        let error_scale = coordinate_scale / h / h
            + magnitude_scale(
                actual.velocity().components(),
                nominal.velocity().components(),
            ) / h;
        check_bound(
            "tube feedback acceleration",
            time,
            norm(feedback)?,
            bounds.feedback_acceleration,
            error_scale,
        )?;
        add(input, sub(feedback, mean))
    } else {
        input
    };
    Ok((command, add(mean, gust)))
}

fn check_tube(actual: State, nominal: State, bounds: TubeBounds) -> Result<(), ControlError> {
    let position_scale = magnitude_scale(
        actual.position().components(),
        nominal.position().components(),
    );
    let v = actual.velocity().components();
    let nominal_v = nominal.velocity().components();
    check_bound(
        "position tube",
        actual.time(),
        position_error(actual, nominal)?,
        bounds.position_error,
        position_scale,
    )?;
    check_bound(
        "velocity tube",
        actual.time(),
        norm(sub(v, nominal_v))?,
        bounds.velocity_error,
        magnitude_scale(v, nominal_v),
    )
}

fn magnitude_scale(a: Vector, b: Vector) -> f64 {
    a.into_iter().chain(b).map(f64::abs).fold(0.0, f64::max)
}

fn check_bound(
    quantity: &'static str,
    time: f64,
    measured: f64,
    bound: f64,
    extra_scale: f64,
) -> Result<(), ControlError> {
    let allowance = ROUNDOFF * checked(bound.max(extra_scale), "bound resolution")?;
    if measured - bound > allowance {
        Err(ControlError::BoundViolation {
            quantity,
            time,
            measured,
            bound,
        })
    } else {
        Ok(())
    }
}

fn exceeds(value: f64, limit: f64) -> bool {
    value - limit > ROUNDOFF * limit
}

fn position_error(a: State, b: State) -> Result<f64, ControlError> {
    norm(sub(a.position().components(), b.position().components()))
}

fn advance(state: State, input: Vector, h: f64, end_time: f64) -> Result<State, ControlError> {
    let next =
        State::new(state.position(), state.velocity(), 0.0)?.advance_to(h, acceleration(input)?)?;
    Ok(State::new(next.position(), next.velocity(), end_time)?)
}

fn acceleration([x, y, z]: Vector) -> Result<Acceleration, ControlError> {
    Ok(Acceleration::new(x, y, z)?)
}

fn checked(value: f64, quantity: &'static str) -> Result<f64, ControlError> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(ControlError::Numerical(quantity))
    }
}

fn norm([x, y, z]: Vector) -> Result<f64, ControlError> {
    checked(x.hypot(y).hypot(z), "vector magnitude")
}

fn add(a: Vector, b: Vector) -> Vector {
    std::array::from_fn(|i| a[i] + b[i])
}

fn sub(a: Vector, b: Vector) -> Vector {
    std::array::from_fn(|i| a[i] - b[i])
}

fn scale(a: Vector, factor: f64) -> Vector {
    a.map(|value| value * factor)
}

fn scaled_add(a: Vector, factor: f64, b: Vector) -> Vector {
    std::array::from_fn(|i| factor.mul_add(b[i], a[i]))
}

fn project_ball(value: Vector, radius: f64) -> Result<Vector, ControlError> {
    let length = norm(value)?;
    if length > radius {
        Ok(scale(value, radius / length))
    } else {
        Ok(value)
    }
}

/// The quadratic is condensed into acceleration variables. ADMM splits the
/// command and velocity ball constraints, leaving one positive-definite
/// system per Cartesian axis. Its factorization is shared across all updates.
struct Solver {
    h: f64,
    speed_cap: f64,
    acceleration_cap: f64,
    options: MpcOptions,
    command_penalty: f64,
    speed_penalty: f64,
    factor: Vec<f64>,
    warm_start: Vec<Vector>,
}

impl Solver {
    fn new(
        h: f64,
        options: &MpcOptions,
        speed_cap: f64,
        acceleration_cap: f64,
    ) -> Result<Self, ControlError> {
        let n = options.horizon_steps;
        let command_penalty = options.acceleration_weight;
        // Give velocity consensus a comparable scale to the command consensus
        // after summing the contributions from a typical prediction prefix.
        let speed_penalty = checked(command_penalty / h / h / n as f64, "ADMM penalty")?;
        let mut hessian = vec![0.0; n * n];
        for i in 0..n {
            for j in 0..=i {
                let mut entry = if i == j {
                    options.acceleration_weight + command_penalty
                } else {
                    0.0
                };
                for stage in i + 1..=n {
                    let (w_p, w_v) = tracking_weights(options, stage);
                    entry +=
                        w_p * position_coefficient(h, stage, i) * position_coefficient(h, stage, j);
                    entry += (w_v + speed_penalty) * h * h;
                }
                hessian[i * n + j] = checked(entry, "prediction Hessian")?;
            }
        }
        factor_cholesky(&mut hessian, n)?;
        Ok(Self {
            h,
            speed_cap,
            acceleration_cap,
            options: *options,
            command_penalty,
            speed_penalty,
            factor: hessian,
            warm_start: vec![ZERO; n],
        })
    }

    fn solve(
        &mut self,
        state: State,
        targets: &[Sample],
    ) -> Result<(Vector, SolverDiagnostics), ControlError> {
        let n = self.options.horizon_steps;
        let start_velocity = state.velocity().components();
        let start_position = state.position().components();
        let mut linear_term = vec![ZERO; n];
        let mut velocity = start_velocity;
        let mut constraints = Vec::with_capacity(n);
        for (i, feedforward) in targets[..n].iter().enumerate() {
            linear_term[i] = scale(
                feedforward.acceleration.components(),
                -self.options.acceleration_weight,
            );
            velocity = scaled_add(velocity, self.h, self.warm_start[i]);
            constraints.push([
                Consensus::new(self.warm_start[i], self.acceleration_cap)?,
                Consensus::new(velocity, self.speed_cap)?,
            ]);
        }

        for (stage, target) in targets.iter().enumerate().skip(1) {
            let (w_p, w_v) = tracking_weights(&self.options, stage);
            let free_position = scaled_add(start_position, self.h * stage as f64, start_velocity);
            let p_error = scale(
                sub(free_position, target.state.position().components()),
                w_p,
            );
            let v_error = scale(
                sub(start_velocity, target.state.velocity().components()),
                w_v * self.h,
            );
            for (i, term) in linear_term[..stage].iter_mut().enumerate() {
                *term = scaled_add(
                    add(*term, v_error),
                    position_coefficient(self.h, stage, i),
                    p_error,
                );
            }
        }

        let mut commands = vec![ZERO; n];
        let mut iterations = 0;
        let mut primal = f64::INFINITY;
        let mut dual = f64::INFINITY;
        for iteration in 1..=self.options.max_iterations {
            let mut velocity_suffix = ZERO;
            for i in (0..n).rev() {
                let [command, speed] = &constraints[i];
                velocity_suffix = add(
                    velocity_suffix,
                    sub(sub(speed.value, speed.dual), start_velocity),
                );
                commands[i] = scaled_add(
                    sub(
                        scale(sub(command.value, command.dual), self.command_penalty),
                        linear_term[i],
                    ),
                    self.speed_penalty * self.h,
                    velocity_suffix,
                );
            }
            solve_factored(&self.factor, &mut commands);

            primal = 0.0;
            velocity = start_velocity;
            for (command, [command_constraint, speed_constraint]) in
                commands.iter().zip(&mut constraints)
            {
                velocity = scaled_add(velocity, self.h, *command);
                primal = primal.max(command_constraint.update(*command, self.acceleration_cap)?);
                primal = primal.max(speed_constraint.update(velocity, self.speed_cap)?);
            }
            dual = 0.0;
            let mut speed_change_suffix = ZERO;
            for [command_constraint, speed_constraint] in constraints.iter().rev() {
                speed_change_suffix = add(speed_change_suffix, speed_constraint.change);
                let residual = scaled_add(
                    scale(command_constraint.change, self.command_penalty),
                    self.speed_penalty * self.h,
                    speed_change_suffix,
                );
                dual = dual.max(norm(residual)?);
            }
            iterations = iteration;
            if primal <= self.options.solver_tolerance && dual <= self.options.solver_tolerance {
                break;
            }
        }

        let mut objective = 0.0;
        let mut correction: f64 = 0.0;
        let mut max_speed: f64 = 0.0;
        let mut max_acceleration: f64 = 0.0;
        let mut position = start_position;
        velocity = start_velocity;
        for (i, input) in commands.iter_mut().enumerate() {
            let repaired = self.feasible_input(velocity, *input, state.time())?;
            correction = correction.max(norm(sub(repaired, *input))?);
            *input = repaired;
            position = scaled_add(position, self.h, scaled_add(velocity, 0.5 * self.h, *input));
            velocity = scaled_add(velocity, self.h, *input);
            max_speed = max_speed.max(norm(velocity)?);
            max_acceleration = max_acceleration.max(norm(*input)?);

            let target = targets[i + 1].state;
            let (w_p, w_v) = tracking_weights(&self.options, i + 1);
            let p_error = norm(sub(position, target.position().components()))?;
            let v_error = norm(sub(velocity, target.velocity().components()))?;
            let u_error = norm(sub(*input, targets[i].acceleration.components()))?;
            objective += 0.5
                * (w_p * p_error.powi(2)
                    + w_v * v_error.powi(2)
                    + self.options.acceleration_weight * u_error.powi(2));
        }
        let objective = checked(objective, "tracking objective")?;
        let status = if primal.max(dual).max(correction) <= self.options.solver_tolerance {
            SolverStatus::Converged
        } else {
            SolverStatus::IterationLimit
        };
        let first = commands[0];
        let last = commands[n - 1];
        commands.rotate_left(1);
        commands[n - 1] = last;
        self.warm_start = commands;

        Ok((
            first,
            SolverDiagnostics {
                status,
                iterations,
                primal_residual: primal,
                dual_residual: dual,
                feasibility_correction: correction,
                objective,
                max_predicted_speed: max_speed,
                max_nominal_acceleration: max_acceleration,
            },
        ))
    }

    fn feasible_input(
        &self,
        velocity: Vector,
        candidate: Vector,
        time: f64,
    ) -> Result<Vector, ControlError> {
        let bounded = project_ball(candidate, self.acceleration_cap)?;
        let proposed_speed = scaled_add(velocity, self.h, bounded);
        let input = if norm(proposed_speed)? <= self.speed_cap {
            bounded
        } else {
            let projected_speed = project_ball(proposed_speed, self.speed_cap)?;
            let adjusted = sub(projected_speed, velocity).map(|component| component / self.h);
            if exceeds(norm(adjusted)?, self.acceleration_cap) {
                // From inside the speed ball its projection is nonexpansive
                // relative to velocity. A disturbed start outside the ball can
                // require radial braking to put the next node back inside.
                let speed = norm(velocity)?;
                let brake = (speed / self.h).min(self.acceleration_cap);
                scale(velocity, -brake / speed)
            } else {
                adjusted
            }
        };

        let end_speed = norm(scaled_add(velocity, self.h, input))?;
        if exceeds(end_speed, self.speed_cap) || exceeds(norm(input)?, self.acceleration_cap) {
            Err(ControlError::Infeasible { time })
        } else {
            Ok(input)
        }
    }
}

struct Consensus {
    value: Vector,
    dual: Vector,
    change: Vector,
}

impl Consensus {
    fn new(value: Vector, cap: f64) -> Result<Self, ControlError> {
        Ok(Self {
            value: project_ball(value, cap)?,
            dual: ZERO,
            change: ZERO,
        })
    }

    fn update(&mut self, prediction: Vector, cap: f64) -> Result<f64, ControlError> {
        let projected = project_ball(add(prediction, self.dual), cap)?;
        let residual = sub(prediction, projected);
        self.dual = add(self.dual, residual);
        self.change = sub(projected, self.value);
        self.value = projected;
        norm(residual)
    }
}

fn tracking_weights(options: &MpcOptions, stage: usize) -> (f64, f64) {
    let multiplier = if stage == options.horizon_steps {
        options.terminal_weight
    } else {
        1.0
    };
    (
        multiplier * options.position_weight,
        multiplier * options.velocity_weight,
    )
}

fn position_coefficient(h: f64, stage: usize, input: usize) -> f64 {
    h * ((stage - input) as f64 - 0.5) * h
}

fn factor_cholesky(matrix: &mut [f64], n: usize) -> Result<(), ControlError> {
    for row in 0..n {
        for col in 0..=row {
            let mut entry = matrix[row * n + col];
            for k in 0..col {
                entry -= matrix[row * n + k] * matrix[col * n + k];
            }
            if row == col {
                if !entry.is_normal() || entry <= 0.0 {
                    return Err(ControlError::Numerical("nonpositive Cholesky pivot"));
                }
                matrix[row * n + col] = entry.sqrt();
            } else {
                matrix[row * n + col] = checked(entry / matrix[col * n + col], "Cholesky factor")?;
            }
        }
    }
    Ok(())
}

fn solve_factored(factor: &[f64], rhs: &mut [Vector]) {
    let n = rhs.len();
    for row in 0..n {
        let mut value = rhs[row];
        for col in 0..row {
            value = scaled_add(value, -factor[row * n + col], rhs[col]);
        }
        rhs[row] = scale(value, 1.0 / factor[row * n + row]);
    }
    for row in (0..n).rev() {
        let mut value = rhs[row];
        for col in row + 1..n {
            value = scaled_add(value, -factor[col * n + row], rhs[col]);
        }
        rhs[row] = scale(value, 1.0 / factor[row * n + row]);
    }
}

#[cfg(test)]
#[path = "control_tests.rs"]
mod tests;
