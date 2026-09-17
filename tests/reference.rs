//! Agreement of the planned reference with independently calculated scalar motion.

use common::{Acceleration, Limits, Position, Velocity, Waypoint};
use planner::plan;
use std::error::Error;

type TestResult = Result<(), Box<dyn Error>>;

fn point(x: f64, y: f64, z: f64) -> Result<Waypoint, common::Error> {
    Ok(Waypoint {
        position: Position::new(x, y, z)?,
    })
}

// Absolute floor for quantities near zero, plus a relative term at larger scales.
// These fixtures span metres and seconds of order 1–20.
fn close(actual: f64, expected: f64) {
    let tolerance = 2e-13 + 2e-13 * expected.abs();
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} vs {expected} (tolerance {tolerance})"
    );
}

#[test]
fn diagonal_reference_matches_independent_scalar_solution() -> TestResult {
    // The displacement (-3, 4, 12) has length 13 exactly.
    let start = point(1.0, -2.0, 0.5)?;
    let goal = point(-2.0, 2.0, 12.5)?;
    let limits = Limits::new(3.0, 2.0)?;
    let path = plan(start, goal, limits)?;
    let direction = [-3.0 / 13.0, 4.0 / 13.0, 12.0 / 13.0];
    let start_p = start.position.components();
    let cruise_end = 13.0 / 3.0;
    let finish = cruise_end + 1.5;
    close(path.duration(), finish);
    assert_eq!(path.segments().len(), 3);
    let mut times: Vec<f64> = (0..)
        .map(|step| f64::from(step) * 0.7)
        .take_while(|&time| time < path.duration())
        .chain(path.segments().iter().map(|segment| segment.end_time()))
        .collect();
    times.sort_unstable_by(f64::total_cmp);
    for segment in path.segments() {
        assert!(segment.acceleration().norm()? <= limits.max_acceleration());
        assert!(segment.start().velocity().norm()? <= limits.max_speed());
    }
    for t in times {
        let (travel, speed) = if t <= 1.5 {
            (t * t, 2.0 * t)
        } else if t <= cruise_end {
            (2.25 + 3.0 * (t - 1.5), 3.0)
        } else {
            let remaining = finish - t;
            (13.0 - remaining * remaining, 2.0 * remaining)
        };
        let sample = path.evaluate(t)?;
        for axis in 0..3 {
            close(
                sample.state.position().components()[axis],
                start_p[axis] + travel * direction[axis],
            );
            close(
                sample.state.velocity().components()[axis],
                speed * direction[axis],
            );
        }
        assert!(sample.acceleration.norm()? <= limits.max_acceleration());
        assert!(sample.state.velocity().norm()? <= limits.max_speed() + 2e-13);
    }
    Ok(())
}

#[test]
fn triangular_vertical_descent_reference() -> TestResult {
    let path = plan(
        point(2.0, 3.0, 5.0)?,
        point(2.0, 3.0, 3.0)?,
        Limits::new(8.0, 2.0)?,
    )?;
    close(path.duration(), 2.0);
    for (time, z, vz) in [(0.0, 5.0, 0.0), (1.0, 4.0, -2.0), (2.0, 3.0, 0.0)] {
        let state = path.evaluate(time)?.state;
        let [x, y, actual_z] = state.position().components();
        close(x, 2.0);
        close(y, 3.0);
        close(actual_z, z);
        close(state.velocity().components()[2], vz);
    }
    Ok(())
}

#[test]
fn stationary_move_has_no_segments() -> TestResult {
    let p = point(-3.0, 0.0, 4.0)?;
    let path = plan(p, p, Limits::new(2.0, 7.0)?)?;
    assert!(path.segments().is_empty());
    assert_eq!(path.duration(), 0.0);
    assert_eq!(path.end().position(), p.position);
    assert_eq!(path.end().velocity(), Velocity::ZERO);
    assert_eq!(path.evaluate(0.0)?.acceleration, Acceleration::ZERO);
    Ok(())
}
