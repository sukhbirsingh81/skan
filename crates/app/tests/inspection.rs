//! Geographic inspection missions through the public mission service.

use drone_app::{
    inspection::{
        BlockInput, InspectionRequest, InspectionSettings, InspectionTarget, StructureInput,
    },
    mission::{Coverage, GeoPoint, MissionError, MissionService, SiteModel},
};
use planner::inspection::Face;

const BASE: GeoPoint = GeoPoint {
    longitude: 11.0,
    latitude: 48.0,
    height: 500.0,
};

/// A point `east` and `north` metres from the base, at the base height.
fn offset(east: f64, north: f64) -> GeoPoint {
    let metres_per_degree = 111_320.0;
    GeoPoint {
        longitude: BASE.longitude + east / (metres_per_degree * BASE.latitude.to_radians().cos()),
        latitude: BASE.latitude + north / metres_per_degree,
        height: BASE.height,
    }
}

fn request(rotation: f64, faces: Vec<Face>) -> InspectionRequest {
    InspectionRequest {
        takeoff: offset(-35.0, -30.0),
        landing: offset(35.0, -30.0),
        target: Some(InspectionTarget {
            center: BASE,
            width: 20.0,
            depth: 14.0,
            height: 12.0,
            rotation,
        }),
        structure: None,
        settings: InspectionSettings {
            standoff: 8.0,
            overlap: 0.6,
            faces,
            ..InspectionSettings::default()
        },
        camera: Default::default(),
    }
}

#[test]
fn rotated_structure_is_inspected_from_its_rotated_faces() -> Result<(), Box<dyn std::error::Error>>
{
    let rotation: f64 = 30.0;
    let plan = MissionService::free_space().inspect(request(rotation, Face::ALL.to_vec()))?;
    assert_eq!(plan.origin, BASE);
    assert_eq!(plan.geometry, Coverage::FreeSpace);
    assert_eq!(plan.skipped_viewpoints, 0);
    assert!(
        plan.coverage.fraction > 0.95,
        "coverage {}",
        plan.coverage.fraction
    );
    assert_eq!(plan.coverage.faces.len(), 5);
    let (sin, cos) = rotation.to_radians().sin_cos();
    for vp in &plan.viewpoints {
        // Express the camera position in the structure's axes.
        let [e, n, u] = vp.position;
        let x = cos * e + sin * n;
        let y = -sin * e + cos * n;
        let gap = match vp.face {
            Face::Front => -7.0 - y,
            Face::Back => y - 7.0,
            Face::Right => x - 10.0,
            Face::Left => -10.0 - x,
            Face::Roof => u - 12.0,
        };
        assert!((gap - 8.0).abs() < 1e-6, "{:?} gap {gap}", vp.face);
        let expected_heading = match vp.face {
            Face::Front => 90.0,
            Face::Right => 180.0,
            Face::Back => -90.0,
            Face::Left => 0.0,
            Face::Roof => 90.0,
        } + rotation;
        let difference = (vp.heading - expected_heading + 540.0).rem_euclid(360.0) - 180.0;
        assert!(
            difference.abs() < 1e-6,
            "{:?} heading {}",
            vp.face,
            vp.heading
        );
    }
    let first = plan.reference.first().ok_or("no samples")?;
    let last = plan.reference.last().ok_or("no samples")?;
    assert_eq!(first.time, 0.0);
    assert_eq!(last.time, plan.duration);
    assert!(
        plan.reference
            .windows(2)
            .all(|pair| pair[0].time < pair[1].time)
    );
    assert!(
        plan.reference
            .iter()
            .all(|s| s.velocity.iter().all(|v| v.is_finite()))
    );
    assert!(
        (last.position[2] - 0.5).abs() < 0.01,
        "lands 0.5 m above the surface, allowing for Earth curvature"
    );
    assert!(
        plan.viewpoints
            .windows(2)
            .all(|pair| pair[0].capture_time < pair[1].capture_time)
    );
    assert!(plan.duration < 1_800.0 && plan.distance > 100.0);
    Ok(())
}

#[test]
fn site_buildings_constrain_the_inspection() -> Result<(), Box<dyn std::error::Error>> {
    let model: SiteModel = serde_json::from_value(serde_json::json!({
        "label": "Test block",
        "origin": BASE,
        "bounds": [[-120, -120, -5], [120, 120, 80]],
        // A neighbour 2 m beyond the right face, taller than the target.
        "buildings": [[12, -30, 0, 30, 30, 40]],
    }))?;
    let service = MissionService::with_site_model(model)?;
    let plan = service.inspect(request(0.0, vec![Face::Right, Face::Front]))?;
    assert_eq!(plan.geometry, Coverage::SiteModel);
    assert_eq!(plan.site_label, "Test block");
    assert!(plan.skipped_viewpoints > 0);
    assert!(plan.viewpoints.iter().all(|vp| vp.face == Face::Front));
    let right = &plan.coverage.faces[0];
    assert_eq!(right.face, Face::Right);
    assert_eq!(right.fraction, 0.0);
    Ok(())
}

#[test]
fn invalid_requests_and_unavailable_planning_fail_clearly() {
    let service = MissionService::free_space();
    let mut tall = request(0.0, Face::ALL.to_vec());
    tall.target.as_mut().ok_or("target").unwrap().height = 500.0;
    assert!(matches!(
        service.inspect(tall),
        Err(MissionError::Invalid(_))
    ));
    let mut none = request(0.0, Vec::new());
    none.settings.faces.clear();
    assert!(matches!(
        service.inspect(none),
        Err(MissionError::Invalid(_))
    ));
    let mut inside = request(0.0, Face::ALL.to_vec());
    inside.takeoff = BASE;
    assert!(matches!(
        service.inspect(inside),
        Err(MissionError::Invalid(message)) if message.contains("takeoff")
    ));
    let mut far = request(0.0, Face::ALL.to_vec());
    far.landing = offset(400.0, 0.0);
    assert!(matches!(
        service.inspect(far),
        Err(MissionError::Invalid(_))
    ));
    let unavailable = MissionService::unavailable("Not configured.");
    assert!(matches!(
        unavailable.inspect(request(0.0, Face::ALL.to_vec())),
        Err(MissionError::Unavailable(_))
    ));
}

#[test]
fn requests_parse_with_defaults_and_reject_unknown_fields() -> Result<(), Box<dyn std::error::Error>>
{
    let json = serde_json::json!({
        "takeoff": offset(-30.0, -30.0),
        "landing": offset(30.0, -30.0),
        "target": { "center": BASE, "width": 10, "depth": 10, "height": 8 },
    });
    let parsed: InspectionRequest = serde_json::from_value(json.clone())?;
    assert_eq!(parsed.settings.standoff, 10.0);
    assert_eq!(parsed.settings.faces, Face::ALL.to_vec());
    assert_eq!(parsed.camera.horizontal_fov, 84.0);
    let mut extra = json;
    extra["target"]["colour"] = "red".into();
    assert!(serde_json::from_value::<InspectionRequest>(extra).is_err());
    Ok(())
}

#[test]
fn endpoints_outside_the_site_and_low_ceilings_fail_clearly()
-> Result<(), Box<dyn std::error::Error>> {
    let site = |ceiling: f64| -> Result<MissionService, Box<dyn std::error::Error>> {
        let model: SiteModel = serde_json::from_value(serde_json::json!({
            "label": "Small block",
            "origin": BASE,
            "bounds": [[-60, -60, -5], [60, 60, ceiling]],
            "buildings": [],
        }))?;
        Ok(MissionService::with_site_model(model)?)
    };
    let mut outside = request(0.0, Face::ALL.to_vec());
    outside.takeoff = offset(-100.0, 0.0);
    assert!(matches!(
        site(80.0)?.inspect(outside),
        Err(MissionError::Invalid(message)) if message.contains("inside the configured site")
    ));
    assert!(matches!(
        site(2.0)?.inspect(request(0.0, Face::ALL.to_vec())),
        Err(MissionError::Invalid(message)) if message.contains("too low")
    ));
    Ok(())
}

fn block(x: f64, y: f64, width: f64, depth: f64, height: f64, faces: &[Face]) -> BlockInput {
    BlockInput {
        x,
        y,
        width,
        depth,
        base: 0.0,
        height,
        faces: faces.to_vec(),
    }
}

/// An L-shaped building: a 24 m × 10 m wing and a 10 m × 14 m wing at its east end.
fn l_shape(rotation: f64) -> InspectionRequest {
    let mut request = request(rotation, Face::ALL.to_vec());
    request.target = None;
    request.structure = Some(StructureInput {
        center: BASE,
        rotation,
        blocks: vec![
            block(0.0, 0.0, 24.0, 10.0, 9.0, &Face::ALL),
            block(7.0, 12.0, 10.0, 14.0, 15.0, &Face::ALL),
        ],
    });
    request
}

#[test]
fn a_structure_of_blocks_is_inspected_in_one_flight() -> Result<(), Box<dyn std::error::Error>> {
    let plan = MissionService::free_space().inspect(l_shape(20.0))?;
    assert!(plan.target.is_none());
    let structure = plan.structure.as_ref().ok_or("structure output")?;
    assert_eq!(structure.blocks.len(), 2);
    assert_eq!(structure.rotation, 20.0);
    for block in 0..2 {
        assert!(plan.viewpoints.iter().any(|vp| vp.block == Some(block)));
    }
    assert!(
        plan.coverage
            .faces
            .iter()
            .all(|face| face.block.is_some() && face.hidden.is_some())
    );
    // The wings touch: the wall where they meet is partly inside and not counted.
    let shared = plan
        .coverage
        .faces
        .iter()
        .find(|face| face.block == Some(1) && face.face == Face::Front)
        .ok_or("shared wall")?;
    assert!(
        shared
            .hidden
            .as_ref()
            .is_some_and(|hidden| hidden.contains(&true))
    );
    assert!(
        plan.coverage.fraction > 0.9,
        "coverage {}",
        plan.coverage.fraction
    );
    assert!(
        plan.viewpoints
            .windows(2)
            .all(|pair| pair[0].capture_time < pair[1].capture_time)
    );
    let json = serde_json::to_value(&plan)?;
    assert!(json.get("target").is_none());
    assert!(json["viewpoints"][0].get("block").is_some());
    Ok(())
}

#[test]
fn box_plans_keep_their_output_shape() -> Result<(), Box<dyn std::error::Error>> {
    let plan = MissionService::free_space().inspect(request(0.0, vec![Face::Front]))?;
    let json = serde_json::to_value(&plan)?;
    assert!(json.get("target").is_some());
    assert!(json.get("structure").is_none());
    assert!(json["viewpoints"][0].get("block").is_none());
    assert!(json["coverage"]["faces"][0].get("hidden").is_none());
    assert!(json["coverage"]["faces"][0].get("block").is_none());
    Ok(())
}

#[test]
fn invalid_structures_fail_clearly() {
    let service = MissionService::free_space();
    let invalid = |request: InspectionRequest, text: &str| {
        let result = service.inspect(request);
        assert!(
            matches!(&result, Err(MissionError::Invalid(message)) if message.contains(text)),
            "{text}: {result:?}"
        );
    };
    let mut both = l_shape(0.0);
    both.target = request(0.0, Face::ALL.to_vec()).target;
    invalid(both, "not both");
    let mut neither = l_shape(0.0);
    neither.structure = None;
    invalid(neither, "Mark the structure");
    let mut nothing = l_shape(0.0);
    for block in &mut nothing.structure.as_mut().unwrap().blocks {
        block.faces.clear();
    }
    invalid(nothing, "at least one surface");
    let mut high = l_shape(0.0);
    high.structure.as_mut().unwrap().blocks[1].base = 110.0;
    invalid(high, "below 120 m");
    let mut many = l_shape(0.0);
    many.structure.as_mut().unwrap().blocks = (0..33)
        .map(|i| block(f64::from(i), 0.0, 2.0, 2.0, 2.0, &[Face::Roof]))
        .collect();
    invalid(many, "at most 32");
    let mut empty = l_shape(0.0);
    empty.structure.as_mut().unwrap().blocks.clear();
    invalid(empty, "at least one block");
}

#[test]
fn structure_requests_parse_with_defaults() -> Result<(), Box<dyn std::error::Error>> {
    let json = serde_json::json!({
        "takeoff": offset(-30.0, -30.0),
        "landing": offset(30.0, -30.0),
        "structure": {
            "center": BASE,
            "blocks": [{ "x": 0, "y": 0, "width": 10, "depth": 10, "height": 8, "faces": ["roof"] }],
        },
    });
    let parsed: InspectionRequest = serde_json::from_value(json.clone())?;
    let structure = parsed.structure.ok_or("structure")?;
    assert_eq!(structure.rotation, 0.0);
    assert_eq!(structure.blocks[0].base, 0.0);
    let mut extra = json;
    extra["structure"]["blocks"][0]["colour"] = "red".into();
    assert!(serde_json::from_value::<InspectionRequest>(extra).is_err());
    Ok(())
}
