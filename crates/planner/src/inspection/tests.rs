use super::*;
use crate::advanced::Bounds;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn p(x: f64, y: f64, z: f64) -> Position {
    Position::new(x, y, z).expect("finite test position")
}

/// A 20 m × 16 m × 12 m structure centred on the origin, standing on z = 0.
fn target() -> Building {
    Building::new(p(-10.0, -8.0, 0.0), p(10.0, 8.0, 12.0)).expect("valid target")
}

fn world_with(extra: Vec<Building>) -> World {
    let mut buildings = vec![target()];
    buildings.extend(extra);
    World::new(
        Bounds::new(p(-60.0, -60.0, -2.0), p(60.0, 60.0, 50.0)).unwrap(),
        buildings,
    )
    .expect("valid world")
}

fn spec(faces: Vec<Face>) -> InspectionSpec {
    InspectionSpec {
        camera: camera(),
        standoff: 8.0,
        overlap: 0.6,
        faces,
        min_altitude: 2.0,
        max_altitude: 45.0,
        clearance: 1.0,
        dwell: 1.0,
        max_heading_rate: 45_f64.to_radians(),
        max_pitch_rate: 60_f64.to_radians(),
        max_incidence: 60_f64.to_radians(),
        max_range: 16.0,
    }
}

fn camera() -> Camera {
    Camera::new(84_f64.to_radians(), 4.0 / 3.0).expect("valid camera")
}

fn limits() -> PoseLimits {
    PoseLimits {
        motion: Limits::new(2.1, 0.8).unwrap(),
        heading_rate: 45_f64.to_radians(),
        pitch_rate: 60_f64.to_radians(),
    }
}

fn options() -> RouteOptions {
    RouteOptions {
        cell_size: 3.0,
        max_cells: 70_000,
        ..RouteOptions::default()
    }
}

#[test]
fn stations_cover_the_span_with_the_requested_overlap() {
    assert_eq!(stations(4.0, 10.0, 0.5), vec![2.0]);
    let centres = stations(30.0, 10.0, 0.5);
    assert_eq!(centres.first(), Some(&5.0));
    assert_eq!(centres.last(), Some(&25.0));
    for pair in centres.windows(2) {
        // Neighbouring footprints overlap by at least half a footprint.
        assert!(pair[1] - pair[0] <= 5.0 + 1e-12);
    }
}

#[test]
fn camera_footprint_follows_the_field_of_view() -> TestResult {
    let camera = Camera::new(90_f64.to_radians(), 2.0)?;
    let (w, h) = camera.footprint(5.0);
    assert!((w - 10.0).abs() < 1e-12 && (h - 5.0).abs() < 1e-12);
    assert!((camera.vertical_fov() - 2.0 * 0.5_f64.atan()).abs() < 1e-12);
    assert!(Camera::new(0.0, 1.0).is_err());
    assert!(Camera::new(1.0, 10.0).is_err());
    Ok(())
}

#[test]
fn side_viewpoints_face_their_wall_at_the_standoff() -> TestResult {
    let spec = spec(Face::SIDES.to_vec());
    let viewpoints = generate_viewpoints(target(), &spec)?;
    assert!(!viewpoints.is_empty());
    for vp in &viewpoints {
        let [x, y, z] = vp.position.components();
        let n = vp.face.normal();
        let [fx, fy, _] = vp.pose.basis()[0];
        assert!(
            (fx + n[0]).abs() < 1e-12 && (fy + n[1]).abs() < 1e-12,
            "camera faces the wall"
        );
        let gap = match vp.face {
            Face::Front => -8.0 - y,
            Face::Back => y - 8.0,
            Face::Right => x - 10.0,
            Face::Left => -10.0 - x,
            Face::Roof => unreachable!(),
        };
        assert!((gap - 8.0).abs() < 1e-12);
        assert!((2.0..=45.0).contains(&z));
    }
    Ok(())
}

#[test]
fn roof_viewpoints_look_straight_down_from_above() -> TestResult {
    let viewpoints = generate_viewpoints(target(), &spec(vec![Face::Roof]))?;
    assert!(viewpoints.len() >= 2);
    for vp in viewpoints {
        assert_eq!(vp.position.components()[2], 20.0);
        assert_eq!(vp.pose.pitch, -FRAC_PI_2);
    }
    Ok(())
}

#[test]
fn roof_viewpoints_above_the_altitude_band_are_skipped() {
    let mut low = spec(vec![Face::Roof]);
    low.max_altitude = 15.0;
    let result = plan_inspection(
        &world_with(Vec::new()),
        target(),
        p(30.0, 0.0, 0.5),
        p(30.0, 10.0, 0.5),
        &low,
        limits(),
        options(),
    );
    assert!(matches!(result, Err(InspectionError::NoViewpoints)));
}

#[test]
fn huge_grids_are_rejected_before_they_are_built() {
    let huge = Building::new(p(-75.0, -75.0, 0.0), p(75.0, 75.0, 120.0)).unwrap();
    let mut spec = spec(Face::ALL.to_vec());
    spec.camera = Camera::new(20_f64.to_radians(), 4.0 / 3.0).unwrap();
    spec.standoff = 3.0;
    spec.overlap = 0.9;
    spec.max_altitude = 200.0;
    let started = std::time::Instant::now();
    assert!(matches!(
        generate_viewpoints(huge, &spec),
        Err(InspectionError::Budget(_))
    ));
    assert!(matches!(
        order_viewpoints(huge, &spec, p(0.0, -100.0, 0.0)),
        Err(InspectionError::Budget(_))
    ));
    assert!(started.elapsed().as_millis() < 100);
    assert_eq!(station_count(1e9, 1.0, 0.9), MAX_VIEWPOINTS + 1);
}

#[test]
fn clamped_rows_merge_into_one_viewpoint_aimed_at_their_middle() -> TestResult {
    let mut capped = spec(vec![Face::Front]);
    capped.min_altitude = 4.0;
    capped.max_altitude = 4.0;
    capped.standoff = 3.0;
    let viewpoints = generate_viewpoints(target(), &capped)?;
    let columns = stations(20.0, capped.camera.footprint(3.0).0, capped.overlap).len();
    assert_eq!(viewpoints.len(), columns, "one viewpoint per column");
    for vp in viewpoints {
        assert_eq!(vp.position.components()[2], 4.0);
        assert!(
            (vp.aim.components()[2] - 6.0).abs() < 1e-9,
            "aims at the wall's middle"
        );
        assert!(vp.pose.pitch > 0.0);
    }
    Ok(())
}

#[test]
fn order_starts_at_the_nearest_side_and_ends_on_the_roof() -> TestResult {
    let spec = spec(Face::ALL.to_vec());
    let order = order_viewpoints(target(), &spec, p(30.0, 0.0, 0.5))?;
    assert_eq!(order.first().map(|vp| vp.face), Some(Face::Right));
    assert_eq!(order.last().map(|vp| vp.face), Some(Face::Roof));
    let faces: Vec<Face> = order
        .iter()
        .map(|vp| vp.face)
        .fold(Vec::new(), |mut faces, face| {
            if faces.last() != Some(&face) {
                faces.push(face);
            }
            faces
        });
    assert_eq!(
        faces,
        vec![Face::Right, Face::Back, Face::Left, Face::Front, Face::Roof],
        "each face is visited once, counter-clockwise"
    );
    Ok(())
}

#[test]
fn turning_in_place_respects_the_heading_rate() -> TestResult {
    let here = p(0.0, 0.0, 5.0);
    let keyframes = [
        Keyframe {
            position: here,
            pose: Pose {
                heading: 3.0,
                pitch: 0.0,
            },
            dwell: 0.0,
        },
        Keyframe {
            position: here,
            pose: Pose {
                heading: -3.0,
                pitch: 0.0,
            },
            dwell: 2.0,
        },
    ];
    let (trajectory, arrivals) = time_keyframes(&keyframes, limits())?;
    // The short way round is 2π − 6 rad, not 6 rad.
    let turn = 2.0 * PI - 6.0;
    let expected = PEAK_RATE * turn / limits().heading_rate;
    assert!((arrivals[1] - expected).abs() < 1e-9);
    assert!((trajectory.duration() - expected - 2.0).abs() < 1e-9);
    let end = trajectory.sample_pose(trajectory.duration())?;
    assert!((end.pose.heading - -3.0).abs() < 1e-9);
    Ok(())
}

fn check_flight(world: &World, inspection: &Inspection, spec: &InspectionSpec) -> TestResult {
    let trajectory = &inspection.trajectory;
    let limits = limits();
    let step = 0.05;
    let mut previous: Option<PoseSample> = None;
    let mut time = 0.0;
    while time <= trajectory.duration() {
        let sample = trajectory.sample_pose(time)?;
        let position = sample.sample.state.position();
        assert!(
            world.is_segment_clear(position, position, spec.clearance)?,
            "clear at t = {time}"
        );
        let speed = sample.sample.state.velocity().norm()?;
        assert!(speed <= limits.motion.max_speed() * (1.0 + 1e-9));
        assert!(sample.sample.acceleration.norm()? <= limits.motion.max_acceleration() * 1.0001);
        if let Some(previous) = previous {
            let turn = wrap(sample.pose.heading - previous.pose.heading).abs();
            assert!(
                turn / step <= limits.heading_rate * 1.01,
                "heading rate at {time}"
            );
            let tilt = (sample.pose.pitch - previous.pose.pitch).abs();
            assert!(
                tilt / step <= limits.pitch_rate * 1.01,
                "pitch rate at {time}"
            );
        }
        previous = Some(sample);
        time += step;
    }
    for capture in &inspection.captures {
        let sample = trajectory.sample_pose(capture.time)?;
        assert_eq!(sample.sample.state.position(), capture.viewpoint.position);
        assert_eq!(sample.sample.state.velocity(), Velocity::ZERO);
        assert!(wrap(sample.pose.heading - capture.viewpoint.pose.heading).abs() < 1e-9);
        assert!((sample.pose.pitch - capture.viewpoint.pose.pitch).abs() < 1e-9);
    }
    Ok(())
}

#[test]
fn full_inspection_is_clear_within_limits_and_covers_every_face() -> TestResult {
    let world = world_with(Vec::new());
    let spec = spec(Face::ALL.to_vec());
    let start = p(-30.0, -30.0, 0.5);
    let goal = p(30.0, -30.0, 0.5);
    let inspection = plan_inspection(&world, target(), start, goal, &spec, limits(), options())?;
    assert_eq!(inspection.skipped, 0);
    assert_eq!(inspection.waypoints.first(), Some(&start));
    assert_eq!(inspection.waypoints.last(), Some(&goal));
    assert_eq!(inspection.coverage.len(), 5);
    for face in &inspection.coverage {
        assert!(
            face.fraction() >= 0.95,
            "{:?} coverage {}",
            face.face,
            face.fraction()
        );
    }
    let mut times: Vec<f64> = inspection.captures.iter().map(|c| c.time).collect();
    assert!(times.windows(2).all(|pair| pair[0] < pair[1]));
    times.dedup();
    assert_eq!(times.len(), inspection.captures.len());
    check_flight(&world, &inspection, &spec)
}

#[test]
fn neighbouring_buildings_occlude_coverage() -> TestResult {
    // A tall wall between the front face and its viewpoints hides the face.
    let wall = Building::new(p(-12.0, -12.0, 0.0), p(12.0, -11.0, 30.0))?;
    let world = world_with(vec![wall]);
    let spec = spec(vec![Face::Front, Face::Right]);
    let inspection = plan_inspection(
        &world,
        target(),
        p(30.0, 0.0, 0.5),
        p(30.0, 10.0, 0.5),
        &spec,
        limits(),
        options(),
    )?;
    assert!(
        inspection
            .captures
            .iter()
            .any(|c| c.viewpoint.face == Face::Front)
    );
    assert_eq!(inspection.coverage[0].face, Face::Front);
    assert_eq!(inspection.coverage[0].fraction(), 0.0);
    assert!(inspection.coverage[1].fraction() >= 0.95);
    check_flight(&world, &inspection, &spec)
}

#[test]
fn blocked_viewpoints_are_skipped() -> TestResult {
    // A wall through the front viewpoint plane blocks every front viewpoint.
    let wall = Building::new(p(-30.0, -16.5, 0.0), p(30.0, -15.5, 40.0))?;
    let world = world_with(vec![wall]);
    let front = generate_viewpoints(target(), &spec(vec![Face::Front]))?.len();
    let spec = spec(vec![Face::Front, Face::Right]);
    let inspection = plan_inspection(
        &world,
        target(),
        p(30.0, 0.0, 0.5),
        p(30.0, 10.0, 0.5),
        &spec,
        limits(),
        options(),
    )?;
    assert_eq!(inspection.skipped, front);
    assert!(
        inspection
            .captures
            .iter()
            .all(|c| c.viewpoint.face == Face::Right)
    );
    check_flight(&world, &inspection, &spec)
}

#[test]
fn blocked_endpoints_and_invalid_specs_are_rejected() {
    let world = world_with(Vec::new());
    let inside = p(0.0, 0.0, 5.0);
    let free = p(30.0, 0.0, 0.5);
    let run = |start, spec: &InspectionSpec| {
        plan_inspection(&world, target(), start, free, spec, limits(), options())
    };
    assert!(matches!(
        run(inside, &spec(vec![Face::Front])),
        Err(InspectionError::Route { .. })
    ));
    let mut bad = spec(vec![Face::Front]);
    bad.standoff = 0.5;
    assert!(matches!(run(free, &bad), Err(InspectionError::Invalid(_))));
    assert!(matches!(
        run(free, &spec(Vec::new())),
        Err(InspectionError::Invalid(_))
    ));
}
