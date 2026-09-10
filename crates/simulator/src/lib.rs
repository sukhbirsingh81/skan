//! Open-loop point-mass simulation under piecewise constant net accelerations.

pub mod vehicle;

use std::collections::TryReserveError;

use common::{Acceleration, State, Trajectory};
use thiserror::Error;

pub mod control;

const MAX_SAMPLE_COUNT: u32 = 1_000_000;

/// Failure to advance the point mass or collect its simulated states.
#[derive(Debug, Error)]
pub enum SimulationError {
    /// A propagation duration must be finite and nonnegative.
    #[error("propagation duration must be finite and nonnegative")]
    InvalidDuration,
    /// A nominal sampling timestep must be finite and strictly positive.
    #[error("sampling timestep must be finite and positive")]
    InvalidTimestep,
    /// The requested advance cannot increase the elapsed time.
    #[error("step is too small to advance the elapsed time")]
    ClockResolution,
    /// The requested output exceeds the simulator's sample count limit.
    #[error("simulation requires more than {MAX_SAMPLE_COUNT} samples")]
    TooManySamples,
    /// The simulator could not allocate storage for the samples.
    #[error("could not allocate storage for simulation samples")]
    SampleAllocation(#[from] TryReserveError),
    /// A state transition failed its time or finite arithmetic checks.
    #[error(transparent)]
    Dynamics(#[from] common::Error),
}

/// Advances a point mass under constant net acceleration for `dt` seconds.
///
/// A zero duration returns the original state. The analytic transition uses
/// `dt` directly. The returned timestamp is the binary64 sum of the starting
/// time and `dt`, which must be finite and increase for a positive duration.
/// Rounding can make the difference between successive timestamps differ from
/// the durations passed to successive calls.
pub fn propagate(
    state: State,
    acceleration: Acceleration,
    dt: f64,
) -> Result<State, SimulationError> {
    if !dt.is_finite() || dt < 0.0 {
        return Err(SimulationError::InvalidDuration);
    }
    if dt == 0.0 {
        return Ok(state);
    }
    let end_time = state.time() + dt;
    if end_time == state.time() {
        return Err(SimulationError::ClockResolution);
    }
    if !end_time.is_finite() {
        return Err(common::Error::NonFinite("end time").into());
    }
    let start_at_zero = State::new(state.position(), state.velocity(), 0.0)?;
    let end = start_at_zero.advance_to(dt, acceleration)?;
    Ok(State::new(end.position(), end.velocity(), end_time)?)
}

/// Executes the trajectory's acceleration schedule by propagating an independent state.
///
/// Returns the initial state, states at positive integer multiples of `timestep`
/// within the trajectory, and states at every segment end, including the final
/// time. Coincident binary64 times produce a single sample. Segment boundaries
/// preserve their exact stored times, including when close to a nominal sample.
/// A zero-duration trajectory returns only its initial state. At most 1,000,000
/// samples can be collected in one call. Rounding accumulates across successive
/// advances, so a simulated state can differ from direct trajectory evaluation.
pub fn simulate(trajectory: &Trajectory, timestep: f64) -> Result<Vec<State>, SimulationError> {
    if !timestep.is_finite() || timestep <= 0.0 {
        return Err(SimulationError::InvalidTimestep);
    }

    let duration = trajectory.duration();
    let segments = trajectory.segments();
    if segments.len() >= MAX_SAMPLE_COUNT as usize
        || nominal_time(timestep, MAX_SAMPLE_COUNT - 1, duration) < duration
    {
        return Err(SimulationError::TooManySamples);
    }

    let mut state = trajectory.initial();
    let mut samples = Vec::new();
    append_sample(&mut samples, state)?;
    let mut sample_index = 1;
    let mut next_nominal_time = nominal_time(timestep, sample_index, duration);

    for segment in segments {
        let end_time = segment.end_time();
        loop {
            let time = next_nominal_time.min(end_time);
            if time <= state.time() {
                return Err(SimulationError::ClockResolution);
            }
            state = state.advance_to(time, segment.acceleration())?;
            append_sample(&mut samples, state)?;
            if time == next_nominal_time && time < duration {
                sample_index += 1;
                next_nominal_time = nominal_time(timestep, sample_index, duration);
            }
            if time == end_time {
                break;
            }
        }
    }
    Ok(samples)
}

fn nominal_time(timestep: f64, index: u32, duration: f64) -> f64 {
    let multiplier = f64::from(index);
    let final_interval = duration / multiplier;
    // Compare before multiplying so that a tick beyond the end cannot overflow.
    // At equality, the rounded quotient alone cannot establish which time is earlier.
    if timestep > final_interval
        || (timestep == final_interval && timestep.mul_add(multiplier, -duration) >= 0.0)
    {
        duration
    } else {
        timestep * multiplier
    }
}

fn append_sample(samples: &mut Vec<State>, state: State) -> Result<(), SimulationError> {
    if samples.len() == MAX_SAMPLE_COUNT as usize {
        return Err(SimulationError::TooManySamples);
    }
    samples.try_reserve(1)?;
    samples.push(state);
    Ok(())
}

#[cfg(test)]
mod tests;
