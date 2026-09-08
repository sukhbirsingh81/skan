//! Validated Cartesian quantities and piecewise constant-acceleration references.
//! Coordinates use a fixed local frame with positive z upward. Times are elapsed seconds.

use serde::Serialize;
use thiserror::Error;

pub mod environment;
pub use environment::WindField;

/// Failure to represent a quantity, interval or trajectory in binary64 arithmetic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum Error {
    /// A quantity or arithmetic result is NaN or infinite.
    #[error("non-finite {0}")]
    NonFinite(&'static str),
    /// A limit must be strictly positive.
    #[error("{0} must be positive")]
    InvalidLimit(&'static str),
    /// Elapsed time must be finite, nonnegative and within the requested interval.
    #[error("time outside the valid interval")]
    InvalidTime,
    /// A trajectory must start at time zero and have strictly increasing switch times.
    #[error("invalid segment schedule")]
    InvalidSchedule,
    /// An environment or numerical parameter is outside its documented range.
    #[error("invalid parameter: {0}")]
    InvalidParameter(&'static str),
}

fn finite(value: f64, name: &'static str) -> Result<f64, Error> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(Error::NonFinite(name))
    }
}

// A power of two that lifts even the smallest subnormal into the normal range.
const SUBNORMAL_SCALE: f64 = (1_u64 << 54) as f64;

macro_rules! cartesian {
    ($name:ident, $doc:literal) => {
        #[doc = $doc]
        #[derive(Debug, Clone, Copy, PartialEq, Serialize)]
        pub struct $name([f64; 3]);

        impl $name {
            /// The zero vector in this quantity's units.
            pub const ZERO: Self = Self([0.0; 3]);

            /// Constructs a vector from finite x, y and z components.
            pub fn new(x: f64, y: f64, z: f64) -> Result<Self, Error> {
                for c in [x, y, z] {
                    finite(c, stringify!($name))?;
                }
                Ok(Self([x, y, z]))
            }

            /// Returns the x, y and z components in that order.
            pub fn components(self) -> [f64; 3] {
                self.0
            }

            /// Euclidean magnitude in this quantity's units. Fails on overflow.
            pub fn norm(self) -> Result<f64, Error> {
                let [x, y, z] = self.0;
                let magnitude = if x.abs().max(y.abs()).max(z.abs()) < f64::MIN_POSITIVE {
                    (x * SUBNORMAL_SCALE)
                        .hypot(y * SUBNORMAL_SCALE)
                        .hypot(z * SUBNORMAL_SCALE)
                        / SUBNORMAL_SCALE
                } else {
                    x.hypot(y).hypot(z)
                };
                finite(magnitude, "vector magnitude")
            }
        }
    };
}

cartesian!(Position, "Local Cartesian position in metres.");
cartesian!(Velocity, "Local Cartesian velocity in metres per second.");
cartesian!(
    Acceleration,
    "Net Cartesian acceleration in metres per second squared."
);

/// A geometric endpoint, specified solely by position in Phase 0.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Waypoint {
    /// Local position in metres.
    pub position: Position,
}

/// Positive, finite Euclidean speed and acceleration limits.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Limits {
    max_speed: f64,
    max_acceleration: f64,
}

impl Limits {
    /// Constructs magnitude limits in m/s and m/s², respectively.
    pub fn new(max_speed: f64, max_acceleration: f64) -> Result<Self, Error> {
        for (value, name) in [
            (max_speed, "maximum speed"),
            (max_acceleration, "maximum acceleration"),
        ] {
            if finite(value, name)? <= 0.0 {
                return Err(Error::InvalidLimit(name));
            }
        }
        Ok(Self {
            max_speed,
            max_acceleration,
        })
    }

    /// Maximum Euclidean speed in m/s.
    pub fn max_speed(self) -> f64 {
        self.max_speed
    }

    /// Maximum Euclidean acceleration in m/s².
    pub fn max_acceleration(self) -> f64 {
        self.max_acceleration
    }
}

/// Point-mass position and velocity at a nonnegative elapsed time.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct State {
    position: Position,
    velocity: Velocity,
    time: f64,
}

impl State {
    /// Constructs a state with time in seconds since the trajectory epoch.
    pub fn new(position: Position, velocity: Velocity, time: f64) -> Result<Self, Error> {
        if finite(time, "elapsed time")? < 0.0 {
            return Err(Error::InvalidTime);
        }
        Ok(Self {
            position,
            velocity,
            time,
        })
    }

    /// Local position in metres.
    pub fn position(self) -> Position {
        self.position
    }

    /// Local velocity in m/s.
    pub fn velocity(self) -> Velocity {
        self.velocity
    }

    /// Elapsed time in seconds.
    pub fn time(self) -> f64 {
        self.time
    }

    /// Analytically advances to an absolute elapsed time under constant net acceleration.
    /// Equal times return the same state. Rejects reverse time and numerical overflow,
    /// including an unrepresentable position extremum inside the interval.
    pub fn advance_to(self, end_time: f64, acceleration: Acceleration) -> Result<Self, Error> {
        let dt = finite(end_time, "end time")? - self.time;
        if dt < 0.0 {
            return Err(Error::InvalidTime);
        }
        let mut p = self.position.0;
        let mut v = self.velocity.0;
        for i in 0..3 {
            let a = acceleration.0[i];
            let end_v = finite(a.mul_add(dt, v[i]), "velocity")?;
            if (v[i] > 0.0 && end_v < 0.0) || (v[i] < 0.0 && end_v > 0.0) {
                let turn = finite(-v[i] / a, "turning time")?;
                let extreme = if turn >= f64::MIN_POSITIVE * 2.0 {
                    v[i].mul_add(0.5 * turn, p[i])
                } else {
                    (0.5 * v[i]).mul_add(turn, p[i])
                };
                finite(extreme, "interior position")?;
            }
            p[i] = position_at(p[i], v[i], a, dt)?;
            v[i] = end_v;
        }
        Self::new(Position(p), Velocity(v), end_time)
    }
}

// p + (v + a*dt/2)*dt. Fuse the inner sum to retain cancellation residuals.
// Use exact power-of-two rescaling when a subnormal factor would lose bits.
fn position_at(p: f64, v: f64, a: f64, dt: f64) -> Result<f64, Error> {
    let (mean, time_factor) =
        if dt >= f64::MIN_POSITIVE * SUBNORMAL_SCALE && v.abs().max(a.abs()) <= f64::MIN_POSITIVE {
            let scaled_mean = (a * SUBNORMAL_SCALE).mul_add(0.5 * dt, v * SUBNORMAL_SCALE);
            (scaled_mean, dt / SUBNORMAL_SCALE)
        } else if dt < 2.0 * f64::MIN_POSITIVE {
            ((0.5 * a).mul_add(dt, v), dt)
        } else {
            (a.mul_add(0.5 * dt, v), dt)
        };
    finite(
        finite(mean, "mean velocity")?.mul_add(time_factor, p),
        "position",
    )
}

/// Constant-acceleration interval with its analytically derived initial state.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Segment {
    start: State,
    end_time: f64,
    acceleration: Acceleration,
}

impl Segment {
    /// State at the inclusive beginning of this segment.
    pub fn start(&self) -> State {
        self.start
    }
    /// Absolute elapsed time in seconds at the end of this segment.
    pub fn end_time(&self) -> f64 {
        self.end_time
    }
    /// Net acceleration throughout the half-open interval in m/s².
    pub fn acceleration(&self) -> Acceleration {
        self.acceleration
    }
}

/// A reference state and its right-sided acceleration at a requested time.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Sample {
    /// Position, velocity and elapsed time.
    pub state: State,
    /// Right-sided acceleration in m/s², defined as zero at the final instant.
    pub acceleration: Acceleration,
}

/// Time-parameterized reference in the local z-up Cartesian frame.
///
/// Sampling is defined on the closed interval from zero to `duration()`.
/// Controllers may clamp future horizon queries to the final time for a hold.
pub trait Reference {
    /// Total reference duration in seconds, finite and nonnegative.
    fn duration(&self) -> f64;
    /// Position, velocity and acceleration at an elapsed time in seconds.
    fn sample(&self, time: f64) -> Result<Sample, Error>;
}

/// An analytic schedule of contiguous constant-acceleration intervals.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Trajectory {
    segments: Vec<Segment>,
    end: State,
}

impl Trajectory {
    /// Builds a trajectory from a time-zero state and (absolute end time, acceleration)
    /// pairs. End times must strictly increase. Empty schedules have duration zero.
    /// Each interval starts at the preceding analytic endpoint.
    pub fn new(initial: State, phases: &[(f64, Acceleration)]) -> Result<Self, Error> {
        if initial.time != 0.0 {
            return Err(Error::InvalidSchedule);
        }
        let mut start = initial;
        let mut segments = Vec::with_capacity(phases.len());
        for &(end_time, acceleration) in phases {
            if finite(end_time, "segment end time")? <= start.time {
                return Err(Error::InvalidSchedule);
            }
            let end = start.advance_to(end_time, acceleration)?;
            segments.push(Segment {
                start,
                end_time,
                acceleration,
            });
            start = end;
        }
        Ok(Self {
            segments,
            end: start,
        })
    }

    /// Ordered analytic segments. Intervals include their start and exclude their end.
    pub fn segments(&self) -> &[Segment] {
        &self.segments
    }

    /// Time-zero state, including for an empty schedule.
    pub fn initial(&self) -> State {
        self.segments.first().map_or(self.end, |s| s.start)
    }

    /// Final analytically propagated state.
    pub fn end(&self) -> State {
        self.end
    }

    /// Total elapsed time in seconds.
    pub fn duration(&self) -> f64 {
        self.end.time
    }

    /// Evaluates on [0, duration]. Uses the segment beginning at each switch,
    /// and returns zero acceleration at the final time (also for duration zero).
    pub fn evaluate(&self, time: f64) -> Result<Sample, Error> {
        if !time.is_finite() || time < 0.0 || time > self.duration() {
            return Err(Error::InvalidTime);
        }
        let index = self.segments.partition_point(|s| s.end_time <= time);
        match self.segments.get(index) {
            Some(s) => Ok(Sample {
                state: s.start.advance_to(time, s.acceleration)?,
                acceleration: s.acceleration,
            }),
            None => Ok(Sample {
                state: self.end,
                acceleration: Acceleration::ZERO,
            }),
        }
    }
}

impl Reference for Trajectory {
    fn duration(&self) -> f64 {
        self.duration()
    }

    fn sample(&self, time: f64) -> Result<Sample, Error> {
        self.evaluate(time)
    }
}
