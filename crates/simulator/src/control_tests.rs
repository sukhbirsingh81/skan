use common::{Position, Trajectory, Velocity};

use super::*;

fn state(p: Vector, v: Vector, time: f64) -> Result<State, common::Error> {
    State::new(
        Position::new(p[0], p[1], p[2])?,
        Velocity::new(v[0], v[1], v[2])?,
        time,
    )
}

#[test]
fn single_step_matches_the_analytic_quadratic_minimum() -> Result<(), ControlError> {
    let reference = Trajectory::new(state(ZERO, ZERO, 0.0)?, &[])?;
    let initial = state([1.0, -0.25, 0.5], ZERO, 0.0)?;
    let options = MpcOptions {
        timestep: 0.2,
        horizon_steps: 1,
        settling_time: 0.2,
        position_weight: 4.0,
        velocity_weight: 2.0,
        acceleration_weight: 0.5,
        terminal_weight: 3.0,
        solver_tolerance: 1e-11,
        ..MpcOptions::default()
    };
    let run = simulate_mpc(
        &reference,
        initial,
        Limits::new(10.0, 10.0)?,
        &WindField::calm(),
        &options,
    )?;
    let step = &run.steps[0];
    let h = run.timestep;
    let b = 0.5 * h * h;
    let wp = options.position_weight * options.terminal_weight;
    let wv = options.velocity_weight * options.terminal_weight;
    let gain = -wp * b / (options.acceleration_weight + wp * b * b + wv * h * h);
    assert!(
        norm(sub(
            step.command.components(),
            scale(initial.position().components(), gain)
        ))? < 1e-9
    );
    assert_eq!(step.solver.status, SolverStatus::Converged);
    assert_eq!(step.state, step.nominal_state);
    Ok(())
}

#[test]
fn preview_changes_the_action_before_a_reference_switch() -> Result<(), ControlError> {
    let initial = state(ZERO, ZERO, 0.0)?;
    let reference = Trajectory::new(
        initial,
        &[
            (0.25, Acceleration::ZERO),
            (0.75, Acceleration::new(1.0, 0.0, 0.0)?),
        ],
    )?;
    let wind = WindField::calm();
    let limits = Limits::new(3.0, 3.0)?;
    let short_options = MpcOptions {
        horizon_steps: 1,
        ..MpcOptions::default()
    };
    let long_options = MpcOptions {
        horizon_steps: 8,
        ..short_options
    };
    let short = simulate_mpc(&reference, initial, limits, &wind, &short_options)?;
    let long = simulate_mpc(&reference, initial, limits, &wind, &long_options)?;
    assert_eq!(short.steps[0].command, Acceleration::ZERO);
    assert!(long.steps[0].command.components()[0] > 0.02);
    assert_eq!(
        long.steps.last().map(|step| step.state.time()),
        Some(reference.duration())
    );
    Ok(())
}

#[test]
fn constrained_tracking_reduces_three_axis_initial_offset() -> Result<(), ControlError> {
    let initial = state([1.0, 1.2, -0.5], ZERO, 0.0)?;
    let reference = Trajectory::new(state(ZERO, ZERO, 0.0)?, &[])?;
    let limits = Limits::new(0.5, 0.8)?;
    let options = MpcOptions {
        settling_time: 7.0,
        ..MpcOptions::default()
    };
    let run = simulate_mpc(&reference, initial, limits, &WindField::calm(), &options)?;
    assert!(
        run.diagnostics.final_position_error < 0.025,
        "{:?}",
        run.diagnostics
    );
    assert!(run.diagnostics.max_command > 0.79);
    assert!(run.diagnostics.max_speed > 0.49);
    assert_eq!(run.diagnostics.speed_violations, 0);
    assert!(run.steps.iter().all(|step| {
        step.solver.max_predicted_speed <= limits.max_speed() + 1e-12
            && step.solver.max_nominal_acceleration <= limits.max_acceleration() + 1e-12
    }));
    Ok(())
}

#[test]
fn predicted_speed_ball_binds_before_the_command_ball() -> Result<(), ControlError> {
    let initial = state(ZERO, [0.8, 0.0, 0.0], 0.0)?;
    let reference = Trajectory::new(state([10.0, 0.0, 0.0], ZERO, 0.0)?, &[])?;
    let options = MpcOptions {
        timestep: 0.2,
        horizon_steps: 1,
        settling_time: 0.2,
        max_iterations: 500,
        ..MpcOptions::default()
    };
    let run = simulate_mpc(
        &reference,
        initial,
        Limits::new(1.0, 2.0)?,
        &WindField::calm(),
        &options,
    )?;
    assert!((run.steps[0].command.components()[0] - 1.0).abs() < 1e-5);
    assert!((run.steps[0].solver.max_predicted_speed - 1.0).abs() < 1e-6);
    Ok(())
}

#[test]
fn iteration_limit_returns_checked_feasible_plan() -> Result<(), ControlError> {
    let initial = state([3.0, 4.0, 5.0], ZERO, 0.0)?;
    let reference = Trajectory::new(state(ZERO, ZERO, 0.0)?, &[])?;
    let options = MpcOptions {
        timestep: 0.2,
        max_iterations: 1,
        settling_time: 0.2,
        solver_tolerance: 1e-12,
        ..MpcOptions::default()
    };
    let run = simulate_mpc(
        &reference,
        initial,
        Limits::new(0.15, 0.5)?,
        &WindField::calm(),
        &options,
    )?;
    let solver = run.steps[0].solver;
    assert_eq!(solver.status, SolverStatus::IterationLimit);
    assert_eq!(solver.iterations, 1);
    assert_eq!(run.diagnostics.iteration_limit_steps, 1);
    assert!(solver.max_predicted_speed <= 0.15 + 1e-12);
    assert!(solver.max_nominal_acceleration <= 0.5 + 1e-12);
    assert!(solver.feasibility_correction > 0.0);
    Ok(())
}

#[test]
fn nominal_controller_reports_wind_speed_violations() -> Result<(), ControlError> {
    let initial = state(ZERO, [1.0, 0.0, 0.0], 0.0)?;
    let reference = Trajectory::new(initial, &[(0.5, Acceleration::ZERO)])?;
    let wind = WindField::new(Velocity::new(3.0, 0.0, 0.0)?, ZERO, 0.0, 0.1, 0.0, 1.0)?;
    let options = MpcOptions {
        horizon_steps: 5,
        ..MpcOptions::default()
    };
    let limits = Limits::new(1.0, 2.0)?;
    let run = simulate_mpc(&reference, initial, limits, &wind, &options)?;
    assert!(run.steps[0].state.velocity().norm()? > limits.max_speed());
    assert!(run.diagnostics.speed_violations > 0);
    assert!(
        run.steps
            .iter()
            .all(|step| step.solver.max_predicted_speed <= 1.0 + 1e-12)
    );
    Ok(())
}

#[test]
fn uncontrollable_speed_violation_makes_the_next_plan_infeasible() -> Result<(), ControlError> {
    let initial = state(ZERO, ZERO, 0.0)?;
    let reference = Trajectory::new(initial, &[(0.5, Acceleration::ZERO)])?;
    let wind = WindField::new(Velocity::new(10.0, 0.0, 0.0)?, ZERO, 0.0, 2.0, 0.0, 1.0)?;
    let result = simulate_mpc(
        &reference,
        initial,
        Limits::new(1.0, 0.1)?,
        &wind,
        &MpcOptions::default(),
    );
    assert!(matches!(result, Err(ControlError::Infeasible { time }) if time == 0.1));
    Ok(())
}

#[test]
fn tube_stays_within_bounds_and_reduces_tracking_error_under_wind() -> Result<(), ControlError> {
    let initial = state([0.35, -0.2, 1.15], ZERO, 0.0)?;
    let reference = Trajectory::new(state([0.0, 0.0, 1.0], ZERO, 0.0)?, &[])?;
    let wind = WindField::new(
        Velocity::new(2.0, -1.0, 0.3)?,
        [0.04, 0.0, 0.01],
        0.0,
        0.35,
        0.15,
        1.1,
    )?;
    let limits = Limits::new(2.5, 5.0)?;
    let nominal_options = MpcOptions {
        settling_time: 4.05,
        ..MpcOptions::default()
    };
    let tube_options = MpcOptions {
        mode: MpcMode::Tube,
        ..nominal_options
    };
    let nominal = simulate_mpc(&reference, initial, limits, &wind, &nominal_options)?;
    let robust = simulate_mpc(&reference, initial, limits, &wind, &tube_options)?;
    let bounds = robust
        .tube
        .ok_or(ControlError::Numerical("missing tube bounds"))?;
    let h = robust.timestep;
    assert!(h < tube_options.timestep);
    assert_eq!(
        robust.steps.last().map(|step| step.state.time()),
        Some(tube_options.settling_time)
    );
    assert!((bounds.position_error - h * h * wind.gust_bound()).abs() < 1e-15);
    assert!((bounds.velocity_error - 2.0 * h * wind.gust_bound()).abs() < 1e-15);
    assert!((bounds.feedback_acceleration - 3.0 * wind.gust_bound()).abs() < 1e-15);
    assert!(
        (bounds.nominal_acceleration_limit
            + bounds.feedback_acceleration
            + bounds.mean_drag_acceleration
            - limits.max_acceleration())
        .abs()
            < 1e-14
    );
    for step in &robust.steps {
        assert!(position_error(step.state, step.nominal_state)? <= bounds.position_error + 1e-12);
        let velocity_delta = sub(
            step.state.velocity().components(),
            step.nominal_state.velocity().components(),
        );
        assert!(norm(velocity_delta)? <= bounds.velocity_error + 1e-12);
        assert!(step.solver.max_predicted_speed <= bounds.nominal_speed_limit + 1e-12);
        assert!(step.solver.max_nominal_acceleration <= bounds.nominal_acceleration_limit + 1e-12);
    }
    assert_eq!(robust.diagnostics.speed_violations, 0);
    assert!(robust.diagnostics.max_command <= limits.max_acceleration() + 1e-12);
    assert!(
        robust.diagnostics.final_position_error < 0.2 * nominal.diagnostics.final_position_error
    );
    Ok(())
}

#[test]
fn settling_extends_terminal_velocity_and_empty_run_has_initial_state() -> Result<(), ControlError>
{
    let initial = state([1.0, 0.0, 0.0], [0.5, 0.0, 0.0], 0.0)?;
    let reference = Trajectory::new(initial, &[])?;
    let limits = Limits::new(1.0, 1.0)?;
    let wind = WindField::calm();
    let options = MpcOptions {
        settling_time: 0.3,
        ..MpcOptions::default()
    };
    let run = simulate_mpc(&reference, initial, limits, &wind, &options)?;
    let expected = initial.advance_to(options.settling_time, Acceleration::ZERO)?;
    assert_eq!(
        run.steps.last().map(|step| step.reference.state),
        Some(expected)
    );
    assert!(run.diagnostics.final_position_error < 1e-10);

    let empty = simulate_mpc(&reference, initial, limits, &wind, &MpcOptions::default())?;
    assert_eq!(empty.initial, initial);
    assert!(empty.steps.is_empty());
    assert_eq!(empty.timestep, 0.0);
    Ok(())
}

#[test]
fn invalid_options_and_empty_tightened_budgets_are_explicit() -> Result<(), ControlError> {
    let initial = state(ZERO, ZERO, 0.0)?;
    let reference = Trajectory::new(initial, &[(1.0, Acceleration::ZERO)])?;
    let limits = Limits::new(1.0, 1.0)?;
    let wind = WindField::calm();
    let invalid = MpcOptions {
        timestep: f64::NAN,
        ..MpcOptions::default()
    };
    assert!(matches!(
        simulate_mpc(&reference, initial, limits, &wind, &invalid),
        Err(ControlError::InvalidOption("timestep"))
    ));
    let too_small = MpcOptions {
        timestep: 1e-10,
        ..MpcOptions::default()
    };
    assert!(matches!(
        simulate_mpc(&reference, initial, limits, &wind, &too_small),
        Err(ControlError::WorkBudget)
    ));
    let overspeed = state(ZERO, [2.0, 0.0, 0.0], 0.0)?;
    assert!(matches!(
        simulate_mpc(&reference, overspeed, limits, &wind, &MpcOptions::default()),
        Err(ControlError::InitialSpeed { .. })
    ));
    let gust = WindField::new(Velocity::ZERO, ZERO, 0.0, 0.0, 0.34, 1.0)?;
    let options = MpcOptions {
        mode: MpcMode::Tube,
        ..MpcOptions::default()
    };
    assert!(matches!(
        simulate_mpc(&reference, initial, limits, &gust, &options),
        Err(ControlError::TubeTightening)
    ));
    Ok(())
}
