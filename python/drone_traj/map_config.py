"""Runtime browser-map settings. Credentials never enter the source or build bundle."""

import math
from typing import Any

from drone_traj import settings

MAX_CREDENTIAL = 4096


def from_values(
    ion: str | None,
    google: str | None,
    longitude: str | None,
    latitude: str | None,
    height: str | None,
) -> dict[str, Any]:
    """Selects one credential: a Cesium ion token takes precedence over a Google key.

    The selected token/key is necessarily visible to the browser SDK; use a
    browser-scoped credential with the provider's origin restrictions.
    """

    def credential(raw: str | None) -> str | None:
        raw = None if raw is None else raw.strip()
        return raw if raw and len(raw) <= MAX_CREDENTIAL else None

    def number(raw: str | None, low: float, high: float, fallback: float) -> float:
        try:
            parsed = float(raw) if raw is not None else fallback
        except ValueError:
            return fallback
        return parsed if math.isfinite(parsed) and low <= parsed <= high else fallback

    ion, google = credential(ion), credential(google)
    config: dict[str, Any] = {"configured": False, "provider": None}
    if ion:
        config.update(configured=True, provider="cesium-ion", ion_token=ion)
    elif google:
        config.update(configured=True, provider="google", google_api_key=google)
    config["initial_view"] = {
        "longitude": number(longitude, -180.0, 180.0, 11.576124),
        "latitude": number(latitude, -85.0, 85.0, 48.137154),
        "height": number(height, -500.0, 10_000.0, 520.0),
    }
    return config


def browser_config() -> dict[str, Any]:
    """Reads the map settings at request time; nothing is embedded at build time."""
    return from_values(
        settings.value("DRONE_CESIUM_ION_TOKEN"),
        settings.value("DRONE_GOOGLE_MAPS_API_KEY"),
        settings.value("DRONE_MAP_LONGITUDE"),
        settings.value("DRONE_MAP_LATITUDE"),
        settings.value("DRONE_MAP_HEIGHT"),
    )
