//! Six-degree-of-freedom, free-space simulation of a symmetric X quadrotor.
//!
//! World and body frames are right handed and use positive z up. The quaternion
//! maps body vectors into the world. Propellers produce thrust along body +z.
//! Translation includes gravity and the supplied wind field's air-relative drag
//! and disturbance. Attitude follows Euler's rigid-body equation with diagonal
//! inertia. Each motor's thrust follows a clipped target with a first-order lag.
//!
//! [Holybro's S500 V2](https://holybro.com/products/s500-v2-kit) has a 0.48 m
//! wheelbase. The defaults approximate a loaded airframe of this size. Mass,
//! inertia, thrust, motor lag and controller gains are illustrative assumptions.
//! The fixed-heading cascaded controller uses a desired thrust direction and
//! body-frame rotation error following the geometry in
//! [Lee, Leok and McClamroch](https://arxiv.org/abs/1003.2005). It assumes
//! perfect state feedback and omits desired angular-rate feedforward.

use common::{Acceleration, Position, Reference, Sample, State, Velocity, WindField};
use serde::Serialize;
use thiserror::Error;

const MAX_INTERVALS: u32 = 1_000_000;
const GRAVITY: f64 = 9.80665;
type V3 = [f64; 3];
type Q4 = [f64; 4];

/// Invalid vehicle input or a failure during integration.
#[derive(Debug, Error)]
pub enum VehicleError {
    /// A named parameter or initial state component violates its domain.
    #[error("invalid vehicle parameter or state: {0}")]
    Invalid(&'static str),
    /// A calculation exceeded its representable finite range.
    #[error("nonfinite vehicle dynamics")]
    Numerical,
    /// The step or recording schedule exceeds the bounded simulation workload.
    #[error("vehicle simulation exceeds its step or recording limit")]
    TooManySteps,
    /// A requested positive integration interval has no representable time advance.
    #[error("vehicle simulation cannot advance time at this resolution")]
    ClockResolution,
    /// A reference, environmental query or Cartesian state was invalid.
    #[error(transparent)]
    Common(#[from] common::Error),
    /// Output allocation failed.
    #[error(transparent)]
    Allocation(#[from] std::collections::TryReserveError),
}

/// SI parameters for the X-frame model. Public fields support struct updates.
/// Entry points validate parameters before advancing the state.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct VehicleParameters {
    /// Loaded mass in kg.
    pub mass: f64,
    /// Diagonal moments of inertia about the body axes in kg m².
    pub inertia: [f64; 3],
    /// Distance from the centre of mass to each motor in m.
    pub arm_radius: f64,
    /// Upper thrust limit of each motor in N.
    pub max_rotor_thrust: f64,
    /// Yaw reaction torque per unit thrust in m.
    pub yaw_moment_arm: f64,
    /// First-order thrust response time in s.
    pub motor_time_constant: f64,
    /// Viscous damping about each body axis in N m s/rad.
    pub angular_drag: [f64; 3],
    /// Maximum internal simulation and control update interval in s.
    pub max_substep: f64,
}

impl Default for VehicleParameters {
    fn default() -> Self {
        Self {
            mass: 1.5,
            inertia: [0.026, 0.026, 0.045],
            arm_radius: 0.24,
            max_rotor_thrust: 8.0,
            yaw_moment_arm: 0.015,
            motor_time_constant: 0.035,
            angular_drag: [0.009, 0.009, 0.015],
            max_substep: 0.005,
        }
    }
}

impl VehicleParameters {
    /// Checks positive physical scales, finite derived force scales, inertia
    /// triangle inequalities and nonnegative rotational damping.
    pub fn validate(&self) -> Result<(), VehicleError> {
        for (name, value) in [
            ("mass", self.mass),
            ("weight", self.mass * GRAVITY),
            ("arm radius", self.arm_radius),
            ("motor thrust", self.max_rotor_thrust),
            ("total thrust", 4.0 * self.max_rotor_thrust),
            ("yaw moment arm", self.yaw_moment_arm),
            ("motor time constant", self.motor_time_constant),
            ("maximum substep", self.max_substep),
        ] {
            positive(value, name)?;
        }
        for (i, &v) in self.inertia.iter().enumerate() {
            positive(v, "inertia")?;
            if v > self.inertia[(i + 1) % 3] + self.inertia[(i + 2) % 3] {
                return Err(VehicleError::Invalid("inertia triangle inequality"));
            }
        }
        if self.angular_drag.iter().any(|x| !x.is_finite() || *x < 0.0) {
            return Err(VehicleError::Invalid("angular drag"));
        }
        Ok(())
    }
}

fn positive(x: f64, name: &'static str) -> Result<(), VehicleError> {
    if x.is_finite() && x > 0.0 {
        Ok(())
    } else {
        Err(VehicleError::Invalid(name))
    }
}

fn finite<const N: usize>(v: [f64; N]) -> Result<[f64; N], VehicleError> {
    if v.iter().all(|x| x.is_finite()) {
        Ok(v)
    } else {
        Err(VehicleError::Numerical)
    }
}

fn add(a: V3, b: V3) -> V3 {
    std::array::from_fn(|i| a[i] + b[i])
}
fn sub(a: V3, b: V3) -> V3 {
    std::array::from_fn(|i| a[i] - b[i])
}
fn scale(a: V3, k: f64) -> V3 {
    a.map(|x| x * k)
}
fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn norm(a: V3) -> f64 {
    a[0].hypot(a[1]).hypot(a[2])
}

fn normalize_q(q: Q4) -> Result<Q4, VehicleError> {
    finite(q)?;
    let largest = q.iter().copied().map(f64::abs).fold(0.0, f64::max);
    if largest == 0.0 {
        return Err(VehicleError::Invalid("zero quaternion"));
    }
    let scaled = q.map(|c| c / largest);
    let length = scaled.iter().map(|c| c * c).sum::<f64>().sqrt();
    Ok(scaled.map(|c| c / length))
}

// Right multiplication by the exponential of the body angular increment.
fn rotate_step(q: Q4, omega: V3, dt: f64) -> Result<Q4, VehicleError> {
    let half = finite(scale(omega, dt * 0.5))?;
    let angle = norm(half);
    if angle == 0.0 {
        return Ok(q);
    }
    let v = scale(half, angle.sin() / angle);
    let u = [q[1], q[2], q[3]];
    let w = angle.cos();
    let s = add(add(scale(v, q[0]), scale(u, w)), cross(u, v));
    normalize_q([q[0] * w - dot(u, v), s[0], s[1], s[2]])
}

// Columns of R, the body axes expressed in world coordinates.
fn axes([w, x, y, z]: Q4) -> [V3; 3] {
    [
        [
            1.0 - 2.0 * (y * y + z * z),
            2.0 * (x * y + w * z),
            2.0 * (x * z - w * y),
        ],
        [
            2.0 * (x * y - w * z),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z + w * x),
        ],
        [
            2.0 * (x * z + w * y),
            2.0 * (y * z - w * x),
            1.0 - 2.0 * (x * x + y * y),
        ],
    ]
}

/// Centre-of-mass state, unit attitude, body rates and actual motor thrusts.
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct VehicleState {
    translation: State,
    attitude: Q4,
    body_rates: V3,
    rotor_thrusts: [f64; 4],
}

impl VehicleState {
    /// Constructs the state, normalizing a finite, nonzero body-to-world
    /// quaternion `[w, x, y, z]`. Rates are rad/s and thrusts are newtons.
    pub fn new(
        translation: State,
        attitude: [f64; 4],
        body_rates: [f64; 3],
        rotor_thrusts: [f64; 4],
        params: &VehicleParameters,
    ) -> Result<Self, VehicleError> {
        params.validate()?;
        let s = Self {
            translation,
            attitude: normalize_q(attitude)?,
            body_rates: finite(body_rates)?,
            rotor_thrusts,
        };
        s.check_thrusts(params)?;
        Ok(s)
    }

    fn check_thrusts(&self, params: &VehicleParameters) -> Result<(), VehicleError> {
        if self
            .rotor_thrusts
            .iter()
            .all(|x| (0.0..=params.max_rotor_thrust).contains(x))
        {
            Ok(())
        } else {
            Err(VehicleError::Invalid("initial motor thrust"))
        }
    }

    /// Initializes level attitude, zero body rates and weight-balancing motor
    /// thrust at the supplied translational state. A hover must be attainable.
    pub fn hover(translation: State, params: &VehicleParameters) -> Result<Self, VehicleError> {
        Self::new(
            translation,
            [1.0, 0.0, 0.0, 0.0],
            [0.0; 3],
            [params.mass * GRAVITY / 4.0; 4],
            params,
        )
    }
    /// Position, velocity and elapsed time in world coordinates.
    pub fn translation(&self) -> State {
        self.translation
    }
    /// Unit body-to-world quaternion in scalar-first order.
    pub fn attitude(&self) -> [f64; 4] {
        self.attitude
    }
    /// Body angular velocity about x, y and z in rad/s.
    pub fn body_rates(&self) -> [f64; 3] {
        self.body_rates
    }
    /// Actual thrust in N at the (+,+), (-,+), (-,-), (+,-) body (x,y) motors.
    pub fn rotor_thrusts(&self) -> [f64; 4] {
        self.rotor_thrusts
    }
}

/// Reference and simulated state at matching elapsed times.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct FlightSample {
    /// Simulated rigid-body and actuator state.
    pub state: VehicleState,
    /// Analytic reference at the sample time.
    pub reference: Sample,
    /// Euclidean position tracking error in m.
    pub position_error: f64,
    /// Euclidean velocity tracking error in m/s.
    pub velocity_error: f64,
    /// Last applied, clipped thrust targets in N. At time zero these equal actual thrust.
    pub motor_commands: [f64; 4],
    /// Motors whose requested thrust was clipped during the preceding log interval.
    pub saturated: [bool; 4],
}

fn clip(request: [f64; 4], p: &VehicleParameters) -> Result<([f64; 4], [bool; 4]), VehicleError> {
    finite(request)?;
    let command = request.map(|x| x.clamp(0.0, p.max_rotor_thrust));
    Ok((command, std::array::from_fn(|i| command[i] != request[i])))
}

fn wrench(f: [f64; 4], p: &VehicleParameters) -> (f64, V3) {
    let d = p.arm_radius * std::f64::consts::FRAC_1_SQRT_2;
    let [a, b, c, e] = f;
    (
        f.iter().sum(),
        [
            d * ((a - c) + (b - e)),
            d * ((b - e) - (a - c)),
            p.yaw_moment_arm * ((a - b) + (c - e)),
        ],
    )
}

fn allocate(force: f64, torque: V3, p: &VehicleParameters) -> [f64; 4] {
    let d = p.arm_radius * std::f64::consts::FRAC_1_SQRT_2;
    let [x, y, z] = [torque[0] / d, torque[1] / d, torque[2] / p.yaw_moment_arm];
    [
        (force + x - y + z) * 0.25,
        (force + x + y - z) * 0.25,
        (force - x + y + z) * 0.25,
        (force - x - y - z) * 0.25,
    ]
}

fn angular_accel(omega: V3, torque: V3, p: &VehicleParameters) -> V3 {
    let momentum = std::array::from_fn(|i| omega[i] * p.inertia[i]);
    let gyro = cross(omega, momentum);
    std::array::from_fn(|i| (torque[i] - gyro[i] - p.angular_drag[i] * omega[i]) / p.inertia[i])
}

fn acceleration(
    thrust_axis: V3,
    force: f64,
    state: State,
    p: &VehicleParameters,
    wind: &WindField,
) -> Result<Acceleration, VehicleError> {
    let external = wind.disturbance(state.position(), state.velocity(), state.time())?;
    let [x, y, z] = add(scale(thrust_axis, force / p.mass), external.components());
    Ok(Acceleration::new(x, y, z - GRAVITY)?)
}

// Explicit midpoint on rigid-body rates and air-relative acceleration, exact
// actuator response at both stages, unit-quaternion exponential for attitude.
fn integrate(
    s: VehicleState,
    command: [f64; 4],
    end: f64,
    p: &VehicleParameters,
    wind: &WindField,
) -> Result<VehicleState, VehicleError> {
    let dt = end - s.translation.time();
    let lag = |h: f64| {
        let weight = -(-h / p.motor_time_constant).exp_m1();
        std::array::from_fn(|i| {
            (command[i] - s.rotor_thrusts[i])
                .mul_add(weight, s.rotor_thrusts[i])
                .clamp(0.0, p.max_rotor_thrust)
        })
    };
    let (initial_force, initial_torque) = wrench(s.rotor_thrusts, p);
    let (mid_force, mid_torque) = wrench(lag(dt * 0.5), p);
    let mid_rates = finite(add(
        s.body_rates,
        scale(angular_accel(s.body_rates, initial_torque, p), dt * 0.5),
    ))?;
    let mid_q = rotate_step(s.attitude, s.body_rates, dt * 0.5)?;
    let initial_accel = acceleration(axes(s.attitude)[2], initial_force, s.translation, p, wind)?;
    let midpoint = s
        .translation
        .advance_to(s.translation.time() + dt * 0.5, initial_accel)?;
    let mid_accel = acceleration(axes(mid_q)[2], mid_force, midpoint, p, wind)?;
    let body_rates = finite(add(
        s.body_rates,
        scale(angular_accel(mid_rates, mid_torque, p), dt),
    ))?;
    Ok(VehicleState {
        translation: s.translation.advance_to(end, mid_accel)?,
        attitude: rotate_step(s.attitude, mid_rates, dt)?,
        body_rates,
        rotor_thrusts: lag(dt),
    })
}

fn count(duration: f64, interval: f64) -> Result<u32, VehicleError> {
    if duration == 0.0 {
        return Ok(0);
    }
    if interval * f64::from(MAX_INTERVALS) < duration {
        return Err(VehicleError::TooManySteps);
    }
    // Rounded division can cross an integer even when a rounded grid tick
    // equals the endpoint. Check the same multiplication used for timestamps.
    let n = ((duration / interval).ceil() as u32).max(1);
    Ok(if f64::from(n - 1) * interval >= duration {
        n - 1
    } else if f64::from(n) * interval < duration {
        n + 1
    } else {
        n
    })
}

// Distribute substeps evenly within the interval and preserve its exact endpoint.
fn substeps(
    start: f64,
    end: f64,
    step: f64,
    mut advance: impl FnMut(f64) -> Result<(), VehicleError>,
) -> Result<(), VehicleError> {
    let n = count(end - start, step)?;
    let mut previous = start;
    for i in 1..=n {
        let t = if i == n {
            end
        } else {
            (end - start).mul_add(f64::from(i) / f64::from(n), start)
        };
        if t <= previous {
            return Err(VehicleError::ClockResolution);
        }
        advance(t)?;
        previous = t;
    }
    Ok(())
}

/// Advances for `dt` seconds under four constant requested thrusts in N.
/// Requests are clipped per rotor before the actuator lag. A zero step preserves
/// state. Each call supports at most one million numerical substeps.
pub fn step_motors(
    mut state: VehicleState,
    requested: [f64; 4],
    wind: &WindField,
    params: &VehicleParameters,
    dt: f64,
) -> Result<VehicleState, VehicleError> {
    params.validate()?;
    state.check_thrusts(params)?;
    let (command, _) = clip(requested, params)?;
    if !dt.is_finite() || dt < 0.0 {
        return Err(VehicleError::Invalid("duration"));
    }
    let start = state.translation.time();
    let end = start + dt;
    if !end.is_finite() {
        return Err(VehicleError::Numerical);
    }
    if dt > 0.0 && end <= start {
        return Err(VehicleError::ClockResolution);
    }
    substeps(start, end, params.max_substep, |t| {
        state = integrate(state, command, t, params, wind)?;
        Ok(())
    })?;
    Ok(state)
}

fn tracking_command(
    s: VehicleState,
    r: Sample,
    p: &VehicleParameters,
) -> Result<[f64; 4], VehicleError> {
    // Outer PD+feedforward produces the desired specific force in world axes.
    let dp = sub(
        r.state.position().components(),
        s.translation.position().components(),
    );
    let dv = sub(
        r.state.velocity().components(),
        s.translation.velocity().components(),
    );
    let a = add(
        add(scale(dp, 2.8), scale(dv, 2.7)),
        r.acceleration.components(),
    );
    let desired = finite(add(a, [0.0, 0.0, GRAVITY]))?;
    let length = norm(desired);
    if !length.is_finite() {
        return Err(VehicleError::Numerical);
    }
    // At zero force the preferred attitude is level. When the force points
    // along the heading axis, use world y to resolve the free yaw direction.
    let z = if length < 1e-10 {
        [0.0, 0.0, 1.0]
    } else {
        scale(desired, 1.0 / length)
    };
    let mut y = cross(z, [1.0, 0.0, 0.0]);
    if norm(y) < 1e-8 {
        y = cross(z, [0.0, 1.0, 0.0]);
    }
    let y = scale(y, 1.0 / norm(y));
    let target = [cross(y, z), y, z];
    let actual = axes(s.attitude);
    let error_world = scale(
        add(
            add(cross(actual[0], target[0]), cross(actual[1], target[1])),
            cross(actual[2], target[2]),
        ),
        0.5,
    );
    let kp = [100.0, 100.0, 49.0];
    let kd = [18.0, 18.0, 12.0];
    let momentum = std::array::from_fn(|i| s.body_rates[i] * p.inertia[i]);
    let torque = add(
        cross(s.body_rates, momentum),
        std::array::from_fn(|i| {
            p.inertia[i] * (kp[i] * dot(actual[i], error_world) - kd[i] * s.body_rates[i])
        }),
    );
    finite(allocate(dot(desired, actual[2]) * p.mass, torque, p))
}

fn record(
    s: VehicleState,
    r: Sample,
    commands: [f64; 4],
    saturated: [bool; 4],
) -> Result<FlightSample, VehicleError> {
    let [dx, dy, dz] = sub(
        r.state.position().components(),
        s.translation.position().components(),
    );
    let [vx, vy, vz] = sub(
        r.state.velocity().components(),
        s.translation.velocity().components(),
    );
    Ok(FlightSample {
        state: s,
        reference: r,
        position_error: Position::new(dx, dy, dz)?.norm()?,
        velocity_error: Velocity::new(vx, vy, vz)?.norm()?,
        motor_commands: commands,
        saturated,
    })
}

/// Tracks a reference from time zero to its exact endpoint. The controller is
/// refreshed every internal dynamics substep within each output interval.
/// Logs include time zero, the global output grid and the exact final time.
/// At most one million output intervals and one million integration steps
/// are supported per call. The initial translational state may be off-reference.
pub fn simulate_vehicle(
    reference: &(impl Reference + ?Sized),
    mut state: VehicleState,
    wind: &WindField,
    params: &VehicleParameters,
    log_step: f64,
) -> Result<Vec<FlightSample>, VehicleError> {
    params.validate()?;
    state.check_thrusts(params)?;
    positive(log_step, "log timestep")?;
    let duration = reference.duration();
    if state.translation.time() != 0.0 || !duration.is_finite() || duration < 0.0 {
        return Err(VehicleError::Invalid("reference or initial time"));
    }
    let intervals = count(duration, log_step)?;
    count(duration, params.max_substep)?;
    let mut out = Vec::new();
    out.try_reserve_exact(intervals as usize + 1)?;
    let mut commands = state.rotor_thrusts;
    out.push(record(state, reference.sample(0.0)?, commands, [false; 4])?);
    let mut steps = 0_u32;
    for index in 1..=intervals {
        let end = if index == intervals {
            duration
        } else {
            f64::from(index) * log_step
        };
        let start = state.translation.time();
        if end <= start {
            return Err(VehicleError::ClockResolution);
        }
        let mut saturated = [false; 4];
        substeps(start, end, params.max_substep, |t| {
            steps += 1;
            if steps > MAX_INTERVALS {
                return Err(VehicleError::TooManySteps);
            }
            let sample = reference.sample(state.translation.time())?;
            let (target, clipped) = clip(tracking_command(state, sample, params)?, params)?;
            commands = target;
            for i in 0..4 {
                saturated[i] |= clipped[i];
            }
            state = integrate(state, commands, t, params, wind)?;
            Ok(())
        })?;
        out.push(record(state, reference.sample(end)?, commands, saturated)?);
    }
    Ok(out)
}

#[cfg(test)]
#[path = "vehicle_tests.rs"]
mod tests;
