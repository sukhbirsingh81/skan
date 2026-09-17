//! End-to-end planning scenarios and JSON contracts.

use drone_app::{SCHEMA_VERSION, ScenarioError, ScenarioRequest, presets, run_scenario};
use planner::advanced::{Bounds, Building, World};

#[test]
fn presets_plan_and_serialize_time_ordered_references() -> Result<(), Box<dyn std::error::Error>> {
    let presets = presets();
    assert_eq!(
        presets.iter().map(|preset| preset.id).collect::<Vec<_>>(),
        ["clear", "urban", "wind"]
    );
    for preset in presets {
        let output = run_scenario(preset.request)?;
        let first = output.reference.first().ok_or("empty reference")?;
        let last = output.reference.last().ok_or("empty reference")?;
        assert_eq!(first.state.time(), 0.0);
        assert_eq!(first.state.position().components(), output.request.start);
        assert_eq!(last.state.time(), output.route.metadata.duration);
        assert_eq!(last.state.position().components(), output.request.goal);
        assert!(
            output
                .reference
                .windows(2)
                .all(|pair| pair[0].state.time() < pair[1].state.time())
        );
        assert!(output.route.metadata.peak_ground_speed <= output.route.planned_speed_limit);
        assert!(
            output.route.metadata.peak_net_acceleration <= output.route.planned_acceleration_limit
        );

        let bounds = output.request.bounds;
        let world = World::new(
            Bounds::new(
                common::Position::new(bounds[0][0], bounds[0][1], bounds[0][2])?,
                common::Position::new(bounds[1][0], bounds[1][1], bounds[1][2])?,
            )?,
            output
                .request
                .buildings
                .iter()
                .map(|&[a, b, c, d, e, f]| {
                    Building::new(
                        common::Position::new(a, b, c)?,
                        common::Position::new(d, e, f)?,
                    )
                })
                .collect::<Result<_, _>>()?,
        )?;
        for leg in output.waypoints.windows(2) {
            let [[a, b, c], [d, e, f]] = [leg[0], leg[1]];
            assert!(world.is_segment_clear(
                common::Position::new(a, b, c)?,
                common::Position::new(d, e, f)?,
                output.request.clearance,
            )?);
        }

        let serde = serde_json::to_value(&output)?;
        assert_eq!(serde["schema_version"], SCHEMA_VERSION);
        assert!(serde.get("trace").is_none());
        assert_eq!(
            serde["route"]["planned_speed_limit"],
            output.route.planned_speed_limit
        );
        assert_eq!(serde["reference"][0]["state"]["time"], 0.0);
    }
    Ok(())
}

#[test]
fn stronger_wind_bounds_reflect_the_wind_preset() -> Result<(), ScenarioError> {
    let find = |id| {
        presets()
            .into_iter()
            .find(|preset| preset.id == id)
            .map(|preset| preset.request)
            .ok_or(ScenarioError::Invalid("missing preset"))
    };
    let urban = run_scenario(find("urban")?)?;
    let windy = run_scenario(find("wind")?)?;
    let bound = |output: &drone_app::ScenarioOutput| {
        output
            .route
            .metadata
            .peak_mean_command_acceleration_bound
            .unwrap_or(f64::NAN)
    };
    assert!(bound(&urban) <= urban.request.max_acceleration);
    assert!(bound(&windy) <= windy.request.max_acceleration);
    assert!(bound(&windy) > bound(&urban));
    Ok(())
}

#[test]
fn json_defaults_and_validation_are_explicit() -> Result<(), serde_json::Error> {
    let defaults = serde_json::from_str::<ScenarioRequest>("{}")?;
    assert_eq!(defaults.sample_interval, 0.1);
    assert!(serde_json::from_str::<ScenarioRequest>(r#"{"spedd": 3}"#).is_err());
    assert!(serde_json::from_str::<ScenarioRequest>(r#"{"controller": "tube"}"#).is_err());
    assert!(matches!(
        run_scenario(ScenarioRequest {
            sample_interval: 0.001,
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
            ..defaults.clone()
        }),
        Err(ScenarioError::Invalid(_))
    ));
    assert!(matches!(
        run_scenario(ScenarioRequest {
            goal: [12.0, 10.0, 5.0],
            ..defaults
        }),
        Err(ScenarioError::Invalid(_))
    ));
    Ok(())
}
