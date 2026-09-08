use super::*;

fn point(x: f64, y: f64, z: f64) -> Position {
    Position::new(x, y, z).unwrap()
}

fn simple_bounds(height: f64) -> Bounds {
    Bounds::new(Position::ZERO, point(10.0, 10.0, height)).unwrap()
}

fn building(min: [f64; 3], max: [f64; 3]) -> Building {
    let ([x0, y0, z0], [x1, y1, z1]) = (min, max);
    Building::new(point(x0, y0, z0), point(x1, y1, z1)).unwrap()
}

fn limits() -> Limits {
    Limits::new(4.0, 3.0).unwrap()
}

fn options() -> RouteOptions {
    RouteOptions {
        cell_size: 1.0,
        clearance: 0.2,
        ..RouteOptions::default()
    }
}

#[test]
fn smooth_reference_has_matching_derivatives_and_respects_extrema() {
    let points = [
        point(3.0, -1.0, 2.0),
        point(-3.0, 7.0, 2.0),
        point(-3.0, 7.0, 2.5),
    ];
    let trajectory = plan_smooth(&points, limits()).unwrap();
    assert_eq!(trajectory.waypoints(), &points);
    let reference: &dyn Reference = &trajectory;
    let legs = trajectory.legs();
    for (time, &position) in [0.0, legs[0].end_time, trajectory.duration()]
        .into_iter()
        .zip(&points)
    {
        let sample = reference.sample(time).unwrap();
        assert_eq!(sample.state.position(), position);
        assert_eq!(sample.state.velocity(), Velocity::ZERO);
        assert_eq!(sample.acceleration, Acceleration::ZERO);
    }
    for leg in legs {
        let duration = leg.end_time - leg.start_time;
        let middle = reference.sample(leg.start_time + 0.5 * duration).unwrap();
        let [a, b, c] = leg.start.components();
        let [x, y, z] = leg.goal.components();
        for (actual, expected) in middle.state.position().components().into_iter().zip([
            (a + x) / 2.0,
            (b + y) / 2.0,
            (c + z) / 2.0,
        ]) {
            assert!((actual - expected).abs() <= 1.0e-14);
        }
        for index in 1..20 {
            let t = duration.mul_add(index as f64 / 20.0, leg.start_time);
            let h = 1.0e-5 * duration;
            let center = reference.sample(t).unwrap();
            let before = reference.sample(t - h).unwrap();
            let after = reference.sample(t + h).unwrap();
            for axis in 0..3 {
                let velocity = (after.state.position().components()[axis]
                    - before.state.position().components()[axis])
                    / (2.0 * h);
                let acceleration = (after.state.velocity().components()[axis]
                    - before.state.velocity().components()[axis])
                    / (2.0 * h);
                assert!((center.state.velocity().components()[axis] - velocity).abs() < 1.0e-7);
                assert!((center.acceleration.components()[axis] - acceleration).abs() < 1.0e-7);
            }
        }
        for fraction in [
            0.5,
            (3.0 - 3.0_f64.sqrt()) / 6.0,
            (3.0 + 3.0_f64.sqrt()) / 6.0,
        ] {
            let sample = reference
                .sample(leg.start_time + fraction * duration)
                .unwrap();
            assert!(sample.state.velocity().norm().unwrap() <= limits().max_speed());
            assert!(sample.acceleration.norm().unwrap() <= limits().max_acceleration());
        }
    }
    let join = legs[0].end_time;
    for t in [join - 1e-6, join + 1e-6] {
        assert!(reference.sample(t).unwrap().acceleration.norm().unwrap() < 1e-4);
    }
    assert!(reference.sample(f64::NAN).is_err());
    assert!(reference.sample(-0.1).is_err());
    assert!(reference.sample(trajectory.duration().next_up()).is_err());
}

#[test]
fn subnormal_displacements_and_acceleration_limits_are_conservatively_timed() {
    let tiny = f64::from_bits(1);
    for (distance, cap) in [(tiny, 1.0), (1.0, tiny)] {
        let goal = point(distance, distance, 0.0);
        let limits = Limits::new(1.0, cap).unwrap();
        let trajectory = plan_smooth(&[Position::ZERO, goal], limits).unwrap();
        let time = trajectory.duration() * (0.5 - 3.0_f64.sqrt() / 6.0);
        let accel = trajectory.sample(time).unwrap().acceleration.components();
        let scaled = accel.map(|axis| axis / cap);
        assert!(scaled[0].hypot(scaled[1]).hypot(scaled[2]) <= 1.0);
    }
    let limits = Limits::new(1.0, 3.0 * tiny).unwrap();
    let goal = point(0.1, 0.1, 0.0);
    let world = World::new(simple_bounds(4.0), vec![]).unwrap();
    let route = plan_route(&world, Position::ZERO, goal, limits, options()).unwrap();
    let time = route.trajectory.duration() * (0.5 - 3.0_f64.sqrt() / 6.0);
    let accel = route
        .trajectory
        .sample(time)
        .unwrap()
        .acceleration
        .components();
    assert_eq!(accel, [tiny, tiny, 0.0]);
    assert!(route.metadata.peak_net_acceleration >= 2.0 * tiny);
    assert!(route.metadata.peak_net_acceleration <= limits.max_acceleration());
}

#[test]
fn stationary_trajectory_is_exact_and_empty_waypoints_fail() {
    let at = point(2.0, 3.0, 4.0);
    let trajectory = plan_smooth(&[at, at], limits()).unwrap();
    assert!(trajectory.legs().is_empty());
    assert_eq!(trajectory.duration(), 0.0);
    assert_eq!(trajectory.sample(0.0).unwrap().state.position(), at);
    assert_eq!(
        trajectory.sample(f64::MIN_POSITIVE).unwrap_err(),
        common::Error::InvalidTime
    );
    assert_eq!(
        plan_smooth(&[], limits()).unwrap_err(),
        RouteError::InvalidGeometry("empty waypoint list")
    );
    let world = World::new(simple_bounds(10.0), vec![]).unwrap();
    let route = plan_route(&world, at, at, limits(), options()).unwrap();
    assert_eq!(route.trajectory, trajectory);
    assert_eq!(route.metadata.distance, 0.0);
    assert_eq!(route.metadata.grid_cells, 0);
}

fn assert_valid_route(
    world: &World,
    route: &Route,
    start: Position,
    goal: Position,
    clearance: f64,
) {
    assert_eq!(route.trajectory.waypoints().first(), Some(&start));
    assert_eq!(route.trajectory.waypoints().last(), Some(&goal));
    for leg in route.trajectory.legs() {
        assert!(
            world
                .is_segment_clear(leg.start, leg.goal, clearance)
                .unwrap()
        );
    }
    for step in 0..101 {
        let t = step as f64 / 100.0 * route.trajectory.duration();
        let sample = route.trajectory.sample(t).unwrap();
        assert!(world.bounds().contains(sample.state.position()));
        assert!(sample.state.velocity().norm().unwrap() <= limits().max_speed());
        assert!(sample.acceleration.norm().unwrap() <= limits().max_acceleration());
    }
}

#[test]
fn routes_around_full_height_building_and_is_deterministic() {
    let world = World::new(
        simple_bounds(4.0),
        vec![building([4.0, 2.0, 0.0], [6.0, 8.0, 4.0])],
    )
    .unwrap();
    let (start, goal) = (point(1.0, 5.0, 1.0), point(9.0, 5.0, 1.0));
    assert!(!world.is_segment_clear(start, goal, 0.0).unwrap());
    let route = plan_route(&world, start, goal, limits(), options()).unwrap();
    assert_valid_route(&world, &route, start, goal, 0.2);
    assert!(route.trajectory.waypoints().iter().any(|p| {
        let y = p.components()[1];
        !(1.8..=8.2).contains(&y)
    }));
    assert!(route.metadata.distance > 8.0);
    assert!(route.metadata.expanded_nodes > 0);
    assert_eq!(
        route,
        plan_route(&world, start, goal, limits(), options()).unwrap()
    );
}

#[test]
fn routes_above_height_map_with_clearance() {
    let heights = HeightMap::new(3, 1, vec![0.0, 2.6, 0.0]).unwrap();
    let world = World::from_heightmap(simple_bounds(6.0), heights).unwrap();
    let (start, goal) = (point(1.0, 5.0, 1.0), point(9.0, 5.0, 1.0));
    let route = plan_route(&world, start, goal, limits(), options()).unwrap();
    assert_valid_route(&world, &route, start, goal, 0.2);
    assert!(
        route
            .trajectory
            .waypoints()
            .iter()
            .any(|p| p.components()[2] > 2.8)
    );
    assert_eq!(world.buildings().len(), 1);
    assert!(HeightMap::new(usize::MAX, 2, vec![]).is_err());
    assert!(HeightMap::new(1, 1, vec![f64::NAN]).is_err());
    assert!(
        World::from_heightmap(simple_bounds(3.0), HeightMap::new(1, 1, vec![3.1]).unwrap())
            .is_err()
    );
}

#[test]
fn continuous_collision_rejects_diagonal_corner_and_thin_obstacle() {
    let world = World::new(
        simple_bounds(4.0),
        vec![
            building([1.0, 1.0, 0.0], [2.0, 2.0, 2.0]),
            building([5.001, 4.0, 0.0], [5.002, 6.0, 2.0]),
        ],
    )
    .unwrap();
    assert!(
        !world
            .is_segment_clear(point(0.0, 2.0, 1.0), point(2.0, 0.0, 1.0), 0.0)
            .unwrap()
    );
    assert!(
        !world
            .is_segment_clear(point(0.0, 5.0, 1.0), point(10.0, 5.0, 1.0), 0.0)
            .unwrap()
    );
    assert!(
        world
            .is_segment_clear(point(0.0, 0.9, 1.0), point(4.0, 0.9, 1.0), 0.0)
            .unwrap()
    );
    assert!(
        !world
            .is_segment_clear(point(0.0, 0.9, 1.0), point(4.0, 0.9, 1.0), 0.1)
            .unwrap()
    );
    assert!(
        world
            .is_segment_clear(point(0.0, 5.0, 2.21), point(10.0, 5.0, 2.21), 0.2)
            .unwrap()
    );
}

#[test]
fn invalid_geometry_blocked_endpoints_and_resource_limits_are_distinct() {
    assert!(Bounds::new(Position::ZERO, point(0.0, 1.0, 1.0)).is_err());
    let bounds = simple_bounds(4.0);
    assert!(World::new(bounds, vec![building([-0.1, 3.0, 0.0], [1.0, 7.0, 2.0])]).is_err());
    let world = World::new(bounds, vec![building([4.0, 0.0, 0.0], [6.0, 10.0, 4.0])]).unwrap();
    let (start, goal) = (point(1.0, 5.0, 1.0), point(9.0, 5.0, 1.0));
    let plan =
        |start, goal, options| plan_route(&world, start, goal, limits(), options).unwrap_err();
    assert_eq!(
        plan(point(3.9, 5.0, 1.0), goal, options()),
        RouteError::BlockedEndpoint("start")
    );
    assert_eq!(
        plan(start, point(10.1, 5.0, 1.0), options()),
        RouteError::BlockedEndpoint("goal")
    );
    assert_eq!(plan(start, goal, options()), RouteError::NoRoute);
    assert_eq!(
        plan(
            start,
            goal,
            RouteOptions {
                max_cells: 10,
                ..options()
            }
        ),
        RouteError::BudgetExceeded("grid cells")
    );
    assert_eq!(
        plan(
            start,
            goal,
            RouteOptions {
                max_expansions: 1,
                ..options()
            }
        ),
        RouteError::BudgetExceeded("search expansions")
    );
    assert_eq!(
        plan(
            start,
            goal,
            RouteOptions {
                max_collision_checks: 1,
                ..options()
            }
        ),
        RouteError::BudgetExceeded("collision checks")
    );
    assert_eq!(
        plan(
            start,
            goal,
            RouteOptions {
                clearance: f64::INFINITY,
                ..options()
            }
        ),
        RouteError::InvalidOption("clearance")
    );
}

#[test]
fn headwind_requires_more_time_and_mean_certificates_cover_trajectory() {
    let bounds = Bounds::new(Position::ZERO, point(40.0, 10.0, 8.0)).unwrap();
    let world = World::new(bounds, vec![]).unwrap();
    let (start, goal) = (point(3.0, 5.0, 1.0), point(33.0, 5.0, 5.0));
    let wind_options = |wind_sign| WindConstraints {
        field: WindField::new(
            Velocity::new(wind_sign * 5.0, 0.3, 0.0).unwrap(),
            [wind_sign * 0.15, 0.0, 0.0],
            0.0,
            0.35,
            0.5,
            1.0,
        )
        .unwrap(),
        max_command_acceleration: 3.0,
        max_airspeed: Some(7.0),
    };
    let route_with = |wind| {
        plan_route(
            &world,
            start,
            goal,
            limits(),
            RouteOptions {
                wind: Some(wind),
                cell_size: 5.0,
                ..options()
            },
        )
        .unwrap()
    };
    let tailwind = route_with(wind_options(1.0));
    let headwind = route_with(wind_options(-1.0));
    assert!(
        headwind.trajectory.duration() > 1.5 * tailwind.trajectory.duration(),
        "{headwind:?} versus {tailwind:?}"
    );
    for (route, constraints) in [
        (tailwind, wind_options(1.0)),
        (headwind, wind_options(-1.0)),
    ] {
        let mean_air = route.metadata.peak_mean_airspeed_bound.unwrap();
        let mean_command = route.metadata.peak_mean_command_acceleration_bound.unwrap();
        assert!(mean_air <= constraints.max_airspeed.unwrap());
        assert!(mean_command <= constraints.max_command_acceleration);
        for i in 0..251 {
            let t = i as f64 / 250.0 * route.trajectory.duration();
            let sample = route.trajectory.sample(t).unwrap();
            let v = sample.state.velocity().components();
            let w = constraints
                .field
                .velocity(sample.state.position(), t)
                .unwrap()
                .components();
            let a = sample.acceleration.components();
            let d = constraints
                .field
                .mean_disturbance(sample.state.position(), sample.state.velocity(), t)
                .unwrap()
                .components();
            let airspeed = Velocity::new(v[0] - w[0], v[1] - w[1], v[2] - w[2])
                .unwrap()
                .norm()
                .unwrap();
            let command = Acceleration::new(a[0] - d[0], a[1] - d[1], a[2] - d[2])
                .unwrap()
                .norm()
                .unwrap();
            assert!(airspeed <= mean_air + 1.0e-10);
            assert!(command <= mean_command + 1.0e-10);
        }
    }
    let impossible = WindConstraints {
        max_airspeed: Some(1.0),
        ..wind_options(1.0)
    };
    assert_eq!(
        plan_route(
            &world,
            start,
            goal,
            limits(),
            RouteOptions {
                wind: Some(impossible),
                ..options()
            }
        )
        .unwrap_err(),
        RouteError::WindInfeasible
    );
}

#[test]
fn altitude_shear_changes_the_selected_detour() {
    let world = World::new(
        simple_bounds(6.0),
        vec![building([4.0, 2.0, 0.0], [6.0, 8.0, 2.2])],
    )
    .unwrap();
    let (start, goal) = (point(1.0, 5.0, 1.0), point(9.0, 5.0, 1.0));
    let calm = plan_route(&world, start, goal, limits(), options()).unwrap();
    assert!(
        calm.trajectory
            .waypoints()
            .iter()
            .any(|p| p.components()[2] > 2.4)
    );

    let field = WindField::new(Velocity::ZERO, [-4.0, 0.0, 0.0], 1.0, 0.1, 0.0, 1.0).unwrap();
    let options = RouteOptions {
        wind: Some(WindConstraints {
            field,
            max_command_acceleration: 3.0,
            max_airspeed: Some(3.8),
        }),
        ..options()
    };
    let sheared = plan_route(&world, start, goal, limits(), options).unwrap();
    assert_valid_route(&world, &sheared, start, goal, options.clearance);
    assert!(
        sheared
            .trajectory
            .waypoints()
            .iter()
            .all(|p| p.components()[2] < 2.4)
    );
    assert!(
        sheared
            .trajectory
            .waypoints()
            .iter()
            .any(|p| { !(1.8..=8.2).contains(&p.components()[1]) })
    );
    assert!(sheared.metadata.duration > calm.metadata.duration);
}
