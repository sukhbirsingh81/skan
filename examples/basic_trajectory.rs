//! Plan a rest-to-rest move and print its time-parameterized reference.

use std::error::Error;

use common::{Limits, Position, Waypoint};
use planner::plan;

fn vector([x, y, z]: [f64; 3]) -> String {
    format!("({x:7.3},{y:7.3},{z:7.3})")
}

fn main() -> Result<(), Box<dyn Error>> {
    let start = Waypoint {
        position: Position::new(1.0, -2.0, 0.5)?,
    };
    let goal = Waypoint {
        position: Position::new(-2.0, 2.0, 12.5)?,
    };
    let limits = Limits::new(3.0, 2.0)?;
    let trajectory = plan(start, goal, limits)?;

    let step = 0.7;
    let mut times: Vec<f64> = (0..)
        .map(|index| f64::from(index) * step)
        .take_while(|&time| time < trajectory.duration())
        .chain(trajectory.segments().iter().map(|s| s.end_time()))
        .collect();
    times.sort_unstable_by(f64::total_cmp);
    times.dedup();

    println!("4D reference, local frame (+z up), nominal step {step} s plus segment switches");
    println!(
        "time (s) | position (m)             | velocity (m/s)           | acceleration (m/s²)"
    );
    for time in times {
        let sample = trajectory.evaluate(time)?;
        println!(
            "{time:8.4} | {} | {} | {}",
            vector(sample.state.position().components()),
            vector(sample.state.velocity().components()),
            vector(sample.acceleration.components())
        );
    }

    // Velocity is affine per segment, so its norm attains a maximum at a boundary.
    let mut peak_speed = trajectory.end().velocity().norm()?;
    let mut peak_acceleration = 0.0_f64;
    for segment in trajectory.segments() {
        peak_speed = peak_speed.max(segment.start().velocity().norm()?);
        peak_acceleration = peak_acceleration.max(segment.acceleration().norm()?);
    }
    let within_limits =
        peak_speed <= limits.max_speed() && peak_acceleration <= limits.max_acceleration();
    println!(
        "Reference peaks: {peak_speed:.6} / {:.6} m/s, {peak_acceleration:.6} / {:.6} m/s² (within limits: {within_limits})",
        limits.max_speed(),
        limits.max_acceleration()
    );

    let end = trajectory.end();
    let [x, y, z] = end.position().components();
    let [gx, gy, gz] = goal.position.components();
    println!(
        "Reference ends at t = {:.4} s with errors to goal and rest: {:.3e} m, {:.3e} m/s",
        end.time(),
        Position::new(x - gx, y - gy, z - gz)?.norm()?,
        end.velocity().norm()?
    );
    Ok(())
}
