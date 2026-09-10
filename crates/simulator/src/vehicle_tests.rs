use super::*;
use common::Trajectory;

fn origin() -> State {
    State::new(Position::ZERO, Velocity::ZERO, 0.0).unwrap()
}

fn hold(duration: f64) -> Trajectory {
    if duration == 0.0 {
        Trajectory::new(origin(), &[]).unwrap()
    } else {
        Trajectory::new(origin(), &[(duration, Acceleration::ZERO)]).unwrap()
    }
}

fn near(a: f64, b: f64, tol: f64) {
    assert!(
        (a - b).abs() <= tol,
        "actual {a}, expected {b}, tolerance {tol}"
    );
}

#[test]
fn balanced_motors_hold_level_hover_over_long_output_steps() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let start = VehicleState::hover(origin(), &p)?;
    let logs = simulate_vehicle(&hold(8.5), start, &WindField::calm(), &p, 3.0)?;
    assert_eq!(logs.len(), 4);
    for (row, time) in logs.iter().zip([0.0, 3.0, 6.0, 8.5]) {
        assert_eq!(row.state.translation().time(), time);
        near(row.position_error, 0.0, 1e-12);
        near(row.velocity_error, 0.0, 1e-12);
        assert_eq!(row.saturated, [false; 4]);
        assert_eq!(row.state.attitude(), [1.0, 0.0, 0.0, 0.0]);
    }
    Ok(())
}

#[test]
fn zero_thrust_is_ballistic_and_wind_has_closed_form_response() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let state = VehicleState::new(origin(), [1.0, 0.0, 0.0, 0.0], [0.0; 3], [0.0; 4], &p)?;
    let fall = step_motors(state, [0.0; 4], &WindField::calm(), &p, 2.0)?;
    near(
        fall.translation().velocity().components()[2],
        -2.0 * GRAVITY,
        2e-12,
    );
    near(
        fall.translation().position().components()[2],
        -2.0 * GRAVITY,
        2e-12,
    );
    let wind = WindField::new(Velocity::new(3.0, 0.0, 0.0)?, [0.0; 3], 0.0, 0.6, 0.0, 1.0)?;
    let hover = VehicleState::hover(origin(), &p)?;
    let drift = step_motors(hover, hover.rotor_thrusts(), &wind, &p, 1.0)?;
    near(
        drift.translation().velocity().components()[0],
        3.0 * (1.0 - (-0.6_f64).exp()),
        3e-6,
    );
    Ok(())
}

#[test]
fn mixer_produces_roll_pitch_and_yaw_in_expected_body_directions() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let start = VehicleState::hover(origin(), &p)?;
    let f = p.mass * GRAVITY;
    for (axis, signs) in [[1., 1., -1., -1.], [-1., 1., 1., -1.], [1., -1., 1., -1.]]
        .iter()
        .enumerate()
    {
        let motors = signs.map(|x| f * 0.25 + 0.5 * x);
        let (thrust, torque) = wrench(motors, &p);
        near(thrust, f, 1e-12);
        assert!(torque[axis] > 0.0);
        for (i, (&clipped, &raw)) in allocate(f, torque, &p).iter().zip(&motors).enumerate() {
            near(clipped, raw, 2e-14);
            if i < 3 && i != axis {
                near(torque[i], 0.0, 1e-12);
            }
        }
        let moved = step_motors(start, motors, &WindField::calm(), &p, 0.2)?;
        assert!(moved.body_rates()[axis] > 0.0);
        assert!(moved.attitude()[axis + 1] > 0.0);
        let v = moved.translation().velocity().components();
        match axis {
            0 => assert!(v[1] < 0.0),
            1 => assert!(v[0] > 0.0),
            _ => near(norm(v), 0.0, 1e-12),
        }
    }
    Ok(())
}

#[test]
fn thrust_step_matches_exponential_and_clips_high_and_low() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let hover = VehicleState::hover(origin(), &p)?;
    let command = [-10.0, 40.0, -10.0, 40.0];
    let dt = 2.3 * p.motor_time_constant;
    let state = step_motors(hover, command, &WindField::calm(), &p, dt)?;
    for (i, &f) in state.rotor_thrusts().iter().enumerate() {
        let target = command[i].clamp(0.0, p.max_rotor_thrust);
        near(
            f,
            target + (hover.rotor_thrusts()[i] - target) * (-2.3_f64).exp(),
            6e-14,
        );
        assert!((0.0..=p.max_rotor_thrust).contains(&f));
    }
    Ok(())
}

#[test]
fn known_linear_actuator_response_converges_under_substep_refinement() -> Result<(), VehicleError> {
    let mut errors = Vec::new();
    for step in [0.02, 0.01, 0.005] {
        let p = VehicleParameters {
            max_substep: step,
            ..VehicleParameters::default()
        };
        let hover = VehicleState::hover(origin(), &p)?;
        let run = step_motors(hover, [5.0; 4], &WindField::calm(), &p, 0.2)?;
        let exact = (20.0 / p.mass - GRAVITY)
            * (0.2 - p.motor_time_constant * (1.0 - (-0.2 / p.motor_time_constant).exp()));
        errors.push((run.translation().velocity().components()[2] - exact).abs());
    }
    assert!(
        errors[0] > 3.8 * errors[1] && errors[1] > 3.8 * errors[2],
        "{errors:?}"
    );
    Ok(())
}

#[test]
fn recovers_position_velocity_attitude_and_preserves_unit_norm() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let trans = State::new(
        Position::new(0.8, -0.55, 0.4)?,
        Velocity::new(-0.1, 0.3, 0.2)?,
        0.0,
    )?;
    let start = VehicleState::new(
        trans,
        [1.0, 0.09, 0.15, 0.12],
        [0.3, -0.3, 0.2],
        [p.mass * GRAVITY * 0.25; 4],
        &p,
    )?;
    let logs = simulate_vehicle(&hold(10.0), start, &WindField::calm(), &p, 0.13)?;
    for row in &logs {
        let q = row.state.attitude();
        near(q.iter().map(|v| v * v).sum::<f64>(), 1.0, 1e-14);
        assert!(
            row.state
                .rotor_thrusts()
                .iter()
                .all(|v| (0.0..=p.max_rotor_thrust).contains(v))
        );
    }
    let last = logs.last().unwrap();
    assert!(
        last.position_error < 5e-4 && last.velocity_error < 8e-4,
        "{last:?}"
    );
    assert!(last.state.attitude()[0].abs() > 0.9999);
    Ok(())
}

#[test]
fn saturation_is_recorded_and_endpoint_is_exact() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let start = VehicleState::hover(origin(), &p)?;
    let path = Trajectory::new(origin(), &[(0.021, Acceleration::new(0.0, 0.0, 65.0)?)])?;
    let run = simulate_vehicle(&path, start, &WindField::calm(), &p, 1.0)?;
    assert_eq!(run.len(), 2);
    assert_eq!(run[1].saturated, [true; 4]);
    assert_eq!(run[1].motor_commands, [p.max_rotor_thrust; 4]);
    assert_eq!(run[1].state.translation().time(), path.duration());
    assert!(run[1].velocity_error > 1.0);
    assert_eq!(
        simulate_vehicle(&hold(0.0), start, &WindField::calm(), &p, 0.1)?.len(),
        1
    );
    Ok(())
}

#[test]
fn invalid_parameters_inputs_times_and_work_bounds_are_checked() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    for bad in [
        VehicleParameters {
            mass: f64::NAN,
            ..p
        },
        VehicleParameters {
            inertia: [0.1, 0.1, 0.3],
            ..p
        },
        VehicleParameters {
            angular_drag: [0.0, 0.0, -1.0],
            ..p
        },
        VehicleParameters {
            arm_radius: 0.0,
            ..p
        },
        VehicleParameters {
            motor_time_constant: 0.0,
            ..p
        },
        VehicleParameters {
            max_substep: 0.0,
            ..p
        },
    ] {
        assert!(bad.validate().is_err());
    }
    assert!(VehicleState::new(origin(), [0.0; 4], [0.0; 3], [0.0; 4], &p).is_err());
    assert!(VehicleState::new(origin(), [1.0; 4], [f64::NAN; 3], [0.0; 4], &p).is_err());
    assert!(VehicleState::new(origin(), [1.0; 4], [0.0; 3], [9.0; 4], &p).is_err());
    assert!(
        VehicleState::hover(
            origin(),
            &VehicleParameters {
                max_rotor_thrust: 1.0,
                ..p
            }
        )
        .is_err()
    );
    let s = VehicleState::hover(origin(), &p)?;
    let wind = WindField::calm();
    assert_eq!(step_motors(s, [0.0; 4], &wind, &p, 0.0)?, s);
    assert!(step_motors(s, [f64::NAN; 4], &wind, &p, 0.1).is_err());
    assert!(step_motors(s, [0.0; 4], &wind, &p, -0.2).is_err());
    assert!(step_motors(s, [0.0; 4], &wind, &p, f64::MAX).is_err());
    assert!(simulate_vehicle(&hold(5.0), s, &wind, &p, 1e-12).is_err());
    let late = VehicleState::hover(State::new(Position::ZERO, Velocity::ZERO, 1e16)?, &p)?;
    assert!(matches!(
        step_motors(late, [0.0; 4], &wind, &p, 0.01),
        Err(VehicleError::ClockResolution)
    ));
    Ok(())
}

#[test]
fn coincident_output_grid_endpoint_appears_once() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let run = simulate_vehicle(
        &hold(0.07),
        VehicleState::hover(origin(), &p)?,
        &WindField::calm(),
        &p,
        0.01,
    )?;
    assert_eq!(run.len(), 8);
    assert_eq!(run.last().unwrap().state.translation().time(), 0.07);
    Ok(())
}

#[test]
fn torque_free_body_preserves_world_angular_momentum_and_energy() -> Result<(), VehicleError> {
    let p = VehicleParameters {
        angular_drag: [0.0; 3],
        max_substep: 0.001,
        ..VehicleParameters::default()
    };
    let initial = VehicleState::new(
        origin(),
        [1.0, 0.1, -0.3, 0.2],
        [1.0, -0.7, 3.0],
        [0.0; 4],
        &p,
    )?;
    let final_state = step_motors(initial, [0.0; 4], &WindField::calm(), &p, 4.0)?;
    let conserved = |s: VehicleState| {
        let momentum: V3 = std::array::from_fn(|i| p.inertia[i] * s.body_rates()[i]);
        let frame = axes(s.attitude());
        let world = add(
            add(scale(frame[0], momentum[0]), scale(frame[1], momentum[1])),
            scale(frame[2], momentum[2]),
        );
        (world, 0.5 * dot(s.body_rates(), momentum))
    };
    let (l0, e0) = conserved(initial);
    let (l1, e1) = conserved(final_state);
    assert!(norm(sub(l0, l1)) < 4e-7, "{l0:?}, {l1:?}");
    near(e0, e1, 2e-9);
    Ok(())
}

#[test]
fn horizontal_traverse_under_constant_wind_settles_to_pd_offset() -> Result<(), VehicleError> {
    let p = VehicleParameters::default();
    let a = Acceleration::new(1.0, 0.0, 0.0)?;
    let brake = Acceleration::new(-1.0, 0.0, 0.0)?;
    let path = Trajectory::new(
        origin(),
        &[(2.0, a), (4.0, brake), (12.0, Acceleration::ZERO)],
    )?;
    let wind = WindField::new(Velocity::new(0.0, 1.0, 0.0)?, [0.0; 3], 0.0, 0.2, 0.0, 1.0)?;
    let run = simulate_vehicle(&path, VehicleState::hover(origin(), &p)?, &wind, &p, 0.1)?;
    let last = run.last().unwrap();
    let [x, y, z] = last.state.translation().position().components();
    near(x, 4.0, 0.002);
    near(y, 0.2 / 2.8, 0.002);
    near(z, 0.0, 0.002);
    assert!(last.velocity_error < 0.002);
    Ok(())
}
