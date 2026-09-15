//! Geographic planning and separate execution through the public mission service.

use common::Velocity;
use drone_app::mission::{
    Coverage, GeoPoint, MissionError, MissionPlanRequest, MissionService, MissionSimulationRequest,
    SiteModel,
};
use planner::advanced::{Bounds, Building, World};

const ORIGIN: GeoPoint = GeoPoint {
    longitude: 11.0,
    latitude: 48.0,
    height: 500.0,
};

fn selection(longitude_delta: f64) -> MissionPlanRequest {
    MissionPlanRequest {
        takeoff: ORIGIN,
        landing: GeoPoint {
            longitude: ORIGIN.longitude + longitude_delta,
            ..ORIGIN
        },
    }
}

fn flight_request(plan_id: &str) -> MissionSimulationRequest {
    MissionSimulationRequest {
        plan_id: plan_id.to_owned(),
    }
}

#[test]
fn simulates_the_selected_frozen_plan() -> Result<(), Box<dyn std::error::Error>> {
    let service = MissionService::free_space();
    let first = service.plan(selection(0.0001))?;
    let second = service.plan(selection(-0.0002))?;
    assert_eq!(first.origin, ORIGIN);
    assert_eq!(first.coverage, Coverage::FreeSpace);
    assert_eq!(first.waypoints.len(), 4);
    assert!((first.waypoints[0][2] - 0.5).abs() < 1e-9);
    assert!((first.waypoints[1][2] - 30.5).abs() < 1e-9);
    assert!(first.distance > 67.0);
    assert_ne!(first.plan_id, second.plan_id);
    assert_eq!(first.reference[0].state.time(), 0.0);
    let last = first.reference.last().ok_or("missing final sample")?;
    assert_eq!(last.state.time(), first.duration);
    assert_eq!(last.state.velocity(), Velocity::ZERO);
    assert_eq!(
        last.state.position().components(),
        *first.waypoints.last().ok_or("missing final waypoint")?
    );
    assert!(
        first
            .reference
            .windows(2)
            .all(|pair| pair[0].state.time() < pair[1].state.time())
    );
    let encoded = serde_json::to_value(&first)?;
    assert!(encoded.get("trace").is_none());
    assert!(encoded.get("summary").is_none());

    let result = service.simulate(flight_request(&first.plan_id))?;
    assert_eq!(result.plan_id, first.plan_id);
    assert_eq!(result.trace[0].position, first.waypoints[0]);
    assert_eq!(result.trace[0].time, 0.0);
    assert!(
        result
            .trace
            .windows(2)
            .all(|pair| pair[0].time < pair[1].time)
    );
    let final_state = result.trace.last().ok_or("missing final state")?;
    assert_eq!(
        final_state.reference_position,
        last.state.position().components()
    );
    assert!(final_state.time > first.duration);
    assert!(
        result
            .trace
            .iter()
            .any(|sample| sample.position_error > 1e-8)
    );
    assert!(result.summary.final_position_error < 0.1);
    assert_eq!(result.summary.recorded_collision_segments, 0);

    let repeat = service.simulate(flight_request(&first.plan_id))?;
    assert_eq!(
        serde_json::to_value(&result)?,
        serde_json::to_value(&repeat)?
    );
    Ok(())
}

#[test]
fn rejects_invalid_or_unsupported_map_selections() {
    let service = MissionService::free_space();
    for request in [
        selection(0.0),
        selection(0.005),
        MissionPlanRequest {
            landing: GeoPoint {
                height: 601.0,
                ..ORIGIN
            },
            ..selection(0.0001)
        },
        MissionPlanRequest {
            takeoff: GeoPoint {
                latitude: 88.0,
                ..ORIGIN
            },
            ..selection(0.0001)
        },
        MissionPlanRequest {
            takeoff: GeoPoint {
                longitude: f64::NAN,
                ..ORIGIN
            },
            ..selection(0.0001)
        },
        MissionPlanRequest {
            takeoff: GeoPoint {
                height: f64::INFINITY,
                ..ORIGIN
            },
            ..selection(0.0001)
        },
    ] {
        assert!(matches!(
            service.plan(request),
            Err(MissionError::Invalid(_))
        ));
    }
    assert!(matches!(
        service.simulate(flight_request("missing")),
        Err(MissionError::UnknownPlan)
    ));
    let unconfigured = MissionService::unavailable("No planning model configured.");
    assert!(matches!(
        unconfigured.plan(selection(0.0001)),
        Err(MissionError::Unavailable(_))
    ));
}

#[test]
fn plans_against_the_configured_site_model() -> Result<(), Box<dyn std::error::Error>> {
    let site = SiteModel {
        label: "Independent model".to_owned(),
        origin: ORIGIN,
        bounds: [[-20.0, -30.0, -5.0], [80.0, 30.0, 40.0]],
        buildings: vec![[20.0, -4.0, -5.0, 28.0, 4.0, 23.0]],
        cruise_height_m: 12.0,
    };
    let service = MissionService::with_site_model(site)?;
    let plan = service.plan(selection(0.0006))?;
    assert_eq!(plan.origin, ORIGIN);
    assert_eq!(plan.coverage, Coverage::SiteModel);
    assert_eq!(plan.site_label, "Independent model");
    assert!(plan.waypoints.len() > 4);
    let world = World::new(
        Bounds::new(
            common::Position::new(-20.0, -30.0, -5.0)?,
            common::Position::new(80.0, 30.0, 40.0)?,
        )?,
        vec![Building::new(
            common::Position::new(20.0, -4.0, -5.0)?,
            common::Position::new(28.0, 4.0, 23.0)?,
        )?],
    )?;
    for leg in plan.waypoints.windows(2) {
        let [[a, b, c], [d, e, f]] = [leg[0], leg[1]];
        assert!(world.is_segment_clear(
            common::Position::new(a, b, c)?,
            common::Position::new(d, e, f)?,
            1.0
        )?);
    }
    assert!(matches!(
        service.plan(selection(0.00032)),
        Err(MissionError::Invalid(message)) if message.contains("landing path is blocked")
    ));
    assert!(matches!(
        service.plan(selection(0.002)),
        Err(MissionError::Invalid(_))
    ));
    let outside_ceiling = MissionPlanRequest {
        landing: GeoPoint {
            height: 540.0,
            ..selection(0.0006).landing
        },
        ..selection(0.0006)
    };
    assert!(matches!(
        service.plan(outside_ceiling),
        Err(MissionError::Invalid(_))
    ));
    Ok(())
}
