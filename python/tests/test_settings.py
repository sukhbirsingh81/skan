"""Local settings and browser map configuration."""

import pytest

from drone_traj.map_config import from_values
from drone_traj.settings import SettingsError, parse, resolve


def test_parses_local_map_settings_without_executing_values():
    values = parse(
        "# setup\nexport DRONE_CESIUM_ION_TOKEN='example.token'\n"
        'DRONE_ALLOW_FREE_SPACE=1 # demo\nDRONE_SITE_MODEL="/test site/map.json"\n'
        "LITERAL=$(do-not-run)\nHASH='part#value'\n"
    )
    assert values["DRONE_CESIUM_ION_TOKEN"] == "example.token"
    assert values["DRONE_ALLOW_FREE_SPACE"] == "1"
    assert values["DRONE_SITE_MODEL"] == "/test site/map.json"
    assert values["LITERAL"] == "$(do-not-run)"
    assert values["HASH"] == "part#value"
    assert parse("EMPTY= # add later")["EMPTY"] == ""


def test_process_values_override_file_including_explicit_empty_values():
    values = parse("KEY=file\nKEY=last\n")
    assert resolve("KEY", None, values) == "last"
    assert resolve("KEY", "process", values) == "process"
    assert resolve("KEY", "", values) == ""
    assert resolve("ABSENT", None, values) is None


@pytest.mark.parametrize(
    "line",
    [
        "not-an-assignment",
        "1KEY=sensitive-example",
        "KEY='sensitive-example",
        "KEY=\"sensitive-example'",
    ],
)
def test_malformed_file_errors_never_echo_contents(line):
    with pytest.raises(SettingsError) as error:
        parse(line)
    assert "line 1" in str(error.value)
    assert "sensitive-example" not in str(error.value)


def test_unconfigured_access_does_not_fall_back_to_a_demo_credential():
    config = from_values(None, None, None, None, None)
    assert config["configured"] is False
    assert config["provider"] is None
    assert "ion_token" not in config
    assert "google_api_key" not in config


def test_only_the_selected_provider_credential_is_returned():
    config = from_values(" sample-ion ", "sample-google", None, None, None)
    assert config["provider"] == "cesium-ion"
    assert config["ion_token"] == "sample-ion"
    assert "google_api_key" not in config
    config = from_values(None, "sample-google", None, None, None)
    assert config["provider"] == "google"
    assert "ion_token" not in config


def test_invalid_camera_settings_use_a_finite_default():
    config = from_values(" ", None, "NaN", "91", "inf")
    assert config["configured"] is False
    assert config["initial_view"] == {
        "longitude": 11.576124,
        "latitude": 48.137154,
        "height": 520.0,
    }
