//! Analytic straight-line, rest-to-rest references in a fixed local Cartesian frame.

use common::{Acceleration, Limits, Position, State, Trajectory, Velocity, Waypoint};
use thiserror::Error;

pub mod advanced;
pub mod inspection;

const RELATIVE_TOLERANCE: f64 = 64.0 * f64::EPSILON;
const LIMIT_HEADROOM: f64 = 1.0 - 8.0 * f64::EPSILON;
const COORDINATE_ROUNDING_CAP: f64 = 1.0e-3;
const SUBNORMAL_SCALE: f64 = (1_u64 << 54) as f64;

/// Failure to plan a reference that can be represented in binary64.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum PlanError {
    /// A quantity or analytic state transition failed validation.
    #[error(transparent)]
    Representation(#[from] common::Error),
    /// Finite arithmetic lost too much precision for the specified property.
    #[error("insufficient binary64 precision for {0}")]
    PrecisionLoss(&'static str),
}

/// Plans a straight-line motion between two positions, starting and ending at rest.
///
/// Speed and net acceleration limits bound Euclidean magnitudes in m/s and m/s².
/// A short move accelerates and brakes. A longer move adds a constant-speed
/// interval between those phases. Coincident positions produce a zero-duration
/// trajectory.
///
/// The returned schedule is checked using the analytically propagated states. Each
/// endpoint position residual must be at most 64 binary64 machine epsilons times
/// that axis's requested displacement, plus allowance for rounding absolute
/// coordinates. That allowance is two units in the last place at the larger
/// endpoint magnitude, capped at 0.1% of the axis's displacement. Each terminal
/// velocity residual must be at most 64 epsilons times that axis's peak speed.
/// Computed acceleration and peak speed magnitudes must stay within the supplied
/// limits. A retry leaves a small margin below both scalar limits if the first
/// computed magnitudes exceed them.
///
/// # Errors
///
/// Returns [`PlanError`] if the displacement, switch times, or propagated motion
/// cannot be represented at the required accuracy.
pub fn plan(start: Waypoint, goal: Waypoint, limits: Limits) -> Result<Trajectory, PlanError> {
    let initial = State::new(start.position, Velocity::ZERO, 0.0)?;
    let [x0, y0, z0] = start.position.components();
    let [x1, y1, z1] = goal.position.components();
    let displacement = Position::new(x1 - x0, y1 - y0, z1 - z0)?;
    let distance = displacement.norm()?;

    let trajectory = if distance == 0.0 {
        Trajectory::new(initial, &[])?
    } else {
        let direction = displacement
            .components()
            .map(|component| component / distance);
        let speed = limits.max_speed();
        let acceleration = limits.max_acceleration();
        let mut trajectory = moving_trajectory(initial, distance, direction, speed, acceleration)?;
        if !within_limits(&trajectory, limits)? {
            trajectory = moving_trajectory(
                initial,
                distance,
                direction,
                speed * LIMIT_HEADROOM,
                acceleration * LIMIT_HEADROOM,
            )?;
            if !within_limits(&trajectory, limits)? {
                return Err(PlanError::PrecisionLoss("the motion limits"));
            }
        }
        verify_endpoint(&trajectory, goal.position, displacement)?;
        trajectory
    };

    tracing::debug!(
        distance_m = distance,
        duration_s = trajectory.duration(),
        segments = trajectory.segments().len(),
        "planned straight-line reference"
    );
    Ok(trajectory)
}

fn moving_trajectory(
    initial: State,
    distance: f64,
    direction: [f64; 3],
    speed: f64,
    acceleration: f64,
) -> Result<Trajectory, PlanError> {
    let root_distance = distance.sqrt();
    let root_acceleration = acceleration.sqrt();
    // Compare sqrt(distance) * sqrt(acceleration) with the speed limit
    // without overflowing the product or a quotient used in its place.
    let larger = root_distance.max(root_acceleration);
    let smaller = root_distance.min(root_acceleration);
    let needs_cruise = (larger >= 1.0 || speed < larger) && smaller > speed / larger;
    let (acceleration_end, braking_start, end, acceleration) = if needs_cruise {
        trapezoidal_schedule(distance, speed, acceleration)?
    } else {
        let acceleration_end = root_distance / root_acceleration;
        (
            acceleration_end,
            acceleration_end,
            2.0 * acceleration_end,
            acceleration,
        )
    };
    if !end.is_finite() {
        return Err(common::Error::NonFinite("reference duration").into());
    }
    if acceleration_end == 0.0 || acceleration == 0.0 {
        return Err(PlanError::PrecisionLoss("the phase durations"));
    }

    let [ax, ay, az] = direction.map(|component| component * acceleration);
    let accelerating = (acceleration_end, Acceleration::new(ax, ay, az)?);
    let braking = (end, Acceleration::new(-ax, -ay, -az)?);
    let trajectory = if braking_start > acceleration_end {
        let cruise = (braking_start, Acceleration::ZERO);
        Trajectory::new(initial, &[accelerating, cruise, braking])?
    } else {
        Trajectory::new(initial, &[accelerating, braking])?
    };
    Ok(trajectory)
}

fn trapezoidal_schedule(
    distance: f64,
    speed: f64,
    acceleration: f64,
) -> Result<(f64, f64, f64, f64), PlanError> {
    let minimum_ramp = speed / acceleration;
    // With equal ramps, the covered distance is cruise speed times braking start.
    let braking_start = (distance / speed).max(minimum_ramp);
    let mut end = braking_start + minimum_ramp;
    if !end.is_finite() {
        return Err(common::Error::NonFinite("reference duration").into());
    }
    if end == braking_start {
        return Err(PlanError::PrecisionLoss("the phase durations"));
    }

    // Round the absolute endpoint upward if necessary so the represented braking
    // interval permits stopping without exceeding the acceleration limit. Use
    // that same interval for the first ramp to retain rest and traveled distance.
    if end - braking_start < minimum_ramp {
        end = end.next_up();
    }
    if !end.is_finite() {
        return Err(common::Error::NonFinite("reference duration").into());
    }
    let ramp = (end - braking_start).min(braking_start);
    if ramp == braking_start {
        // At the triangular boundary, rounding can remove the cruise interval.
        end = 2.0 * ramp;
    }
    let acceleration = if ramp > minimum_ramp {
        speed / ramp
    } else {
        acceleration
    };
    Ok((ramp, braking_start, end, acceleration))
}

fn within_limits(trajectory: &Trajectory, limits: Limits) -> Result<bool, PlanError> {
    // The norm of an affine velocity is convex in time, so extrema on an
    // interval are bounded by the two endpoint speeds.
    for segment in trajectory.segments() {
        let acceleration = segment.acceleration();
        let speed = segment.start().velocity();
        if !within_magnitude(
            acceleration.components(),
            acceleration.norm()?,
            limits.max_acceleration(),
        ) || !within_magnitude(speed.components(), speed.norm()?, limits.max_speed())
        {
            return Ok(false);
        }
    }
    let speed = trajectory.end().velocity();
    Ok(within_magnitude(
        speed.components(),
        speed.norm()?,
        limits.max_speed(),
    ))
}

fn within_magnitude([x, y, z]: [f64; 3], norm: f64, limit: f64) -> bool {
    if norm > limit {
        return false;
    }
    if limit <= f64::MIN_POSITIVE {
        // Scale before the comparison so rounding a subnormal norm cannot hide
        // a limit violation. The unscaled result already bounds the components.
        (x * SUBNORMAL_SCALE)
            .hypot(y * SUBNORMAL_SCALE)
            .hypot(z * SUBNORMAL_SCALE)
            <= limit * SUBNORMAL_SCALE
    } else {
        true
    }
}

fn verify_endpoint(
    trajectory: &Trajectory,
    goal: Position,
    displacement: Position,
) -> Result<(), PlanError> {
    let end = trajectory.end();
    let start = trajectory.initial().position().components();
    let position = end.position().components();
    let goal = goal.components();
    let displacement = displacement.components();
    let velocity = end.velocity().components();
    let peak_velocity = trajectory
        .segments()
        .last()
        .ok_or(PlanError::PrecisionLoss("the moving phases"))?
        .start()
        .velocity()
        .components();

    for axis in 0..3 {
        let motion = displacement[axis].abs();
        let coordinate = start[axis].abs().max(goal[axis].abs());
        let coordinate_spacing = coordinate - coordinate.next_down();
        let rounding = (2.0 * coordinate_spacing).min(COORDINATE_ROUNDING_CAP * motion);
        if (position[axis] - goal[axis]).abs() > RELATIVE_TOLERANCE * motion + rounding {
            return Err(PlanError::PrecisionLoss("the final position"));
        }
        if velocity[axis].abs() > RELATIVE_TOLERANCE * peak_velocity[axis].abs() {
            return Err(PlanError::PrecisionLoss("the final velocity"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
