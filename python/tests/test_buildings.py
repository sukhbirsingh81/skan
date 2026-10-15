"""Buildings of a drawn area from fake LoD2, Microsoft and OpenStreetMap servers."""

import gzip
import json

import httpx2 as httpx
import pytest
from fastapi.testclient import TestClient

from drone_traj import bff, buildings

# St. Peter, Munich, in UTM zone 32.
LON, LAT = 11.57577, 48.13645
E, N = 691626.65, 5334675.12


def lonlat(e, n):
    return list(buildings.from_utm(e, n))


def square_area(e, n, half):
    return [
        lonlat(e - half, n - half),
        lonlat(e + half, n - half),
        lonlat(e + half, n + half),
        lonlat(e - half, n + half),
    ]


def polygon(points):
    values = " ".join(f"{x} {y} {z}" for x, y, z in [*points, points[0]])
    return (
        "<gml:Polygon><gml:exterior><gml:LinearRing>"
        f'<gml:posList srsDimension="3">{values}</gml:posList>'
        "</gml:LinearRing></gml:exterior></gml:Polygon>"
    )


def surface(kind, points):
    return (
        f"<bldg:boundedBy><bldg:{kind}><bldg:lod2MultiSurface><gml:MultiSurface>"
        f"<gml:surfaceMember>{polygon(points)}</gml:surfaceMember>"
        f"</gml:MultiSurface></bldg:lod2MultiSurface></bldg:{kind}></bldg:boundedBy>"
    )


def box_building(identifier, e, n, size, ground, height):
    """A flat-roofed LoD2 box with its ground surface, four walls and roof."""
    x0, y0, x1, y1 = e - size, n - size, e + size, n + size
    g, t = ground, ground + height
    corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    walls = "".join(
        surface("WallSurface", [(*a, g), (*b, g), (*b, t), (*a, t)])
        for a, b in zip(corners, corners[1:] + corners[:1], strict=True)
    )
    return (
        f'<cityObjectMember><bldg:Building gml:id="{identifier}">'
        + surface("GroundSurface", [(x, y, g) for x, y in reversed(corners)])
        + walls
        + surface("RoofSurface", [(x, y, t) for x, y in corners])
        + "</bldg:Building></cityObjectMember>"
    )


def city_model(*members):
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<CityModel xmlns="http://www.opengis.net/citygml/1.0" '
        'xmlns:gml="http://www.opengis.net/gml" '
        'xmlns:bldg="http://www.opengis.net/citygml/building/1.0">'
        + "".join(members)
        + "</CityModel>"
    ).encode()


@pytest.fixture
def client_for(tmp_path, monkeypatch):
    def make(handle, lookup="osm-api"):
        monkeypatch.setenv("DRONE_BUILDING_LOOKUP", lookup)
        monkeypatch.setenv("DRONE_OSM_API_URL", "https://osm.test/api/0.6")
        monkeypatch.setenv("DRONE_LOD2_URL", "https://lod2.test/citygml")
        monkeypatch.setenv("DRONE_MICROSOFT_BUILDINGS_URL", "https://ms.test/dataset-links.csv")
        app = bff.create_app(
            "http://127.0.0.1:8081",
            tmp_path / "static",
            lookup_transport=httpx.MockTransport(handle),
            data_dir=tmp_path / "data",
        )
        return TestClient(app, base_url="http://127.0.0.1:8080")

    return make


def post(client, source, area):
    return client.post("/api/buildings", json={"source": source, "area": area})


def test_utm_round_trip_and_tile_names():
    e, n = buildings.to_utm(LON, LAT)
    assert (e, n) == pytest.approx((E, N), abs=0.05)
    assert buildings.from_utm(e, n) == pytest.approx((LON, LAT), abs=1e-8)
    area = buildings.parse_area(square_area(E, N, 20))
    assert buildings.lod2_tiles(area) == ["690_5334.gml"]
    corner = buildings.parse_area(square_area(691995, 5335995, 20))
    assert sorted(buildings.lod2_tiles(corner)) == [
        "690_5334.gml",
        "690_5336.gml",
        "692_5334.gml",
        "692_5336.gml",
    ]
    assert buildings.quadkey(LON, LAT) == "120230002"


@pytest.mark.parametrize(
    ("area", "message"),
    [
        ([[LON, LAT], [LON, LAT + 0.001]], "3 to 64 corners"),
        ([[LON, LAT], [LON, 95], [LON + 0.001, LAT]], "longitude and latitude"),
        (square_area(E, N, 400), "at most 600 m"),
        (square_area(E, N, 0.5), "too small"),
    ],
)
def test_the_area_is_checked(client_for, area, message):
    response = post(client_for(lambda r: httpx.Response(500)), "lod2", area)
    assert response.status_code == 422
    assert message in response.json()["error"]


def test_lod2_buildings_in_the_area_come_with_their_faces(client_for):
    requests = []
    tile = city_model(
        box_building("CHURCH", E, N, 10, 516.0, 30.0),
        box_building("SHED", E + 14, N, 4, 515.0, 4.0),
        box_building("FAR", E + 300, N, 5, 520.0, 10.0),
    )

    def handle(request):
        requests.append(request.url.path)
        return httpx.Response(200, content=tile)

    client = client_for(handle)
    found = post(client, "lod2", square_area(E + 4, N, 22))
    assert found.status_code == 200, found.text
    answer = found.json()
    assert answer["source"] == "lod2"
    assert "CC BY 4.0" in answer["attribution"]
    assert answer["reference"] == {"height": 515.0, "datum": "DHHN2016"}
    assert [b["id"] for b in answer["buildings"]] == ["CHURCH", "SHED"]
    church = answer["buildings"][0]
    assert church["ground"] == 1.0, "its ground above the lowest one"
    faces = church["parts"][0]["faces"]
    assert sorted(f["kind"] for f in faces) == ["ground", "roof", "wall", "wall", "wall", "wall"]
    roof = next(f for f in faces if f["kind"] == "roof")
    assert {p[2] for p in roof["rings"][0]} == {31.0}
    lon, lat, _ = roof["rings"][0][0]
    assert (lon, lat) == pytest.approx(lonlat(E - 10, N - 10), abs=1e-7)
    # The tile was kept: a second area needs no download.
    assert post(client, "lod2", square_area(E, N, 15)).json()["buildings"][0]["id"] == "CHURCH"
    assert requests == ["/citygml/690_5334.gml"]


def test_lod2_answers_clearly_outside_bavaria_and_for_empty_areas(client_for):
    missing = client_for(lambda r: httpx.Response(404))
    response = post(missing, "lod2", square_area(E, N, 20))
    assert response.status_code == 404
    assert "Bavaria only" in response.json()["error"]
    empty = client_for(lambda r: httpx.Response(200, content=city_model()))
    response = post(empty, "lod2", square_area(E, N, 20))
    assert response.status_code == 404
    assert "no building in this area" in response.json()["error"]
    # Another tile, which nothing was downloaded for yet.
    down = client_for(lambda r: httpx.Response(500))
    assert post(down, "lod2", square_area(E + 2500, N, 20)).status_code == 502


def test_microsoft_footprints_with_their_estimated_heights(client_for):
    inside = [
        lonlat(E - 5, N - 5),
        lonlat(E + 5, N - 5),
        lonlat(E + 5, N + 5),
        lonlat(E - 5, N + 5),
    ]
    unknown = [
        lonlat(E + 8, N - 2),
        lonlat(E + 12, N - 2),
        lonlat(E + 12, N + 2),
        lonlat(E + 8, N + 2),
    ]
    far = [lonlat(E + 200, N), lonlat(E + 205, N), lonlat(E + 205, N + 5)]
    lines = "\n".join(
        json.dumps(
            {
                "type": "Feature",
                "properties": {"height": h},
                "geometry": {"type": "Polygon", "coordinates": [ring + ring[:1]]},
            }
        )
        for ring, h in [(inside, 14.5), (unknown, -1), (far, 9)]
    )
    data = gzip.compress(lines.encode())
    manifest = (
        "Location,QuadKey,Url,Size,UploadDate\n"
        "Germany,120230002,https://ms.test/germany/120230002.csv.gz,1KB,2026-02-23\n"
        "Austria,120230003,https://ms.test/austria/x.csv.gz,1KB,2026-02-23\n"
    )

    def handle(request):
        if request.url.path == "/dataset-links.csv":
            return httpx.Response(200, text=manifest)
        assert request.url.path == "/germany/120230002.csv.gz"
        return httpx.Response(200, content=data)

    answer = post(client_for(handle), "microsoft", square_area(E + 3, N, 20)).json()
    assert answer["source"] == "microsoft"
    assert "ODbL" in answer["attribution"]
    heights = [b["parts"][0]["height"] for b in answer["buildings"]]
    assert heights == [14.5, None]
    assert len(answer["buildings"][0]["parts"][0]["outline"]) == 4


def test_openstreetmap_buildings_of_the_area_with_their_parts(client_for):
    def node(i, e, n):
        lon, lat = lonlat(e, n)
        return {"type": "node", "id": i, "lon": lon, "lat": lat}

    nodes = [
        node(1, E - 10, N - 10),
        node(2, E + 10, N - 10),
        node(3, E + 10, N + 10),
        node(4, E - 10, N + 10),
        node(5, E - 10, N - 10 + 0.0),
        node(6, E, N - 10),
        node(7, E, N + 10),
        node(11, E + 100, N),
        node(12, E + 110, N),
        node(13, E + 110, N + 10),
    ]
    elements = [
        *nodes,
        {
            "type": "way",
            "id": 100,
            "nodes": [1, 2, 3, 4, 1],
            "tags": {"building": "church", "name": "St. Test", "height": "40"},
        },
        {
            "type": "way",
            "id": 101,
            "nodes": [1, 6, 7, 4, 1],
            "tags": {"building:part": "yes", "height": "40"},
        },
        {
            "type": "way",
            "id": 102,
            "nodes": [6, 2, 3, 7, 6],
            "tags": {"building:part": "yes", "height": "20", "roof:shape": "gabled"},
        },
        {"type": "way", "id": 200, "nodes": [11, 12, 13, 11], "tags": {"building": "yes"}},
    ]
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(200, json={"elements": elements})

    answer = post(client_for(handle), "osm", square_area(E, N, 25)).json()
    assert [b["id"] for b in answer["buildings"]] == ["way/100"]
    church = answer["buildings"][0]
    assert church["name"] == "St. Test"
    assert sorted(p["id"] for p in church["parts"]) == ["way/101", "way/102"]
    (request,) = requests
    assert request.url.path == "/api/0.6/map.json"
    west, south, east, north = map(float, request.url.params["bbox"].split(","))
    assert west < lonlat(E - 25, N)[0] and east > lonlat(E + 25, N)[0], "widened beyond the area"


def test_the_sources_are_listed_and_checked(client_for):
    client = client_for(lambda r: httpx.Response(500))
    assert client.get("/api/map-config").json()["building_sources"] == ["lod2", "osm", "microsoft"]
    response = post(client, "google", square_area(E, N, 20))
    assert response.status_code == 422
    off = client_for(lambda r: httpx.Response(500), lookup="off")
    assert off.get("/api/map-config").json()["building_sources"] == ["lod2", "microsoft"]
    assert post(off, "osm", square_area(E, N, 20)).status_code == 503
    assert (
        client.post(
            "/api/buildings", content=b"[1]", headers={"content-type": "application/json"}
        ).status_code
        == 400
    )
