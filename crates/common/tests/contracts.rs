//! Validation, analytic evaluation and boundary conventions.

use common::{Acceleration, Error, Limits, Position, State, Trajectory, Velocity};

fn origin() -> Result<State, Error> {
    State::new(Position::ZERO, Velocity::ZERO, 0.0)
}

#[test]
fn validates_coordinates_limits_and_times() -> Result<(), Error> {
    for x in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert!(Position::new(1.0, x, 0.0).is_err());
        assert!(Velocity::new(x, 0.0, 0.0).is_err());
        assert!(Acceleration::new(0.0, 0.0, x).is_err());
        assert!(Limits::new(x, 1.0).is_err());
        assert!(Limits::new(1.0, x).is_err());
        assert!(State::new(Position::ZERO, Velocity::ZERO, x).is_err());
        assert!(Trajectory::new(origin()?, &[(x, Acceleration::ZERO)]).is_err());
    }
    for x in [0.0, -1.0] {
        assert!(Limits::new(x, 2.0).is_err());
        assert!(Limits::new(2.0, x).is_err());
    }
    assert!(State::new(Position::ZERO, Velocity::ZERO, -1.0).is_err());
    assert!(Trajectory::new(origin()?.advance_to(1.0, Acceleration::ZERO)?, &[]).is_err());
    assert!(Trajectory::new(origin()?, &[(1.0, Acceleration::ZERO); 2]).is_err());
    Ok(())
}

#[test]
fn evaluates_half_open_segments_and_closed_endpoint() -> Result<(), Error> {
    let up = Acceleration::new(0.0, 0.0, 2.0)?;
    let down = Acceleration::new(0.0, 0.0, -2.0)?;
    let t = Trajectory::new(origin()?, &[(2.0, up), (4.0, down)])?;
    let middle = t.evaluate(2.0)?;
    assert_eq!(middle.acceleration, down);
    assert_eq!(middle.state.position().components(), [0.0, 0.0, 4.0]);
    assert_eq!(middle.state.velocity().components(), [0.0, 0.0, 4.0]);
    assert_eq!(t.evaluate(1.5)?.acceleration, up);
    assert_eq!(t.end().position().components(), [0.0, 0.0, 8.0]);
    assert_eq!(t.end().velocity(), Velocity::ZERO);
    assert_eq!(t.evaluate(4.0)?.acceleration, Acceleration::ZERO);
    let empty = Trajectory::new(origin()?, &[])?;
    assert_eq!(empty.evaluate(0.0)?.state, origin()?);
    for time in [-1.0, 4.01, f64::NAN, f64::INFINITY] {
        assert!(t.evaluate(time).is_err());
        assert!(empty.evaluate(time).is_err());
    }
    Ok(())
}

#[test]
fn rejects_overflow_including_between_finite_endpoints() -> Result<(), Error> {
    let start = State::new(
        Position::new(1.7e308, 0.0, 0.0)?,
        Velocity::new(6e307, 0.0, 0.0)?,
        0.0,
    )?;
    assert!(
        start
            .advance_to(2.0, Acceleration::new(-6e307, 0.0, 0.0)?)
            .is_err()
    );
    assert!(
        origin()?
            .advance_to(4.0, Acceleration::new(1e308, 0.0, 0.0)?)
            .is_err()
    );
    assert!(Velocity::new(f64::MAX, f64::MAX, 0.0)?.norm().is_err());
    Ok(())
}

#[test]
fn preserves_mean_velocity_under_cancellation_and_at_subnormal_scale() -> Result<(), Error> {
    let start = State::new(Position::ZERO, Velocity::new(-1e15, 0.0, 0.0)?, 0.0)?;
    let end = start.advance_to(1e16, Acceleration::new(0.2, 0.0, 0.0)?)?;
    // For the binary64 input 0.2, the exact residual displacement rounds to this value.
    assert!((end.position().components()[0] - 555_111_512_312_578.25).abs() <= 0.125);
    let quantum = f64::from_bits(1);
    let end = origin()?.advance_to(1.25, Acceleration::new(quantum, 0.0, 0.0)?)?;
    assert_eq!(end.position().components()[0], quantum);
    // A half-quantum displacement from an odd coordinate rounds to the even neighbor.
    let odd_start = State::new(
        Position::new(quantum, 0.0, 0.0)?,
        Velocity::new(quantum, 0.0, 0.0)?,
        0.0,
    )?;
    let even_end = odd_start.advance_to(1.0, Acceleration::new(-quantum, 0.0, 0.0)?)?;
    assert_eq!(even_end.position().components()[0], 2.0 * quantum);
    assert_eq!(
        Velocity::new(quantum, quantum, quantum)?.norm()?,
        2.0 * quantum
    );
    Ok(())
}
