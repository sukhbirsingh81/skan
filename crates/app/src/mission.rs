//! 4D route planning for geographically selected missions in a local east-north-up frame.

use std::{fs::File, io::Read, path::Path};

use common::{Limits, Position, Sample};
use planner::advanced::{
    Bounds, Building, RouteOptions, SmoothTrajectory, World, plan_route, plan_smooth,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{
    MAX_WAYPOINTS, PLANNING_ACCELERATION_FRACTION, PLANNING_SPEED_FRACTION, norm, position,
    sample_times,
};

const WGS84_SEMI_MAJOR: f64 = 6_378_137.0;
const WGS84_FLATTENING: f64 = 1.0 / 298.257_223_563;
const WGS84_ECCENTRICITY_SQUARED: f64 = WGS84_FLATTENING * (2.0 - WGS84_FLATTENING);
const SURFACE_OFFSET: f64 = 0.5;
pub(crate) const CLEARANCE: f64 = 1.0;
const SAMPLE_INTERVAL: f64 = 0.1;
const MAX_PLAN_DURATION: f64 = 430.0;
const MAX_SITE_FILE: u64 = 64 * 1024;
pub(crate) const FREE_SPACE_LABEL: &str = "Free-space demonstration";

/// A map selection in WGS84 geodetic coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GeoPoint {
    /// Longitude in degrees, positive east.
    pub longitude: f64,
    /// Latitude in degrees, positive north.
    pub latitude: f64,
    /// Height in metres above the WGS84 ellipsoid.
    pub height: f64,
}

impl GeoPoint {
    pub(crate) fn validate(self) -> Result<(), MissionError> {
        if !(-180.0..=180.0).contains(&self.longitude)
            || !(-85.0..=85.0).contains(&self.latitude)
            || !(-500.0..=10_000.0).contains(&self.height)
        {
            return Err(MissionError::Invalid(
                "Choose valid map points between 85° S and 85° N with ellipsoid heights from −500 to 10,000 m.",
            ));
        }
        Ok(())
    }

    fn ecef(self) -> [f64; 3] {
        let (sin_lon, cos_lon) = self.longitude.to_radians().sin_cos();
        let (sin_lat, cos_lat) = self.latitude.to_radians().sin_cos();
        let prime_vertical =
            WGS84_SEMI_MAJOR / (1.0 - WGS84_ECCENTRICITY_SQUARED * sin_lat.powi(2)).sqrt();
        let radial = (prime_vertical + self.height) * cos_lat;
        [
            radial * cos_lon,
            radial * sin_lon,
            (prime_vertical * (1.0 - WGS84_ECCENTRICITY_SQUARED) + self.height) * sin_lat,
        ]
    }
}

pub(crate) struct EnuFrame {
    origin: [f64; 3],
    axes: [[f64; 3]; 3],
}

impl EnuFrame {
    pub(crate) fn new(origin: GeoPoint) -> Self {
        let (sin_lon, cos_lon) = origin.longitude.to_radians().sin_cos();
        let (sin_lat, cos_lat) = origin.latitude.to_radians().sin_cos();
        Self {
            origin: origin.ecef(),
            axes: [
                [-sin_lon, cos_lon, 0.0],
                [-sin_lat * cos_lon, -sin_lat * sin_lon, cos_lat],
                [cos_lat * cos_lon, cos_lat * sin_lon, sin_lat],
            ],
        }
    }

    pub(crate) fn project(&self, point: GeoPoint) -> [f64; 3] {
        let ecef = point.ecef();
        let delta: [f64; 3] = std::array::from_fn(|i| ecef[i] - self.origin[i]);
        self.axes
            .map(|axis| axis.into_iter().zip(delta).map(|(a, d)| a * d).sum())
    }

    pub(crate) fn hover_position(&self, point: GeoPoint) -> Result<Position, MissionError> {
        position(self.project(GeoPoint {
            height: point.height + SURFACE_OFFSET,
            ..point
        }))
        .map_err(|_| MissionError::Failed("Could not project the selected point."))
    }
}

/// Independent planning geometry defined in a local east-north-up frame in metres.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SiteModel {
    /// Name displayed to the operator.
    pub label: String,
    /// Geodetic origin of the airspace and building coordinates.
    pub origin: GeoPoint,
    /// Lower and upper east-north-up corners of the modeled airspace.
    pub bounds: [[f64; 3]; 2],
    /// Closed boxes as [min east, min north, min up, max east, max north, max up].
    pub buildings: Vec<[f64; 6]>,
    /// Cruise waypoint height in metres above the higher endpoint. Defaults to 30 m.
    #[serde(default = "default_cruise_height")]
    pub cruise_height_m: f64,
}

fn default_cruise_height() -> f64 {
    30.0
}

/// The geometry checked for a planned mission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    /// The planner checked an empty airspace for a demonstration.
    FreeSpace,
    /// The planner used independently configured airspace and obstacle boxes.
    SiteModel,
}

/// User selections for one mission route.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MissionPlanRequest {
    /// Selected takeoff surface location.
    pub takeoff: GeoPoint,
    /// Selected landing surface location.
    pub landing: GeoPoint,
}

/// A time-parameterized 4D route.
#[derive(Debug, Serialize)]
pub struct MissionPlan {
    /// Origin of the local east-north-up frame.
    pub origin: GeoPoint,
    /// Analytic reference sampled at a regular interval and at every waypoint.
    pub reference: Vec<Sample>,
    /// Route waypoints in local east-north-up metres.
    pub waypoints: Vec<[f64; 3]>,
    /// Total geometric path length in metres.
    pub distance: f64,
    /// Reference duration in seconds.
    pub duration: f64,
    /// Geometry used by the planner.
    pub coverage: Coverage,
    /// Name of the site or the free-space mode.
    pub site_label: String,
}

/// An operator-facing mission failure.
#[derive(Debug, Error)]
pub enum MissionError {
    /// Geographic selections or site configuration are invalid.
    #[error("{0}")]
    Invalid(&'static str),
    /// The server has no suitable planning configuration.
    #[error("{0}")]
    Unavailable(&'static str),
    /// A failure while planning or sampling a mission.
    #[error("{0}")]
    Failed(&'static str),
}

pub(crate) struct Site {
    pub(crate) label: String,
    pub(crate) origin: GeoPoint,
    pub(crate) world: World,
    cruise_height: f64,
}

pub(crate) enum Geometry {
    Unavailable(&'static str),
    FreeSpace,
    Model(Site),
}

/// Planning configuration for operator missions.
pub struct MissionService {
    pub(crate) geometry: Geometry,
}

impl MissionService {
    /// Creates a service whose mission planner is disabled.
    pub fn unavailable(message: &'static str) -> Self {
        Self::new(Geometry::Unavailable(message))
    }

    /// Creates a service for an explicitly enabled free-space demonstration.
    pub fn free_space() -> Self {
        Self::new(Geometry::FreeSpace)
    }

    /// Loads a bounded JSON file containing independent site geometry.
    pub fn load_site_model(path: &Path) -> Result<Self, MissionError> {
        let mut data = Vec::new();
        File::open(path)
            .and_then(|file| file.take(MAX_SITE_FILE + 1).read_to_end(&mut data))
            .map_err(|_| {
                MissionError::Unavailable("Could not read the configured site model file.")
            })?;
        if data.len() as u64 > MAX_SITE_FILE {
            return Err(MissionError::Unavailable(
                "The configured site model file exceeds 64 KiB.",
            ));
        }
        let model = serde_json::from_slice(&data).map_err(|_| {
            MissionError::Unavailable("The configured site model file has invalid JSON or fields.")
        })?;
        Self::with_site_model(model)
    }

    /// Validates an independent site model before enabling planning.
    pub fn with_site_model(model: SiteModel) -> Result<Self, MissionError> {
        let rejected = MissionError::Unavailable(
            "The configured site model has invalid geometry or settings.",
        );
        if model.label.trim().is_empty()
            || model.label.len() > 120
            || model.label.chars().any(char::is_control)
            || model.buildings.len() > 64
            || !(1.0..=100.0).contains(&model.cruise_height_m)
            || model.origin.validate().is_err()
        {
            return Err(rejected);
        }
        for (lo, hi) in model.bounds[0].into_iter().zip(model.bounds[1]) {
            if !(-10_000.0..=10_000.0).contains(&lo)
                || !(-10_000.0..=10_000.0).contains(&hi)
                || !(0.0 < hi - lo && hi - lo <= 500.0)
            {
                return Err(rejected);
            }
        }
        let world = (|| {
            let bounds = Bounds::new(position(model.bounds[0])?, position(model.bounds[1])?)?;
            let buildings = model
                .buildings
                .into_iter()
                .map(|[a, b, c, d, e, f]| {
                    Building::new(Position::new(a, b, c)?, Position::new(d, e, f)?)
                })
                .collect::<Result<Vec<_>, _>>()?;
            World::new(bounds, buildings)
        })()
        .map_err(|_| rejected)?;
        Ok(Self::new(Geometry::Model(Site {
            label: model.label.trim().to_owned(),
            origin: model.origin,
            world,
            cruise_height: model.cruise_height_m,
        })))
    }

    fn new(geometry: Geometry) -> Self {
        Self { geometry }
    }

    /// Constructs and samples a time-parameterized route between the selections.
    pub fn plan(&self, request: MissionPlanRequest) -> Result<MissionPlan, MissionError> {
        let (origin, cruise_height, coverage, site_label) = match &self.geometry {
            Geometry::Unavailable(message) => return Err(MissionError::Unavailable(message)),
            Geometry::FreeSpace => (
                request.takeoff,
                default_cruise_height(),
                Coverage::FreeSpace,
                FREE_SPACE_LABEL,
            ),
            Geometry::Model(site) => (
                site.origin,
                site.cruise_height,
                Coverage::SiteModel,
                site.label.as_str(),
            ),
        };
        request.takeoff.validate()?;
        request.landing.validate()?;
        let [east, north, up] = EnuFrame::new(request.takeoff).project(request.landing);
        let horizontal = east.hypot(north);
        if horizontal > 300.0 {
            return Err(MissionError::Invalid(
                "Choose points within 300 m of each other horizontally.",
            ));
        }
        if up.abs() > 100.0 {
            return Err(MissionError::Invalid(
                "Choose points with a height difference of at most 100 m.",
            ));
        }
        if horizontal.hypot(up) < 1.0 {
            return Err(MissionError::Invalid(
                "Choose takeoff and landing points at least 1 m apart.",
            ));
        }

        let frame = EnuFrame::new(origin);
        let start = frame.hover_position(request.takeoff)?;
        let goal = frame.hover_position(request.landing)?;
        let [sx, sy, sz] = start.components();
        let [gx, gy, gz] = goal.components();
        let cruise_up = sz.max(gz) + cruise_height;
        let free_space;
        let world = match &self.geometry {
            Geometry::Model(site) => &site.world,
            _ => {
                free_space = empty_world(start, goal, cruise_up)?;
                &free_space
            }
        };
        let depart = position([sx, sy, cruise_up])
            .map_err(|_| MissionError::Failed("Could not determine cruise altitude."))?;
        let arrive = position([gx, gy, cruise_up])
            .map_err(|_| MissionError::Failed("Could not determine cruise altitude."))?;
        let limits = Limits::new(3.0, 2.0)
            .map_err(|_| MissionError::Failed("Could not configure the vehicle limits."))?;
        let planning_limits = Limits::new(
            PLANNING_SPEED_FRACTION * limits.max_speed(),
            PLANNING_ACCELERATION_FRACTION * limits.max_acceleration(),
        )
        .map_err(|_| MissionError::Failed("Could not configure the planner."))?;

        let trajectory = plan_trajectory(world, start, depart, arrive, goal, planning_limits)?;
        let duration = trajectory.duration();
        if duration > MAX_PLAN_DURATION || trajectory.waypoints().len() > MAX_WAYPOINTS {
            return Err(MissionError::Invalid(
                "The route exceeds the planning limits. Choose closer points.",
            ));
        }
        let waypoints: Vec<_> = trajectory
            .waypoints()
            .iter()
            .map(|point| point.components())
            .collect();
        let distance = waypoints
            .windows(2)
            .map(|leg| norm(std::array::from_fn(|axis| leg[1][axis] - leg[0][axis])))
            .sum();
        let mut times = sample_times(duration, SAMPLE_INTERVAL);
        times.extend(trajectory.legs().iter().map(|leg| leg.end_time));
        times.sort_unstable_by(f64::total_cmp);
        times.dedup();
        let reference = times
            .into_iter()
            .map(|time| trajectory.sample(time))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| MissionError::Failed("Could not sample the planned route."))?;
        Ok(MissionPlan {
            origin,
            reference,
            waypoints,
            distance,
            duration,
            coverage,
            site_label: site_label.to_owned(),
        })
    }
}

fn empty_world(start: Position, goal: Position, cruise_up: f64) -> Result<World, MissionError> {
    let [sx, sy, sz] = start.components();
    let [gx, gy, gz] = goal.components();
    (|| {
        let min = Position::new(sx.min(gx) - 10.0, sy.min(gy) - 10.0, sz.min(gz) - 2.0)?;
        let max = Position::new(sx.max(gx) + 10.0, sy.max(gy) + 10.0, cruise_up + 10.0)?;
        World::new(Bounds::new(min, max)?, Vec::new())
    })()
    .map_err(|_| MissionError::Failed("Could not create the free-space planning volume."))
}

fn plan_trajectory(
    world: &World,
    start: Position,
    depart: Position,
    arrive: Position,
    goal: Position,
    limits: Limits,
) -> Result<SmoothTrajectory, MissionError> {
    let bounds = world.bounds();
    if !bounds.contains(start) || !bounds.contains(goal) {
        return Err(MissionError::Invalid(
            "Choose both points inside the configured airspace.",
        ));
    }
    if !bounds.contains(depart) || !bounds.contains(arrive) {
        return Err(MissionError::Invalid(
            "The cruise height exceeds the configured airspace. Choose lower points.",
        ));
    }
    for (from, to, message) in [
        (
            start,
            depart,
            "The takeoff path is blocked. Choose an open takeoff point.",
        ),
        (
            arrive,
            goal,
            "The landing path is blocked. Choose an open landing point.",
        ),
    ] {
        if !world.is_segment_clear(from, to, CLEARANCE).map_err(|_| {
            MissionError::Failed("Could not check clearance at the selected points.")
        })? {
            return Err(MissionError::Invalid(message));
        }
    }
    let lower = bounds.min().components();
    let upper = bounds.max().components();
    let largest_span = upper
        .into_iter()
        .zip(lower)
        .map(|(hi, lo)| hi - lo)
        .fold(80.0, f64::max);
    let cruise = plan_route(
        world,
        depart,
        arrive,
        limits,
        RouteOptions {
            clearance: CLEARANCE,
            cell_size: largest_span / 40.0,
            max_cells: 70_000,
            ..RouteOptions::default()
        },
    )
    .map_err(|_| {
        MissionError::Invalid(
            "No route was found between the selected points in the planning model.",
        )
    })?;
    let mut waypoints = Vec::with_capacity(cruise.trajectory.waypoints().len() + 2);
    waypoints.push(start);
    waypoints.extend_from_slice(cruise.trajectory.waypoints());
    waypoints.push(goal);
    plan_smooth(&waypoints, limits)
        .map_err(|_| MissionError::Failed("Could not time the planned route."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wgs84_projection_preserves_axes_and_earth_fixed_positions() {
        let equator = GeoPoint {
            longitude: 0.0,
            latitude: 0.0,
            height: 0.0,
        };
        let frame = EnuFrame::new(equator);
        let east = frame.project(GeoPoint {
            longitude: 0.001,
            ..equator
        });
        let north = frame.project(GeoPoint {
            latitude: 0.001,
            ..equator
        });
        assert!((east[0] - 111.319_490_787_621_94).abs() < 1e-6);
        assert!(east[1].abs() < 1e-9 && east[2] < 0.0);
        assert!((north[1] - 110.574_275_816_093_32).abs() < 1e-6);
        assert!(north[0].abs() < 1e-9 && north[2] < 0.0);
        assert_eq!(
            frame.project(GeoPoint {
                height: 12.0,
                ..equator
            }),
            [0.0, 0.0, 12.0]
        );

        let frame = EnuFrame::new(GeoPoint {
            longitude: 179.9999,
            latitude: 48.0,
            height: 500.0,
        });
        let point = GeoPoint {
            longitude: -179.9991,
            latitude: 48.0002,
            height: 530.0,
        };
        let local = frame.project(point);
        assert!((74.0..75.0).contains(&local[0]));
        assert!((22.0..23.0).contains(&local[1]));
        assert!((29.99..30.01).contains(&local[2]));
        let earth_fixed = point.ecef();
        for (i, expected) in earth_fixed.into_iter().enumerate() {
            let recovered = frame.origin[i]
                + frame
                    .axes
                    .iter()
                    .zip(local)
                    .map(|(axis, offset)| axis[i] * offset)
                    .sum::<f64>();
            assert!((recovered - expected).abs() < 1e-8);
        }
    }
}
