//! Plans a smooth 4D route around a building under altitude-dependent wind and
//! prints its timing, wind bounds and timed waypoints.

use common::{Limits, Position, Velocity, WindField};
use planner::advanced::{Bounds, Building, RouteOptions, WindConstraints, World, plan_route};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let start = Position::new(1.0, 3.0, 1.2)?;
    let goal = Position::new(7.0, 3.0, 1.2)?;
    let world = World::new(
        Bounds::new(Position::ZERO, Position::new(8.0, 6.0, 5.0)?)?,
        vec![Building::new(
            Position::new(3.0, 1.0, 0.0)?,
            Position::new(5.0, 5.0, 2.0)?,
        )?],
    )?;
    let wind = WindField::new(
        Velocity::new(0.8, 0.2, 0.0)?,
        [0.02, 0.0, 0.0],
        0.0,
        0.08,
        0.10,
        3.0,
    )?;
    let vehicle_limits = Limits::new(3.0, 2.5)?;
    let clearance = 0.35;
    let route = plan_route(
        &world,
        start,
        goal,
        Limits::new(2.0, 1.25)?,
        RouteOptions {
            cell_size: 1.0,
            clearance,
            wind: Some(WindConstraints {
                field: wind,
                max_command_acceleration: vehicle_limits.max_acceleration(),
                max_airspeed: Some(2.5),
            }),
            ..RouteOptions::default()
        },
    )?;
    let reference = &route.trajectory;
    let route_stats = route.metadata;
    println!(
        "Reference {:.3} m in {:.3} s across {} legs ({} expanded nodes)",
        route_stats.distance,
        route_stats.duration,
        reference.legs().len(),
        route_stats.expanded_nodes,
    );
    println!(
        "Reference peak ground speed {:.3} m/s and peak net acceleration {:.3} m/s²",
        route_stats.peak_ground_speed, route_stats.peak_net_acceleration,
    );
    if let (Some(airspeed), Some(command)) = (
        route_stats.peak_mean_airspeed_bound,
        route_stats.peak_mean_command_acceleration_bound,
    ) {
        println!("Mean-wind bounds {airspeed:.3} m/s airspeed and {command:.3} m/s² command");
    }

    println!("Timed waypoints (t s: x, y, z m)");
    let stamp = |time: f64, point: Position| {
        let [x, y, z] = point.components();
        println!("  {time:7.3}: ({x:.3}, {y:.3}, {z:.3})");
    };
    if let Some(first) = reference.legs().first() {
        stamp(first.start_time, first.start);
    }
    for leg in reference.legs() {
        stamp(leg.end_time, leg.goal);
    }
    Ok(())
}
