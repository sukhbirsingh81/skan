use super::*;

fn waypoint(x: f64, y: f64, z: f64) -> Result<Waypoint, common::Error> {
    Ok(Waypoint {
        position: Position::new(x, y, z)?,
    })
}

fn assert_close(actual: f64, expected: f64, scale: f64) {
    assert!(
        (actual - expected).abs() <= RELATIVE_TOLERANCE * scale,
        "expected {expected:e}, got {actual:e} at scale {scale:e}"
    );
}

#[test]
fn stationary_move_has_only_its_initial_state() -> Result<(), PlanError> {
    let start = waypoint(5.0, -3.0, 2.0)?;
    let trajectory = plan(start, start, Limits::new(3.0, 2.0)?)?;
    assert!(trajectory.segments().is_empty());
    assert_eq!(trajectory.duration(), 0.0);
    let sample = trajectory.evaluate(0.0)?;
    assert_eq!(sample.state.position(), start.position);
    assert_eq!(sample.state.velocity(), Velocity::ZERO);
    assert_eq!(sample.acceleration, Acceleration::ZERO);
    assert_eq!(trajectory.evaluate(1.0), Err(common::Error::InvalidTime));
    Ok(())
}

#[test]
fn triangular_motion_follows_the_euclidean_displacement() -> Result<(), PlanError> {
    let start = waypoint(2.0, 3.0, -1.0)?;
    let goal = waypoint(-1.0, 7.0, -1.0)?;
    let trajectory = plan(start, goal, Limits::new(5.0, 2.0)?)?;
    let segments = trajectory.segments();
    assert_eq!(segments.len(), 2);
    assert_close(trajectory.duration(), 2.0 * 2.5_f64.sqrt(), 4.0);

    let midpoint = trajectory.evaluate(segments[0].end_time())?;
    let [x, y, z] = midpoint.state.position().components();
    assert_close(x, 0.5, 3.0);
    assert_close(y, 5.0, 4.0);
    assert_eq!(z, -1.0);
    assert_close(midpoint.state.velocity().norm()?, 10.0_f64.sqrt(), 5.0);
    let [ax, ay, az] = segments[0].acceleration().components();
    assert_close(ax, -1.2, 2.0);
    assert_close(ay, 1.6, 2.0);
    assert_eq!(az, 0.0);

    let [x, y, z] = trajectory.end().position().components();
    assert_close(x, -1.0, 3.0);
    assert_close(y, 7.0, 4.0);
    assert_eq!(z, -1.0);
    assert_close(trajectory.end().velocity().norm()?, 0.0, 5.0);
    Ok(())
}

#[test]
fn cruise_switch_is_continuous_at_the_triangular_boundary() -> Result<(), PlanError> {
    let start = waypoint(0.0, 0.0, 0.0)?;
    let limits = Limits::new(4.0, 2.0)?;
    let below = plan(start, waypoint(8.0 - 1e-9, 0.0, 0.0)?, limits)?;
    let boundary = plan(start, waypoint(8.0, 0.0, 0.0)?, limits)?;
    let above = plan(start, waypoint(8.0 + 1e-9, 0.0, 0.0)?, limits)?;
    assert_eq!(below.segments().len(), 2);
    assert_eq!(boundary.segments().len(), 2);
    assert_eq!(above.segments().len(), 3);
    assert_close(boundary.duration(), 4.0, 4.0);
    assert!(boundary.duration() - below.duration() < 1e-9);
    assert!(above.duration() - boundary.duration() < 1e-9);
    Ok(())
}

#[test]
fn trapezoidal_motion_is_continuous_and_respects_magnitude_limits() -> Result<(), PlanError> {
    let start = waypoint(1.0, -2.0, 3.0)?;
    let goal = waypoint(3.0, -5.0, 9.0)?;
    let limits = Limits::new(2.0, 1.5)?;
    let trajectory = plan(start, goal, limits)?;
    assert_eq!(trajectory.segments().len(), 3);
    let [accelerating, cruising, braking] = trajectory.segments() else {
        unreachable!();
    };
    assert_close(accelerating.end_time(), 4.0 / 3.0, 2.0);
    assert_close(cruising.end_time(), 3.5, 4.0);
    assert_close(trajectory.duration(), 3.5 + 4.0 / 3.0, 5.0);

    for [left, right] in [[accelerating, cruising], [cruising, braking]] {
        let time = left.end_time();
        let sample = trajectory.evaluate(time)?;
        assert_eq!(
            sample.state,
            left.start().advance_to(time, left.acceleration())?
        );
        assert_eq!(sample.state, right.start());
        assert_eq!(sample.acceleration, right.acceleration());
    }
    for index in 0..=100 {
        let time = trajectory.duration() * (f64::from(index) / 100.0);
        let sample = trajectory.evaluate(time)?;
        assert!(sample.state.velocity().norm()? <= limits.max_speed());
        assert!(sample.acceleration.norm()? <= limits.max_acceleration());
    }
    let end = trajectory.evaluate(trajectory.duration())?;
    assert_eq!(end.acceleration, Acceleration::ZERO);
    assert_close(end.state.velocity().norm()?, 0.0, 2.0);
    for axis in 0..3 {
        assert_close(
            end.state.position().components()[axis],
            goal.position.components()[axis],
            7.0,
        );
    }
    Ok(())
}

#[test]
fn long_cruises_keep_equal_represented_ramps() -> Result<(), PlanError> {
    for (distance, speed, acceleration) in [(100.0, 1.0, 9.81), (12345.0, 3.7, 2.13)] {
        let trajectory = plan(
            waypoint(0.0, 0.0, 0.0)?,
            waypoint(distance, 0.0, 0.0)?,
            Limits::new(speed, acceleration)?,
        )?;
        let [accelerating, cruising, braking] = trajectory.segments() else {
            panic!("expected a cruise interval");
        };
        assert_eq!(
            accelerating.end_time(),
            braking.end_time() - cruising.end_time()
        );
        assert_close(
            trajectory.end().position().components()[0],
            distance,
            distance,
        );
        assert_close(trajectory.end().velocity().norm()?, 0.0, speed);
    }
    Ok(())
}

#[test]
fn accommodates_endpoint_rounding_at_an_absolute_offset() -> Result<(), PlanError> {
    let start = waypoint(
        8.619_118_171_926_118,
        6.982_336_584_555_345,
        -0.178_396_824_102_861_73,
    )?;
    let goal = waypoint(
        8.531_076_061_390_095,
        68.249_484_629_534_6,
        8.886_083_344_260_129,
    )?;
    let limits = Limits::new(8.646_519_190_999_486, 8.514_814_313_444_745)?;
    let trajectory = plan(start, goal, limits)?;
    assert_close(
        trajectory.end().position().components()[0],
        goal.position.components()[0],
        8.7,
    );

    let absolute = 1.0e12;
    let trajectory = plan(
        waypoint(absolute, 0.0, -absolute)?,
        waypoint(absolute + 1.25, 30.0, -absolute + 2.0)?,
        Limits::new(1.95, 2.7)?,
    )?;
    let [x, y, z] = trajectory.end().position().components();
    assert!((x - (absolute + 1.25)).abs() <= 2.0 * (absolute.next_up() - absolute));
    assert_close(y, 30.0, 30.0);
    assert!((z - (-absolute + 2.0)).abs() <= 2.0 * (absolute.next_up() - absolute));
    Ok(())
}

#[test]
fn scale_safe_triangular_timing_avoids_squaring_or_dividing_raw_values() -> Result<(), PlanError> {
    for (distance, acceleration) in [(1e-200, 1e200), (1e200, 1e-200)] {
        let trajectory = plan(
            waypoint(0.0, 0.0, 0.0)?,
            waypoint(distance, 0.0, 0.0)?,
            Limits::new(2.0, acceleration)?,
        )?;
        assert_eq!(trajectory.segments().len(), 2);
        assert_close(trajectory.duration(), 2.0 * distance, distance);
        assert_close(
            trajectory.end().position().components()[0],
            distance,
            distance,
        );
        assert_close(trajectory.end().velocity().norm()?, 0.0, 1.0);
    }
    Ok(())
}

#[test]
fn rejects_unresolved_phases_and_axis_motion() -> Result<(), PlanError> {
    let start = waypoint(0.0, 0.0, 0.0)?;
    assert!(matches!(
        plan(start, waypoint(1e20, 0.0, 0.0)?, Limits::new(1.0, 1.0)?),
        Err(PlanError::PrecisionLoss("the phase durations"))
    ));
    assert!(matches!(
        plan(
            start,
            waypoint(1e200, 1e-200, 0.0)?,
            Limits::new(2.0, 1e-200)?
        ),
        Err(PlanError::PrecisionLoss("the final position"))
    ));
    let offset = (1_u64 << 53) as f64;
    assert!(matches!(
        plan(
            waypoint(offset, 0.0, 0.0)?,
            waypoint(offset + 2.0, 0.0, 0.0)?,
            Limits::new(2.0, 0.5)?
        ),
        Err(PlanError::PrecisionLoss("the final position"))
    ));
    Ok(())
}

#[test]
fn rejects_overflow_in_displacement() -> Result<(), PlanError> {
    let result = plan(
        waypoint(-f64::MAX, 0.0, 0.0)?,
        waypoint(f64::MAX, 0.0, 0.0)?,
        Limits::new(1.0, 1.0)?,
    );
    assert!(matches!(
        result,
        Err(PlanError::Representation(common::Error::NonFinite(_)))
    ));
    Ok(())
}

#[test]
fn rejects_subnormal_acceleration_that_rounds_down_to_the_limit() -> Result<(), PlanError> {
    let quantum = f64::from_bits(1);
    let result = plan(
        waypoint(0.0, 0.0, 0.0)?,
        waypoint(2.0 * quantum, 2.0 * quantum, 2.0 * quantum)?,
        Limits::new(1.0, 3.0 * quantum)?,
    );
    assert!(matches!(
        result,
        Err(PlanError::PrecisionLoss("the motion limits"))
    ));
    Ok(())
}

#[test]
fn compares_a_subnormal_speed_limit_before_rounding_the_triangular_peak() -> Result<(), PlanError> {
    let quantum = f64::from_bits(1);
    let trajectory = plan(
        waypoint(quantum, 0.0, 0.0)?,
        waypoint(2.0 * quantum, 0.0, 0.0)?,
        Limits::new(quantum, 2.0 * quantum)?,
    )?;
    assert_eq!(trajectory.segments().len(), 3);
    assert_eq!(trajectory.duration(), 1.5);
    assert_eq!(trajectory.end().position().components()[0], 2.0 * quantum);
    assert_eq!(trajectory.end().velocity(), Velocity::ZERO);
    Ok(())
}
