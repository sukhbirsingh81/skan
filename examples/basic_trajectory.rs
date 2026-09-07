//! Plan a rest-to-rest move and execute its accelerations on an ideal point mass.

use std::error::Error;

use common::{Limits, Position, Waypoint};
use planner::plan;
use simulator::simulate;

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
    let states = simulate(&trajectory, 0.7)?;

    println!("Open-loop point mass, local frame (+z up), nominal step 0.7 s");
    println!(
        "time (s) | reference p (m)          | simulated p (m)          | reference v (m/s)        | simulated v (m/s)"
    );
    for state in &states {
        let reference = trajectory.evaluate(state.time())?.state;
        println!(
            "{:8.4} | {} | {} | {} | {}",
            state.time(),
            vector(reference.position().components()),
            vector(state.position().components()),
            vector(reference.velocity().components()),
            vector(state.velocity().components())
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

    let end = states
        .last()
        .ok_or("simulation returned no initial state")?;
    let [x, y, z] = end.position().components();
    let [gx, gy, gz] = goal.position.components();
    println!(
        "Final simulated errors to goal and rest: {:.3e} m, {:.3e} m/s",
        Position::new(x - gx, y - gy, z - gz)?.norm()?,
        end.velocity().norm()?
    );
    Ok(())
}
