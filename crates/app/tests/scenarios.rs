//! End-to-end scenarios, JSON contracts and sampled cost metrics.

use drone_app::{SCHEMA_VERSION, ScenarioError, ScenarioRequest, presets, run_scenario};

#[test]
fn presets_run_and_serialize_timestamp_aligned_traces() -> Result<(), Box<dyn std::error::Error>> {
    let presets = presets();
    assert_eq!(
        presets.iter().map(|preset| preset.id).collect::<Vec<_>>(),
        ["clear", "urban", "wind", "vehicle"]
    );
    for preset in presets {
        let controller = preset.request.controller.clone();
        let output = run_scenario(preset.request)?;
        let first = &output.trace[0];
        let last = output.trace.last().ok_or("empty simulation")?;
        assert_eq!(first.time, 0.0);
        assert_eq!(first.reference_position, output.request.start);
        assert_ne!(first.position, first.reference_position);
        assert!(
            (last.time - output.route.metadata.duration - output.request.settling_time).abs()
                < 1e-12
        );
        assert!(
            output
                .trace
                .windows(2)
                .all(|pair| pair[0].time < pair[1].time)
        );
        assert_eq!(last.reference_position, output.request.goal);
        assert!(output.summary.final_position_error < first.position_error);
        assert_eq!(output.summary.recorded_collision_segments, 0);
        assert_eq!(first.attitude.is_some(), controller == "vehicle");
        assert_eq!(first.rotor_thrusts.is_some(), controller == "vehicle");

        let serde = serde_json::to_value(&output)?;
        assert_eq!(serde["schema_version"], SCHEMA_VERSION);
        assert_eq!(serde["request"]["controller"], controller);
        assert_eq!(
            serde["trace"][0]["position"],
            serde_json::json!(first.position)
        );
        assert_eq!(
            serde["route"]["planned_speed_limit"],
            output.route.planned_speed_limit
        );
        if controller == "tube" {
            assert!(serde["simulation"]["tube"]["velocity_error"].is_number());
            assert!(serde["simulation"]["steps"][0]["solver"]["status"].is_string());
        }
    }
    Ok(())
}

#[test]
fn tube_tracks_better_than_nominal_controller_in_the_wind_preset() -> Result<(), ScenarioError> {
    let wind = presets()
        .into_iter()
        .find(|preset| preset.id == "wind")
        .ok_or(ScenarioError::Invalid("missing wind preset"))?
        .request;
    let tube = run_scenario(wind.clone())?;
    let nominal = run_scenario(ScenarioRequest {
        controller: "nominal".to_owned(),
        ..wind
    })?;
    assert!(tube.summary.position_rmse < nominal.summary.position_rmse);
    assert!(tube.summary.final_position_error < nominal.summary.final_position_error);
    assert!(tube.summary.max_speed <= tube.request.max_speed);
    assert!(tube.summary.max_command <= tube.request.max_acceleration);
    Ok(())
}

#[test]
fn clearance_intrusion_is_counted_in_the_measured_trace() -> Result<(), ScenarioError> {
    let request = ScenarioRequest {
        start: [8.0, 6.0, 3.0],
        goal: [6.0, 6.0, 3.0],
        initial_offset: [1.5, 0.0, 0.0],
        ..ScenarioRequest::default()
    };
    let run = run_scenario(request)?;
    assert!(run.summary.recorded_collision_segments > 0);
    assert!(
        run.warnings
            .iter()
            .any(|message| message.contains("clearance volumes"))
    );
    Ok(())
}

#[test]
fn json_defaults_and_validation_are_explicit() -> Result<(), serde_json::Error> {
    let defaults = serde_json::from_str::<ScenarioRequest>("{}")?;
    assert_eq!(defaults.controller, "tube");
    assert!(serde_json::from_str::<ScenarioRequest>(r#"{"spedd": 3}"#).is_err());
    assert!(matches!(
        run_scenario(ScenarioRequest {
            timestep: 0.001,
            ..defaults.clone()
        }),
        Err(ScenarioError::Invalid(_))
    ));
    assert!(matches!(
        run_scenario(ScenarioRequest {
            buildings: vec![[0.0; 6]; 65],
            ..defaults.clone()
        }),
        Err(ScenarioError::Invalid(_))
    ));
    assert!(matches!(
        run_scenario(ScenarioRequest {
            start: [100.0, 0.0, 0.0],
            ..defaults
        }),
        Err(ScenarioError::Invalid(_))
    ));
    Ok(())
}
