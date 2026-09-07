use common::{Acceleration, Position, State, Trajectory, Velocity};

use super::{SimulationError, propagate, simulate};

#[test]
fn propagates_with_constant_acceleration_in_all_axes() -> Result<(), SimulationError> {
    let state = State::new(
        Position::new(1.0, -2.0, 3.0)?,
        Velocity::new(2.0, 2.0, -1.0)?,
        3.0,
    )?;
    let acceleration = Acceleration::new(4.0, -2.0, 0.25)?;

    assert_eq!(propagate(state, acceleration, 0.0)?, state);
    let end = propagate(state, acceleration, 2.0)?;
    assert_eq!(end.time(), 5.0);
    assert_eq!(end.position().components(), [13.0, -2.0, 1.5]);
    assert_eq!(end.velocity().components(), [10.0, -2.0, -0.5]);
    Ok(())
}

#[test]
fn propagates_with_requested_duration_when_the_timestamp_rounds() -> Result<(), SimulationError> {
    let initial_time = 1e16;
    let velocity = Velocity::new(1.0, 0.0, 0.0)?;
    let initial = State::new(Position::ZERO, velocity, initial_time)?;

    let end = propagate(initial, Acceleration::ZERO, 3.0)?;
    assert_eq!(end.position().components(), [3.0, 0.0, 0.0]);
    assert_eq!(end.velocity(), velocity);
    assert_eq!(end.time() - initial_time, 4.0);
    Ok(())
}

#[test]
fn rejects_invalid_or_unrepresentable_propagation() -> Result<(), SimulationError> {
    let state = State::new(Position::ZERO, Velocity::ZERO, f64::MAX)?;
    for duration in [-1.0, f64::NAN, f64::INFINITY] {
        assert!(matches!(
            propagate(state, Acceleration::ZERO, duration),
            Err(SimulationError::InvalidDuration)
        ));
    }
    assert!(matches!(
        propagate(state, Acceleration::ZERO, 1.0),
        Err(SimulationError::ClockResolution)
    ));
    assert!(matches!(
        propagate(state, Acceleration::ZERO, f64::MAX),
        Err(SimulationError::Dynamics(common::Error::NonFinite(_)))
    ));

    let velocity = Velocity::new(f64::MAX, 0.0, 0.0)?;
    let state = State::new(Position::ZERO, velocity, 0.0)?;
    assert!(matches!(
        propagate(state, Acceleration::ZERO, 2.0),
        Err(SimulationError::Dynamics(common::Error::NonFinite(_)))
    ));
    Ok(())
}

#[test]
fn samples_global_ticks_and_splits_at_switches_and_final_time() -> Result<(), SimulationError> {
    let initial = State::new(Position::ZERO, Velocity::ZERO, 0.0)?;
    let first = Acceleration::new(2.0, 0.0, 0.0)?;
    let second = Acceleration::new(-4.0, 2.0, 0.0)?;
    let trajectory = Trajectory::new(
        initial,
        &[(0.625, first), (1.125, second), (1.375, Acceleration::ZERO)],
    )?;

    let samples = simulate(&trajectory, 0.25)?;
    let times: Vec<_> = samples.iter().map(|state| state.time()).collect();
    assert_eq!(
        times,
        [0.0, 0.25, 0.5, 0.625, 0.75, 1.0, 1.125, 1.25, 1.375]
    );
    assert_eq!(samples[3].position().components(), [0.390625, 0.0, 0.0]);
    assert_eq!(samples[3].velocity().components(), [1.25, 0.0, 0.0]);
    assert_eq!(samples[6].position().components(), [0.515625, 0.25, 0.0]);
    assert_eq!(samples[8].position().components(), [0.328125, 0.5, 0.0]);
    assert_eq!(samples[8].velocity().components(), [-0.75, 1.0, 0.0]);
    Ok(())
}

#[test]
fn retains_adjacent_times_and_deduplicates_coincident_times() -> Result<(), SimulationError> {
    let initial = State::new(Position::ZERO, Velocity::ZERO, 0.0)?;
    let zero = Acceleration::ZERO;
    let trajectory = Trajectory::new(initial, &[(0.2, zero), (0.3, zero), (0.4, zero)])?;

    let samples = simulate(&trajectory, 0.1)?;
    let times: Vec<_> = samples.iter().map(|state| state.time()).collect();
    assert_eq!(times, [0.0, 0.1, 0.2, 0.3, 0.3_f64.next_up(), 0.4]);
    Ok(())
}

#[test]
fn carries_propagated_state_across_samples_and_switches() -> Result<(), SimulationError> {
    let x = (1_u64 << 54) as f64;
    let position = Position::new(x, 0.0, 0.0)?;
    let velocity = Velocity::new(1.0, 0.0, 0.0)?;
    let initial = State::new(position, velocity, 0.0)?;
    let zero = Acceleration::ZERO;
    let trajectory = Trajectory::new(initial, &[(4.0, zero), (5.0, zero)])?;

    // At this magnitude, a one-metre update rounds away, but four metres do not.
    let samples = simulate(&trajectory, 1.0)?;
    assert_eq!(trajectory.end().position().components()[0], x + 4.0);
    assert_eq!(samples[5].position(), position);
    assert_eq!(samples[5].time(), 5.0);
    Ok(())
}

#[test]
fn handles_empty_schedules_and_rejects_invalid_sampling_timesteps() -> Result<(), SimulationError> {
    let initial = State::new(Position::ZERO, Velocity::ZERO, 0.0)?;
    let trajectory = Trajectory::new(initial, &[])?;

    assert_eq!(simulate(&trajectory, 0.5)?, [initial]);
    for timestep in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        assert!(matches!(
            simulate(&trajectory, timestep),
            Err(SimulationError::InvalidTimestep)
        ));
    }
    Ok(())
}

#[test]
fn rejects_excessive_samples_and_accepts_long_finite_timesteps() -> Result<(), SimulationError> {
    let initial = State::new(Position::ZERO, Velocity::ZERO, 0.0)?;
    let trajectory = Trajectory::new(initial, &[(f64::MAX, Acceleration::ZERO)])?;
    assert!(matches!(
        simulate(&trajectory, 1.0),
        Err(SimulationError::TooManySamples)
    ));
    let timestep = f64::MAX * 0.75;
    let samples = simulate(&trajectory, timestep)?;
    let times: Vec<_> = samples.iter().map(|state| state.time()).collect();
    assert_eq!(times, [0.0, timestep, f64::MAX]);
    Ok(())
}
