//! A deterministic wind field and an explicit bounded gust acceleration model.

use crate::{Acceleration, Error, Position, Velocity};
use serde::Serialize;

/// Affine-in-altitude mean wind, linear drag, and bounded periodic acceleration.
///
/// Mean wind is in m/s, shear is `(m/s)/m`, drag rate is 1/s and the gust bound
/// is a Euclidean acceleration bound in m/s². Gusts are external net acceleration,
/// not wind velocity; the two quantities are deliberately represented separately.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct WindField {
    base_velocity: Velocity,
    shear: [f64; 3],
    reference_altitude: f64,
    drag_rate: f64,
    gust_bound: f64,
    gust_period: f64,
}

impl WindField {
    /// Constructs a validated field. Rates and bounds must be nonnegative; the
    /// period must be positive, including when the gust bound is zero.
    pub fn new(
        base_velocity: Velocity,
        shear: [f64; 3],
        reference_altitude: f64,
        drag_rate: f64,
        gust_bound: f64,
        gust_period: f64,
    ) -> Result<Self, Error> {
        if shear.iter().any(|x| !x.is_finite()) || !reference_altitude.is_finite() {
            return Err(Error::NonFinite("wind field"));
        }
        if !drag_rate.is_finite() || drag_rate < 0.0 {
            return Err(Error::InvalidParameter("nonnegative finite drag rate"));
        }
        if !gust_bound.is_finite() || gust_bound < 0.0 {
            return Err(Error::InvalidParameter("nonnegative finite gust bound"));
        }
        if !gust_period.is_finite() || gust_period <= 0.0 {
            return Err(Error::InvalidParameter("positive finite gust period"));
        }
        Ok(Self {
            base_velocity,
            shear,
            reference_altitude,
            drag_rate,
            gust_bound,
            gust_period,
        })
    }

    /// Zero wind, zero drag and zero gusts.
    pub fn calm() -> Self {
        Self {
            base_velocity: Velocity::ZERO,
            shear: [0.0; 3],
            reference_altitude: 0.0,
            drag_rate: 0.0,
            gust_bound: 0.0,
            gust_period: 1.0,
        }
    }

    /// Mean wind velocity at the reference altitude.
    pub fn base_velocity(self) -> Velocity {
        self.base_velocity
    }
    /// Mean wind gradient with altitude, in `(m/s)/m`.
    pub fn shear(self) -> [f64; 3] {
        self.shear
    }
    /// Altitude in metres at which the base velocity applies.
    pub fn reference_altitude(self) -> f64 {
        self.reference_altitude
    }
    /// Linear aerodynamic acceleration coefficient in inverse seconds.
    pub fn drag_rate(self) -> f64 {
        self.drag_rate
    }
    /// Euclidean bound on the external gust acceleration in m/s².
    pub fn gust_bound(self) -> f64 {
        self.gust_bound
    }
    /// Period of the deterministic gust generator in seconds.
    pub fn gust_period(self) -> f64 {
        self.gust_period
    }

    /// Mean velocity at a position and nonnegative elapsed time. The current
    /// mean field is stationary; time is checked for a consistent field API.
    pub fn velocity(self, position: Position, time: f64) -> Result<Velocity, Error> {
        check_time(time)?;
        let dz = position.components()[2] - self.reference_altitude;
        let base = self.base_velocity.components();
        let values = std::array::from_fn::<_, 3, _>(|i| self.shear[i].mul_add(dz, base[i]));
        Velocity::new(values[0], values[1], values[2])
    }

    /// Known mean drag acceleration, `drag_rate * (wind - ground_velocity)`.
    pub fn mean_disturbance(
        self,
        position: Position,
        velocity: Velocity,
        time: f64,
    ) -> Result<Acceleration, Error> {
        let wind = self.velocity(position, time)?.components();
        let ground = velocity.components();
        let a = std::array::from_fn::<_, 3, _>(|i| self.drag_rate * (wind[i] - ground[i]));
        Acceleration::new(a[0], a[1], a[2])
    }

    /// Deterministic zero-mean periodic gust. Each component has amplitude
    /// `gust_bound / sqrt(3)`, so the vector magnitude never exceeds the bound.
    pub fn gust(self, time: f64) -> Result<Acceleration, Error> {
        check_time(time)?;
        let phase = std::f64::consts::TAU * (time.rem_euclid(self.gust_period) / self.gust_period);
        let amplitude = self.gust_bound / 3.0_f64.sqrt();
        let a = std::array::from_fn::<_, 3, _>(|i| {
            amplitude * (phase + i as f64 * std::f64::consts::TAU / 3.0).sin()
        });
        Acceleration::new(a[0], a[1], a[2])
    }

    /// Full plant disturbance: known mean drag plus the bounded gust realization.
    pub fn disturbance(
        self,
        position: Position,
        velocity: Velocity,
        time: f64,
    ) -> Result<Acceleration, Error> {
        let mean = self
            .mean_disturbance(position, velocity, time)?
            .components();
        let gust = self.gust(time)?.components();
        Acceleration::new(mean[0] + gust[0], mean[1] + gust[1], mean[2] + gust[2])
    }
}

fn check_time(time: f64) -> Result<(), Error> {
    if time.is_finite() && time >= 0.0 {
        Ok(())
    } else {
        Err(Error::InvalidTime)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wind_drag_and_gust_units_are_separate() -> Result<(), Error> {
        let wind = WindField::new(
            Velocity::new(2.0, 0.0, 0.0)?,
            [0.1, 0.0, 0.0],
            0.0,
            0.5,
            0.0,
            4.0,
        )?;
        let p = Position::new(0.0, 0.0, 10.0)?;
        assert_eq!(wind.velocity(p, 0.0)?.components(), [3.0, 0.0, 0.0]);
        assert_eq!(
            wind.disturbance(p, Velocity::new(1.0, 0.0, 0.0)?, 0.0)?
                .components(),
            [1.0, 0.0, 0.0]
        );
        Ok(())
    }

    #[test]
    fn gust_respects_vector_bound_and_parameters_are_checked() -> Result<(), Error> {
        let wind = WindField::new(Velocity::ZERO, [0.0; 3], 0.0, 0.0, 1.5, 3.0)?;
        for i in 0..1000 {
            assert!(wind.gust(f64::from(i) / 17.0)?.norm()? <= 1.5);
        }
        assert!(wind.gust(-1.0).is_err());
        assert!(WindField::new(Velocity::ZERO, [0.0; 3], 0.0, -1.0, 0.0, 1.0).is_err());
        assert!(WindField::new(Velocity::ZERO, [f64::NAN; 3], 0.0, 0.0, 0.0, 1.0).is_err());
        Ok(())
    }
}
