//! Runtime browser-map settings. Credentials never enter the source or build bundle.

use crate::settings;
use serde::Serialize;

/// Initial camera target in WGS84 longitude/latitude degrees and ellipsoid metres.
#[derive(Clone, Copy, Serialize)]
pub struct MapCenter {
    /// East-positive longitude in degrees.
    pub longitude: f64,
    /// North-positive latitude in degrees.
    pub latitude: f64,
    /// Approximate target altitude, used only for the initial camera.
    pub height: f64,
}

/// Runtime map access returned only by the loopback service.
///
/// The selected token/key is necessarily visible to the browser SDK. Use a
/// browser-scoped credential with the provider's origin restrictions.
#[derive(Serialize)]
pub struct BrowserMapConfig {
    /// Whether one supported credential has been configured.
    pub configured: bool,
    /// Selected provider, or none when setup is incomplete.
    pub provider: Option<&'static str>,
    /// Browser-scoped Cesium ion token when that provider is selected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ion_token: Option<String>,
    /// Browser-scoped Google Map Tiles key when direct access is selected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub google_api_key: Option<String>,
    /// Initial map view. Endpoint picking supplies the mission locations later.
    pub initial_view: MapCenter,
}

/// Reads runtime settings. A configured ion token takes precedence over a direct
/// Google key; no credential is embedded during frontend compilation.
pub fn browser_config() -> BrowserMapConfig {
    from_values(
        settings::value("DRONE_CESIUM_ION_TOKEN"),
        settings::value("DRONE_GOOGLE_MAPS_API_KEY"),
        settings::value("DRONE_MAP_LONGITUDE"),
        settings::value("DRONE_MAP_LATITUDE"),
        settings::value("DRONE_MAP_HEIGHT"),
    )
}

fn from_values(
    ion: Option<String>,
    google: Option<String>,
    longitude: Option<String>,
    latitude: Option<String>,
    height: Option<String>,
) -> BrowserMapConfig {
    let credential = |value: Option<String>| {
        value
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty() && value.len() <= 4096)
    };
    let ion = credential(ion);
    let google = credential(google);
    let (provider, ion_token, google_api_key) = if ion.is_some() {
        (Some("cesium-ion"), ion, None)
    } else if google.is_some() {
        (Some("google"), None, google)
    } else {
        (None, None, None)
    };
    let number = |value: Option<String>, min: f64, max: f64, fallback: f64| {
        value
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && (min..=max).contains(value))
            .unwrap_or(fallback)
    };
    BrowserMapConfig {
        configured: provider.is_some(),
        provider,
        ion_token,
        google_api_key,
        initial_view: MapCenter {
            longitude: number(longitude, -180.0, 180.0, 11.576124),
            latitude: number(latitude, -85.0, 85.0, 48.137154),
            height: number(height, -500.0, 10_000.0, 520.0),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unconfigured_access_does_not_fall_back_to_a_demo_credential() {
        let config = from_values(None, None, None, None, None);
        assert!(!config.configured);
        assert!(config.provider.is_none());
        assert!(config.ion_token.is_none());
        assert!(config.google_api_key.is_none());
    }

    #[test]
    fn only_the_selected_provider_credential_is_returned() {
        let config = from_values(
            Some(" sample-ion ".to_owned()),
            Some("sample-google".to_owned()),
            None,
            None,
            None,
        );
        assert_eq!(config.provider, Some("cesium-ion"));
        assert_eq!(config.ion_token.as_deref(), Some("sample-ion"));
        assert!(config.google_api_key.is_none());
        let config = from_values(None, Some("sample-google".to_owned()), None, None, None);
        assert_eq!(config.provider, Some("google"));
        assert!(config.ion_token.is_none());
    }

    #[test]
    fn invalid_camera_settings_use_a_finite_default() {
        let config = from_values(
            Some(" ".to_owned()),
            None,
            Some("NaN".to_owned()),
            Some("91".to_owned()),
            Some("inf".to_owned()),
        );
        assert!(!config.configured);
        assert_eq!(config.initial_view.longitude, 11.576124);
        assert_eq!(config.initial_view.latitude, 48.137154);
        assert_eq!(config.initial_view.height, 520.0);
    }
}
