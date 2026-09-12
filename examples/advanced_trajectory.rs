//! Runs the same obstacle and wind scenario through both point-mass controllers
//! and the rigid-body model. All outputs describe this simulation.

use common::{Limits, Position, State, Velocity, WindField};
use planner::advanced::{Bounds, Building, RouteOptions, WindConstraints, World, plan_route};
use simulator::{
    control::{MpcMode, MpcOptions, simulate_mpc},
    vehicle::{VehicleParameters, VehicleState, simulate_vehicle},
};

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
    let plant_limits = Limits::new(3.0, 2.5)?;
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
                max_command_acceleration: plant_limits.max_acceleration(),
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

    let initial = State::new(Position::new(1.1, 2.9, 1.25)?, Velocity::ZERO, 0.0)?;
    let log_step = 0.1;
    for mode in [MpcMode::Nominal, MpcMode::Tube] {
        let run = simulate_mpc(
            reference,
            initial,
            plant_limits,
            &wind,
            &MpcOptions {
                timestep: log_step,
                horizon_steps: 12,
                mode,
                ..MpcOptions::default()
            },
        )?;
        let stats = run.diagnostics;
        println!(
            "{mode:?} MPC final error {:.3} m, position RMSE {:.3} m, {} speed violations, {} iteration-limited updates",
            stats.final_position_error,
            stats.position_rmse,
            stats.speed_violations,
            stats.iteration_limit_steps,
        );
        if let Some(tube) = run.tube {
            println!(
                "Tube endpoint radii {:.5} m and {:.5} m/s about the nominal state",
                tube.position_error, tube.velocity_error,
            );
        }
    }

    let params = VehicleParameters::default();
    let flight = simulate_vehicle(
        reference,
        VehicleState::hover(initial, &params)?,
        &wind,
        &params,
        log_step,
    )?;
    let position_rmse =
        (flight.iter().map(|s| s.position_error.powi(2)).sum::<f64>() / flight.len() as f64).sqrt();
    let clipped = flight
        .iter()
        .filter(|sample| sample.saturated.into_iter().any(|flag| flag))
        .count();
    let final_error = flight.last().map_or(0.0, |sample| sample.position_error);
    println!(
        "Rigid body final error {final_error:.3} m, position RMSE {position_rmse:.3} m, {clipped} output intervals with rotor clipping",
    );
    Ok(())
}
