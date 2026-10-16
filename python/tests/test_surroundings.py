"""The buildings around an inspected one, for planner fixtures."""

import json

from drone_traj import surroundings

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


def part(identifier, geometry, **tags):
    return {
        "type": "way",
        "id": identifier,
        "tags": {"building:part": "yes", **tags},
        "geometry": geometry,
    }


def test_query_asks_for_buildings_and_parts_around_the_point():
    query = surroundings.overpass_around_query(LAT, LON, 150)
    for selector in ('way["building"]', 'relation["building"]', 'way["building:part"]'):
        assert f"{selector}(around:150,{LAT:.7f},{LON:.7f})" in query
    assert query.endswith("out geom tags;")


def test_source_splits_the_target_from_its_surroundings():
    elements = [
        way(1, square(LON - D / 2, LAT - D / 2), name="Church", height="20"),
        part(10, square(LON - D / 2, LAT - D / 2, D / 2), height="30"),
        way(2, square(LON + 3 * D, LAT), **{"building:levels": "4"}),
        way(3, square(LON - 6 * D, LAT)),
        way(4, square(LON, LAT + 9 * D), building="no"),
    ]
    found = surroundings.source(elements, LAT, LON, 150)
    assert found["format"] == surroundings.SOURCE_FORMAT
    assert found["target"]["id"] == "way/1"
    assert [p["id"] for p in found["target"]["parts"]] == ["way/10"]
    # Nearest first; building=no is not a building.
    assert [b["id"] for b in found["surroundings"]] == ["way/2", "way/3"]
    assert found["surroundings"][0]["levels"] == 4
    assert found["surroundings"][1]["height"] is None
    assert "OpenStreetMap" in found["attribution"]


def test_main_writes_the_source_from_a_saved_answer(tmp_path):
    answer = tmp_path / "answer.json"
    answer.write_text(json.dumps({"elements": [way(1, square(LON - D / 2, LAT - D / 2))]}))
    out = tmp_path / "fixture" / "source.json"
    surroundings.main(
        [
            "--latitude",
            str(LAT),
            "--longitude",
            str(LON),
            "--elements",
            str(answer),
            "--out",
            str(out),
        ]
    )
    written = json.loads(out.read_text())
    assert written["target"]["id"] == "way/1"
    assert written["surroundings"] == []
