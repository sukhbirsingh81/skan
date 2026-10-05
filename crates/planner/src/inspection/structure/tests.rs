use super::*;
use crate::advanced::Bounds;
use crate::inspection::{Camera, plan_inspection};
use common::Limits;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn p(x: f64, y: f64, z: f64) -> Position {
    Position::new(x, y, z).expect("finite test position")
}

fn block(min: [f64; 3], max: [f64; 3]) -> Building {
    Building::new(p(min[0], min[1], min[2]), p(max[0], max[1], max[2])).expect("valid block")
}

fn world(blocks: &[Building]) -> World {
    World::new(
        Bounds::new(p(-70.0, -70.0, -2.0), p(70.0, 70.0, 60.0)).unwrap(),
        blocks.to_vec(),
    )
    .expect("valid world")
}

fn spec() -> InspectionSpec {
    InspectionSpec {
        camera: Camera::new(84_f64.to_radians(), 4.0 / 3.0).expect("valid camera"),
        standoff: 8.0,
        overlap: 0.6,
        faces: Face::ALL.to_vec(),
        min_altitude: 2.0,
        max_altitude: 55.0,
        clearance: 1.0,
        dwell: 1.0,
        max_heading_rate: 45_f64.to_radians(),
        max_pitch_rate: 60_f64.to_radians(),
        max_incidence: 60_f64.to_radians(),
        max_range: 16.0,
    }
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

fn every_face(blocks: usize) -> Vec<Surface> {
    (0..blocks)
        .flat_map(|block| Face::ALL.map(|face| Surface { block, face }))
        .collect()
}

/// A 24 m square podium, 6 m tall, with a 10 m square tower rising to 24 m from its middle.
fn tower_on_podium() -> Vec<Building> {
    vec![
        block([-12.0, -12.0, 0.0], [12.0, 12.0, 6.0]),
        block([-5.0, -5.0, 0.0], [5.0, 5.0, 24.0]),
    ]
}

fn regions(blocks: &[Building], surface: Surface) -> Vec<Region> {
    let plane = face_plane(blocks[surface.block], surface.face);
    exposed_regions(&plane, &covers(blocks, surface.block, &plane))
}

fn area(regions: &[Region]) -> f64 {
    regions.iter().map(|r| (r.s1 - r.s0) * (r.t1 - r.t0)).sum()
}

#[test]
fn faces_inside_the_structure_are_left_out() {
    let blocks = tower_on_podium();
    // The tower's walls start above the podium roof.
    let front = regions(
        &blocks,
        Surface {
            block: 1,
            face: Face::Front,
        },
    );
    assert_eq!(
        front,
        vec![Region {
            s0: 0.0,
            s1: 10.0,
            t0: 6.0,
            t1: 24.0
        }]
    );
    // The podium roof is a ring around the tower.
    let roof = regions(
        &blocks,
        Surface {
            block: 0,
            face: Face::Roof,
        },
    );
    assert!((area(&roof) - (24.0 * 24.0 - 10.0 * 10.0)).abs() < 1e-9);
    assert!(roof.len() <= 4);
    // The podium walls and the tower roof are fully outside.
    let wall = regions(
        &blocks,
        Surface {
            block: 0,
            face: Face::Right,
        },
    );
    assert_eq!(
        wall,
        vec![Region {
            s0: 0.0,
            s1: 24.0,
            t0: 0.0,
            t1: 6.0
        }]
    );
}

#[test]
fn shared_walls_have_no_outside() {
    let blocks = vec![
        block([0.0, 0.0, 0.0], [10.0, 10.0, 8.0]),
        block([10.0, 0.0, 0.0], [20.0, 10.0, 8.0]),
    ];
    assert!(
        regions(
            &blocks,
            Surface {
                block: 0,
                face: Face::Right
            }
        )
        .is_empty()
    );
    assert!(
        regions(
            &blocks,
            Surface {
                block: 1,
                face: Face::Left
            }
        )
        .is_empty()
    );
    // A taller neighbour leaves the top of the shared wall outside.
    let blocks = vec![
        block([0.0, 0.0, 0.0], [10.0, 10.0, 8.0]),
        block([10.0, 0.0, 0.0], [20.0, 10.0, 15.0]),
    ];
    assert_eq!(
        regions(
            &blocks,
            Surface {
                block: 1,
                face: Face::Left
            }
        ),
        vec![Region {
            s0: 0.0,
            s1: 10.0,
            t0: 8.0,
            t1: 15.0
        }]
    );
}

#[test]
fn a_single_block_flies_exactly_like_a_box() -> TestResult {
    let target = block([-10.0, -8.0, 0.0], [10.0, 8.0, 12.0]);
    let world = world(&[target]);
    let spec = spec();
    let (start, goal) = (p(-30.0, -30.0, 0.5), p(30.0, -30.0, 0.5));
    let single = plan_inspection(&world, target, start, goal, &spec, limits(), options())?;
    let structure = plan_structure_inspection(
        &world,
        &[target],
        &every_face(1),
        start,
        goal,
        &spec,
        limits(),
        options(),
    )?;
    assert_eq!(structure.trajectory, single.trajectory);
    assert_eq!(structure.captures, single.captures);
    let coverage: Vec<&FaceCoverage> = structure.coverage.iter().map(|s| &s.coverage).collect();
    assert_eq!(coverage, single.coverage.iter().collect::<Vec<_>>());
    assert!(
        structure
            .coverage
            .iter()
            .all(|s| s.hidden.iter().all(|h| !h))
    );
    Ok(())
}

#[test]
fn a_tower_on_a_podium_is_covered_in_one_clear_flight() -> TestResult {
    let blocks = tower_on_podium();
    let world = world(&blocks);
    let spec = spec();
    let (start, goal) = (p(-35.0, -35.0, 0.5), p(35.0, -35.0, 0.5));
    let inspection = plan_structure_inspection(
        &world,
        &blocks,
        &every_face(2),
        start,
        goal,
        &spec,
        limits(),
        options(),
    )?;
    assert_eq!(inspection.waypoints.first(), Some(&start));
    assert_eq!(inspection.waypoints.last(), Some(&goal));
    // Both blocks are imaged, and no capture aims inside the structure.
    for block in 0..2 {
        assert!(
            inspection
                .captures
                .iter()
                .any(|c| c.viewpoint.block == block)
        );
    }
    for capture in &inspection.captures {
        let aim = capture.viewpoint.aim.components();
        let inside = blocks.iter().enumerate().any(|(i, b)| {
            let (lo, hi) = (b.bounds().min().components(), b.bounds().max().components());
            i != capture.viewpoint.block
                && (0..3).all(|a| lo[a] + 0.1 < aim[a] && aim[a] < hi[a] - 0.1)
        });
        assert!(!inside, "aim inside another block: {aim:?}");
    }
    // The tower's lower walls are inside the podium and not counted.
    let tower_front = inspection
        .coverage
        .iter()
        .find(|s| s.block == 1 && s.coverage.face == Face::Front)
        .expect("tower front coverage");
    assert!(tower_front.hidden.iter().any(|&h| h));
    assert!(tower_front.hidden.iter().any(|&h| !h));
    for surface in &inspection.coverage {
        assert!(
            surface.fraction() >= 0.9,
            "block {} {:?} coverage {}",
            surface.block,
            surface.coverage.face,
            surface.fraction()
        );
    }
    // The stitched flight never enters the clearance of either block.
    let trajectory = &inspection.trajectory;
    let mut time = 0.0;
    while time <= trajectory.duration() {
        let position = trajectory.sample_pose(time)?.sample.state.position();
        assert!(
            world.is_segment_clear(position, position, spec.clearance)?,
            "clear at {time}"
        );
        time += 0.1;
    }
    let mut times: Vec<f64> = inspection.captures.iter().map(|c| c.time).collect();
    assert!(times.windows(2).all(|pair| pair[0] < pair[1]));
    times.dedup();
    assert_eq!(times.len(), inspection.captures.len());
    Ok(())
}

#[test]
fn blocks_are_swept_one_after_another() -> TestResult {
    // Two separate wings joined by a low link: sides of one wing are finished
    // before the next wing starts.
    let blocks = vec![
        block([-24.0, -6.0, 0.0], [-8.0, 6.0, 10.0]),
        block([8.0, -6.0, 0.0], [24.0, 6.0, 10.0]),
    ];
    let surfaces: Vec<Surface> = (0..2)
        .flat_map(|block| Face::SIDES.map(|face| Surface { block, face }))
        .collect();
    let order = order_structure_viewpoints(&blocks, &surfaces, &spec(), p(-40.0, 0.0, 0.5))?;
    let switches = order
        .windows(2)
        .filter(|w| w[0].block != w[1].block)
        .count();
    assert_eq!(switches, 1);
    assert_eq!(order[0].block, 0);
    Ok(())
}

#[test]
fn invalid_structures_are_rejected() {
    let blocks = tower_on_podium();
    let spec = spec();
    let start = p(-35.0, -35.0, 0.5);
    assert!(matches!(
        order_structure_viewpoints(&blocks, &[], &spec, start),
        Err(InspectionError::Invalid(_))
    ));
    assert!(matches!(
        order_structure_viewpoints(
            &blocks,
            &[Surface {
                block: 2,
                face: Face::Roof
            }],
            &spec,
            start
        ),
        Err(InspectionError::Invalid(_))
    ));
    assert!(matches!(
        order_structure_viewpoints(&[], &every_face(0), &spec, start),
        Err(InspectionError::Invalid(_))
    ));
}
