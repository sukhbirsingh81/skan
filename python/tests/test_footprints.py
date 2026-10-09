"""Building outlines from fake OpenStreetMap servers, through the BFF."""

import json
from urllib.parse import parse_qs

import httpx2 as httpx
import pytest
from fastapi.testclient import TestClient

from drone_traj import bff, footprints

LAT, LON = 48.0, 11.0
D = 0.0001  # about 11 m north-south and 7 m east-west here


def square(lon, lat, size=D):
    """A closed Overpass way geometry."""
    corners = [(lon, lat), (lon + size, lat), (lon + size, lat + size), (lon, lat + size)]
    return [{"lon": x, "lat": y} for x, y in corners + corners[:1]]


def way(identifier, geometry, **tags):
    return {
        "type": "way",
        "id": identifier,
        "tags": {"building": "yes", **tags},
        "geometry": geometry,
    }


def overpass(elements, status=200, calls=None):
    def handle(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(parse_qs(request.content.decode())["data"][0])
        assert request.headers["user-agent"] == footprints.USER_AGENT
        return httpx.Response(status, json={"elements": elements})

    return httpx.MockTransport(handle)


@pytest.fixture
def client_for(tmp_path, monkeypatch):
    def make(transport, source="overpass"):
        monkeypatch.setenv("DRONE_BUILDING_LOOKUP", source)
        monkeypatch.setenv("DRONE_OVERPASS_URL", "https://overpass.test/api/interpreter")
        monkeypatch.setenv("DRONE_OSM_API_URL", "https://osm.test/api/0.6/")
        app = bff.create_app("http://127.0.0.1:8081", tmp_path, lookup_transport=transport)
        return TestClient(app, base_url="http://127.0.0.1:8080")

    return make


def outline(client, lat=LAT + D / 2, lon=LON + D / 2):
    return client.get("/api/building-outline", params={"latitude": lat, "longitude": lon})


def test_the_building_under_the_point_wins(client_for):
    calls = []
    near = way(1, square(LON + 2 * D, LAT), height="30")
    under = way(2, square(LON, LAT), height="12.5 m", **{"building:levels": "4", "name": "Hall"})
    client = client_for(overpass([near, under], calls=calls))
    response = outline(client)
    assert response.status_code == 200, response.text
    found = response.json()
    assert found["id"] == "way/2"
    assert found["name"] == "Hall"
    assert found["height"] == 12.5
    assert found["levels"] == 4
    assert len(found["outline"]) == 4, "the closing point is dropped"
    assert found["attribution"] == "© OpenStreetMap contributors"
    assert 'way["building"](around:25,' in calls[0]
    # Then the parts within the building's box.
    assert 'way["building:part"](' in calls[1]
    assert found["parts"] == [] and found["parts_complete"] is True
    # The same spot is answered from the cache.
    assert outline(client).json() == found
    assert len(calls) == 2


def test_the_nearest_building_is_used_when_none_contains_the_point(client_for):
    far = way(1, square(LON + 3 * D, LAT))
    near = way(2, square(LON + 1.5 * D, LAT))
    response = outline(client_for(overpass([far, near])), lon=LON)
    assert response.json()["id"] == "way/2"


def test_multipolygon_outer_ways_are_stitched(client_for):
    ring = square(LON, LAT)
    relation = {
        "type": "relation",
        "id": 7,
        "tags": {"building": "yes", "type": "multipolygon", "height": "40'"},
        "members": [
            {"type": "way", "role": "outer", "geometry": ring[:3]},
            {"type": "way", "role": "outer", "geometry": ring[2:]},
            {"type": "way", "role": "inner", "geometry": square(LON + D / 4, LAT + D / 4, D / 4)},
        ],
    }
    found = outline(client_for(overpass([relation]))).json()
    assert found["id"] == "relation/7"
    assert len(found["outline"]) == 4
    assert len(found["holes"]) == 1 and len(found["holes"][0]) == 4
    assert found["height"] == pytest.approx(40 * 0.3048)


def test_missing_outlines_and_failures_answer_clearly(client_for):
    assert outline(client_for(overpass([]))).status_code == 404
    for busy in (429, 502, 504):
        response = outline(client_for(overpass([], status=busy)))
        assert response.status_code == 503
        assert "busy" in response.json()["error"]
    assert outline(client_for(overpass([], status=500))).status_code == 502

    def broken(request):
        raise httpx.ConnectError("down")

    response = outline(client_for(httpx.MockTransport(broken)))
    assert response.status_code == 502
    assert "Draw the shape" in response.json()["error"]
    assert outline(client_for(overpass([])), lat=95).status_code == 422
    assert client_for(overpass([])).get("/api/building-outline").status_code == 400


def test_the_lookup_can_be_turned_off(client_for):
    for source in ("off", "unknown"):
        client = client_for(overpass([]), source=source)
        assert outline(client).status_code == 503
        assert client.get("/api/map-config").json()["building_lookup"] is False
    assert client_for(overpass([])).get("/api/map-config").json()["building_lookup"] is True


def test_the_osm_api_source_reads_a_small_map_box(client_for):
    requests = []
    ring = square(LON, LAT)
    nodes = [{"type": "node", "id": i + 1, **point} for i, point in enumerate(ring[:4])]
    elements = [
        *nodes,
        {
            "type": "way",
            "id": 5,
            "nodes": [1, 2, 3, 4, 1],
            "tags": {"building": "yes", "height": "9"},
        },
        {"type": "way", "id": 6, "nodes": [1, 2], "tags": {"highway": "path"}},
    ]

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"version": "0.6", "elements": elements})

    found = outline(client_for(httpx.MockTransport(handle), source="osm-api")).json()
    assert found["id"] == "way/5"
    assert found["height"] == 9.0
    assert len(found["outline"]) == 4
    (request,) = requests
    assert request.method == "GET"
    assert request.url.path == "/api/0.6/map.json"
    west, south, east, north = map(float, request.url.params["bbox"].split(","))
    assert west < LON + D / 2 < east and south < LAT + D / 2 < north
    assert (north - south) * footprints.METRES_PER_DEGREE == pytest.approx(50, abs=0.05)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("12", 12.0), ("12,5", 12.5), ("10 m", 10.0), ("100 ft", 30.48), ("tall", None), ("-3", None)],
)
def test_height_tags_are_read_in_metres(raw, expected):
    assert footprints.metres(raw) == (pytest.approx(expected) if expected else None)


def test_the_query_asks_only_for_nearby_buildings():
    query = footprints.overpass_query(48.1, 11.5)
    assert query.startswith("[out:json][timeout:10];")
    assert "around:25,48.1000000,11.5000000" in query
    assert json.dumps(query)  # plain text, no secrets or personal data


def part(identifier, geometry, **tags):
    return {
        "type": "way",
        "id": identifier,
        "tags": {"building:part": "yes", **tags},
        "geometry": geometry,
    }


def test_parts_inside_the_building_come_with_their_heights_and_roofs(client_for):
    church = way(1, square(LON, LAT), height="91", **{"roof:shape": "gabled", "name": "Church"})
    tower = part(
        2,
        square(LON, LAT, D / 3),
        height="91",
        min_height="2",
        **{"roof:shape": "Pyramidal", "roof:height": "25", "building:part": "tower"},
    )
    nave = part(
        3,
        square(LON + D / 3, LAT, 2 * D / 3),
        height="28",
        **{
            "roof:shape": "skillion",
            "roof:direction": "NNE",
            "roof:angle": "30°",
            "roof:orientation": "across",
        },
    )
    outside = part(4, square(LON + 2 * D, LAT))
    excluded = part(5, square(LON, LAT, D / 2), **{"building:part": "no"})
    found = outline(client_for(overpass([church, tower, nave, outside, excluded]))).json()
    assert found["height"] == 91
    assert found["roof"]["shape"] == "gabled"
    assert [p["id"] for p in found["parts"]] == ["way/3", "way/2"], "inside only, largest first"
    nave_part, tower_part = found["parts"]
    assert tower_part["part"] == "tower"
    assert tower_part["min_height"] == 2
    assert tower_part["roof"] == {
        "shape": "pyramidal",
        "height": 25,
        "levels": None,
        "angle": None,
        "direction": None,
        "orientation": None,
    }
    assert nave_part["roof"]["direction"] == 22.5
    assert nave_part["roof"]["angle"] == 30
    assert nave_part["roof"]["orientation"] == "across"
    assert len(nave_part["outline"]) == 4


def test_a_failed_parts_request_keeps_the_building_and_tries_again_later(client_for):
    calls = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if len(calls) == 2:
            return httpx.Response(429, json={})
        return httpx.Response(200, json={"elements": [way(1, square(LON, LAT))]})

    client = client_for(httpx.MockTransport(handle))
    first = outline(client).json()
    assert first["id"] == "way/1" and first["parts_complete"] is False
    second = outline(client).json()
    assert second["parts_complete"] is True
    assert len(calls) == 4, "the incomplete answer was not cached"


def test_the_osm_api_answer_already_holds_the_parts_of_a_small_building(client_for):
    requests = []
    ring = square(LON, LAT)
    inner = square(LON, LAT, D / 2)
    nodes = [{"type": "node", "id": i + 1, **point} for i, point in enumerate(ring[:4] + inner[:4])]
    elements = [
        *nodes,
        {"type": "way", "id": 5, "nodes": [1, 2, 3, 4, 1], "tags": {"building": "yes"}},
        {
            "type": "way",
            "id": 6,
            "nodes": [5, 6, 7, 8, 5],
            "tags": {"building:part": "yes", "height": "6", "roof:shape": "flat"},
        },
    ]

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"elements": elements})

    found = outline(client_for(httpx.MockTransport(handle), source="osm-api")).json()
    assert [p["id"] for p in found["parts"]] == ["way/6"]
    assert found["parts"][0]["height"] == 6
    assert len(requests) == 1


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("90", 90.0), ("450", 90.0), ("SW", 225.0), ("nne", 22.5), ("up", None), (None, None)],
)
def test_roof_directions_are_read_as_compass_degrees(raw, expected):
    assert footprints.direction(raw) == expected


def test_the_parts_query_asks_for_parts_in_a_box():
    query = footprints.overpass_parts_query((11.5, 48.1, 11.6, 48.2))
    assert '(way["building:part"](48.1000000,11.5000000,48.2000000,11.6000000);' in query
