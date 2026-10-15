"""Building outlines from OpenStreetMap.

The browser sends the point the operator tapped; the BFF asks for buildings
within a few metres and answers with the outline that contains the point, or
else the nearest one. Only the coordinates leave the machine. Results are cached
in memory and requests are sent one at a time.

Two sources are supported, chosen with `DRONE_BUILDING_LOOKUP`:

- `overpass` (default): an Overpass API server, `DRONE_OVERPASS_URL`. This is
  the service meant for reading OpenStreetMap data. The public servers are free
  but often busy; run your own or use a commercial one for dependable answers.
- `osm-api`: the `map` call of the main OpenStreetMap API, `DRONE_OSM_API_URL`,
  for a 50 m box around the point. It is fast, but the API is meant mainly for
  editing, so use it only for occasional, light use such as demonstrations.

`off` turns the lookup off.

Once the building is found, its `building:part` outlines are fetched too, for
the bounding box of the building, with their heights and roof tags, so the
browser can rebuild the building part by part (OSM Simple 3D Buildings).

Map data © OpenStreetMap contributors, available under the Open Database
License (ODbL). The browser shows that attribution with every outline it uses.
"""

import json
import math
import re
from collections import OrderedDict
from typing import Any

import anyio
import httpx2 as httpx

from drone_traj import settings, web

SOURCES = ("overpass", "osm-api", "off")
DEFAULT_OVERPASS = "https://overpass-api.de/api/interpreter"
DEFAULT_OSM_API = "https://api.openstreetmap.org/api/0.6"
ATTRIBUTION = "© OpenStreetMap contributors"
SEARCH_RADIUS = 25.0
# A box around a large building in a dense city centre can hold a few megabytes.
MAX_RESPONSE = 8 * 1024 * 1024
MAX_POINTS = 2000
CACHE_SIZE = 256
MAX_PARTS = 150
# A part belongs to the building when this share of its corners lies inside or
# on the building outline, within PART_TOLERANCE metres.
PART_SHARE = 0.8
PART_TOLERANCE = 1.0
COMPASS = {
    name: index * 22.5
    for index, name in enumerate(
        [
            "N",
            "NNE",
            "NE",
            "ENE",
            "E",
            "ESE",
            "SE",
            "SSE",
            "S",
            "SSW",
            "SW",
            "WSW",
            "W",
            "WNW",
            "NW",
            "NNW",
        ]
    )
}
TIMEOUT = httpx.Timeout(15.0, connect=4.0)
# Identifies the software only; no operator details are sent.
USER_AGENT = "drone-traj building outline lookup"
UNAVAILABLE = "The building lookup is unavailable right now. Draw the shape instead."
BUSY = "The building lookup is busy. Try again in a minute, or draw the shape instead."
_NUMBER = re.compile(r"\s*(-?\d+(?:[.,]\d+)?)\s*(m|ft|')?\s*$", re.IGNORECASE)
METRES_PER_DEGREE = 111_320.0


def configured_source() -> tuple[str, str] | None:
    """The configured source and its endpoint, or None when the lookup is off.

    An unknown source name turns the lookup off rather than guessing.
    """
    source = (settings.value("DRONE_BUILDING_LOOKUP") or "overpass").strip().lower()
    if source == "overpass":
        return source, (settings.value("DRONE_OVERPASS_URL") or DEFAULT_OVERPASS).strip()
    if source == "osm-api":
        return source, (settings.value("DRONE_OSM_API_URL") or DEFAULT_OSM_API).strip().rstrip("/")
    return None


def overpass_query(latitude: float, longitude: float) -> str:
    """Buildings, as ways or multipolygon relations, near one point, with their geometry."""
    around = f"around:{SEARCH_RADIUS:g},{latitude:.7f},{longitude:.7f}"
    return (
        "[out:json][timeout:10];"
        f'(way["building"]({around});relation["building"]["type"="multipolygon"]({around}););'
        "out tags geom;"
    )


def ring_box(ring: list[tuple[float, float]], margin: float = 2.0) -> tuple[float, ...]:
    """West, south, east and north of a ring of (lon, lat), widened by `margin` metres."""
    lons, lats = [p[0] for p in ring], [p[1] for p in ring]
    dlat = margin / METRES_PER_DEGREE
    dlon = dlat / max(math.cos(math.radians(sum(lats) / len(lats))), 0.01)
    return (min(lons) - dlon, min(lats) - dlat, max(lons) + dlon, max(lats) + dlat)


def overpass_parts_query(box: tuple[float, ...]) -> str:
    """Building parts, as ways or multipolygon relations, in a box, with their geometry."""
    west, south, east, north = box
    bbox = f"{south:.7f},{west:.7f},{north:.7f},{east:.7f}"
    return (
        "[out:json][timeout:10];"
        f'(way["building:part"]({bbox});'
        f'relation["building:part"]["type"="multipolygon"]({bbox}););'
        "out tags geom;"
    )


def overpass_area_query(box: tuple[float, ...]) -> str:
    """Buildings and building parts, as ways or multipolygon relations, in a box."""
    west, south, east, north = box
    bbox = f"{south:.7f},{west:.7f},{north:.7f},{east:.7f}"
    return (
        "[out:json][timeout:20];"
        f'(way["building"]({bbox});relation["building"]["type"="multipolygon"]({bbox});'
        f'way["building:part"]({bbox});'
        f'relation["building:part"]["type"="multipolygon"]({bbox}););'
        "out tags geom;"
    )


def bounding_box(latitude: float, longitude: float) -> str:
    """The OSM API `bbox` (west, south, east, north) reaching the search radius around a point."""
    dlat = SEARCH_RADIUS / METRES_PER_DEGREE
    dlon = dlat / max(math.cos(math.radians(latitude)), 0.01)
    return (
        f"{longitude - dlon:.7f},{latitude - dlat:.7f},{longitude + dlon:.7f},{latitude + dlat:.7f}"
    )


def from_osm_api(elements: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Gives OSM API buildings the Overpass `geom` shape: ways and relations with coordinates.

    The API returns every node of each way it lists, so building outlines are
    complete. Relation members outside the box may be missing and are skipped.
    """
    nodes = {
        e["id"]: {"lon": e["lon"], "lat": e["lat"]}
        for e in elements
        if e.get("type") == "node" and "lon" in e and "lat" in e
    }
    ways = {e["id"]: e for e in elements if e.get("type") == "way"}

    def geometry(way: dict[str, Any]) -> list[dict[str, Any]]:
        return [nodes[ref] for ref in way.get("nodes") or [] if ref in nodes]

    shaped = []
    for element in elements:
        tags = element.get("tags") or {}
        if "building" not in tags and "building:part" not in tags:
            continue
        if element.get("type") == "way":
            shaped.append({**element, "geometry": geometry(element)})
        elif element.get("type") == "relation" and tags.get("type") == "multipolygon":
            members = [
                {"role": m.get("role"), "geometry": geometry(ways[m["ref"]])}
                for m in element.get("members") or []
                if m.get("type") == "way" and m.get("ref") in ways
            ]
            shaped.append({**element, "members": members})
    return shaped


def metres(raw: str | None) -> float | None:
    """A height tag in metres: plain numbers are metres; `ft` or `'` marks feet."""
    if not raw:
        return None
    match = _NUMBER.match(raw)
    if not match:
        return None
    value = float(match.group(1).replace(",", "."))
    if (match.group(2) or "").lower() in ("ft", "'"):
        value *= 0.3048
    return value if math.isfinite(value) and 0 < value < 1000 else None


def levels(raw: str | None) -> int | None:
    try:
        value = int(float(raw or ""))
    except ValueError:
        return None
    return value if 0 < value < 300 else None


def angle(raw: str | None) -> float | None:
    """A roof pitch in degrees, between 0 and 90."""
    value = metres((raw or "").rstrip("°"))
    return value if value is not None and value < 90 else None


def direction(raw: str | None) -> float | None:
    """A compass direction in degrees from north: a number, or a point such as `NNE`."""
    text = (raw or "").strip().upper()
    if text in COMPASS:
        return COMPASS[text]
    try:
        value = float(text.rstrip("°"))
    except ValueError:
        return None
    return value % 360 if math.isfinite(value) else None


def roof(tags: dict[str, str]) -> dict[str, Any]:
    """The roof tags the browser uses to shape the roof."""
    orientation = (tags.get("roof:orientation") or "").strip().lower()
    return {
        "shape": (tags.get("roof:shape") or "").strip().lower() or None,
        "height": metres(tags.get("roof:height")),
        "levels": levels(tags.get("roof:levels")),
        "angle": angle(tags.get("roof:angle")),
        "direction": direction(tags.get("roof:direction")),
        "orientation": orientation if orientation in ("along", "across") else None,
    }


def heights(tags: dict[str, str]) -> dict[str, Any]:
    """Height tags in metres or levels, as mapped; the browser fills in what is missing."""
    return {
        "height": metres(tags.get("height")),
        "min_height": metres(tags.get("min_height")),
        "levels": levels(tags.get("building:levels")),
        "min_level": levels(tags.get("building:min_level")),
        "roof": roof(tags),
    }


def _ring(points: list[dict[str, Any]]) -> list[tuple[float, float]]:
    ring = [(float(p["lon"]), float(p["lat"])) for p in points if "lon" in p and "lat" in p]
    if len(ring) > 1 and ring[0] == ring[-1]:
        ring.pop()
    return ring


def _stitch(parts: list[list[tuple[float, float]]]) -> list[list[tuple[float, float]]]:
    """Joins open way segments of a multipolygon into closed rings by their end points."""
    rings, open_parts = [], []
    for part in parts:
        if len(part) > 2 and part[0] == part[-1]:
            rings.append(part[:-1])
        elif len(part) > 1:
            open_parts.append(part)
    while open_parts:
        chain = open_parts.pop()
        progress = True
        while progress and chain[0] != chain[-1]:
            progress = False
            for i, part in enumerate(open_parts):
                if part[0] == chain[-1]:
                    chain += part[1:]
                elif part[-1] == chain[-1]:
                    chain += part[-2::-1]
                elif part[-1] == chain[0]:
                    chain = part[:-1] + chain
                elif part[0] == chain[0]:
                    chain = part[:0:-1] + chain
                else:
                    continue
                open_parts.pop(i)
                progress = True
                break
        if len(chain) > 3 and chain[0] == chain[-1]:
            rings.append(chain[:-1])
    return rings


def _local(ring: list[tuple[float, float]], latitude: float, longitude: float):
    scale = METRES_PER_DEGREE * math.cos(math.radians(latitude))
    return [((lon - longitude) * scale, (lat - latitude) * METRES_PER_DEGREE) for lon, lat in ring]


def _contains(points: list[tuple[float, float]]) -> bool:
    """Whether the origin lies inside a polygon (even-odd rule)."""
    inside = False
    for (x0, y0), (x1, y1) in zip(points, points[1:] + points[:1], strict=True):
        if (y0 > 0) != (y1 > 0) and x0 + (x1 - x0) * -y0 / (y1 - y0) > 0:
            inside = not inside
    return inside


def _distance(points: list[tuple[float, float]]) -> float:
    """Distance from the origin to the nearest edge of a polygon, in metres."""
    best = math.inf
    for (x0, y0), (x1, y1) in zip(points, points[1:] + points[:1], strict=True):
        dx, dy = x1 - x0, y1 - y0
        length = dx * dx + dy * dy
        t = 0.0 if length == 0 else max(0.0, min(1.0, -(x0 * dx + y0 * dy) / length))
        best = min(best, math.hypot(x0 + t * dx, y0 + t * dy))
    return best


def _area(points: list[tuple[float, float]]) -> float:
    return abs(
        sum(
            x0 * y1 - x1 * y0
            for (x0, y0), (x1, y1) in zip(points, points[1:] + points[:1], strict=True)
        )
        / 2
    )


def polygons(element: dict[str, Any]) -> list[tuple[list, list[list]]]:
    """The outer rings of a way or multipolygon relation, each with the holes inside it."""
    if element.get("type") == "way":
        ring = _ring(element.get("geometry") or [])
        return [(ring, [])] if len(ring) >= 3 else []
    if element.get("type") != "relation":
        return []

    def rings(role: str) -> list[list[tuple[float, float]]]:
        return _stitch(
            [
                [
                    (float(p["lon"]), float(p["lat"]))
                    for p in member.get("geometry") or []
                    if "lon" in p and "lat" in p
                ]
                for member in element.get("members") or []
                if member.get("role") == role
            ]
        )

    outers = [ring for ring in rings("outer") if len(ring) >= 3]
    found: list[tuple[list, list[list]]] = [(ring, []) for ring in outers]
    for hole in rings("inner"):
        if len(hole) < 3:
            continue
        lon, lat = hole[0]
        for ring, holes in found:
            if _contains(_local(ring, lat, lon)):
                holes.append(hole)
                break
    return found


def _usable(ring: list[tuple[float, float]], latitude: float, longitude: float) -> bool:
    return 3 <= len(ring) <= MAX_POINTS and _area(_local(ring, latitude, longitude)) >= 1.0


def _outline(ring: list[tuple[float, float]]) -> list[list[float]]:
    return [[lon, lat] for lon, lat in ring]


def choose(elements: list[dict[str, Any]], latitude: float, longitude: float) -> dict | None:
    """The building whose outline contains the point, else the nearest, as the API answer.

    Parts are not included here; see `parts_of`.
    """
    candidates = []
    for element in elements:
        if "building" not in (element.get("tags") or {}):
            continue
        for ring, holes in polygons(element):
            if not _usable(ring, latitude, longitude):
                continue
            local = _local(ring, latitude, longitude)
            inside = _contains(local)
            candidates.append(
                (0.0 if inside else _distance(local), -_area(local), element, ring, holes)
            )
    if not candidates:
        return None
    _, _, element, ring, holes = min(candidates, key=lambda c: (c[0], c[1]))
    tags = element.get("tags") or {}
    return {
        "id": f"{element.get('type')}/{element.get('id')}",
        "name": tags.get("name"),
        "outline": _outline(ring),
        "holes": [_outline(hole) for hole in holes if len(hole) <= MAX_POINTS],
        **heights(tags),
        "parts": [],
        "parts_complete": True,
        "attribution": ATTRIBUTION,
    }


def _belongs(ring: list[tuple[float, float]], outline: list[tuple[float, float]]) -> bool:
    """Whether most corners of a part lie inside, or on, the building outline."""
    lon, lat = outline[0]
    local = _local(outline, lat, lon)
    near = 0
    for x, y in _local(ring, lat, lon):
        shifted = [(px - x, py - y) for px, py in local]
        if _contains(shifted) or _distance(shifted) <= PART_TOLERANCE:
            near += 1
    return near >= PART_SHARE * len(ring)


def parts_of(building: dict[str, Any], elements: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The `building:part` outlines that lie within the building, largest first."""
    outline = [(lon, lat) for lon, lat in building["outline"]]
    lon, lat = outline[0]
    limit = 1.2 * _area(_local(outline, lat, lon))
    found, seen = [], set()
    for element in elements:
        tags = element.get("tags") or {}
        identifier = f"{element.get('type')}/{element.get('id')}"
        part = (tags.get("building:part") or "").strip().lower()
        if not part or part == "no" or identifier == building["id"] or identifier in seen:
            continue
        seen.add(identifier)
        rings = polygons(element)
        for n, (ring, holes) in enumerate(rings):
            if not _usable(ring, lat, lon) or not _belongs(ring, outline):
                continue
            area = _area(_local(ring, lat, lon))
            if area > limit:
                continue
            found.append(
                (
                    area,
                    {
                        "id": identifier if len(rings) == 1 else f"{identifier}#{n + 1}",
                        "name": tags.get("name"),
                        "part": part,
                        "outline": _outline(ring),
                        "holes": [_outline(hole) for hole in holes if len(hole) <= MAX_POINTS],
                        **heights(tags),
                    },
                )
            )
    found.sort(key=lambda item: -item[0])
    return [part for _, part in found[:MAX_PARTS]]


class FootprintLookup:
    """Looks up outlines, one upstream request at a time, with a small in-memory cache."""

    def __init__(
        self,
        source: tuple[str, str] | None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.source = source
        self.transport = transport
        self.cache: OrderedDict[tuple[float, float], dict | None] = OrderedDict()
        self.lock = anyio.Lock()

    async def find(self, latitude: float, longitude: float) -> dict | None:
        if self.source is None:
            raise web.ApiError(503, "The building lookup is turned off. Draw the shape instead.")
        if not (
            math.isfinite(latitude)
            and math.isfinite(longitude)
            and -85 <= latitude <= 85
            and -180 <= longitude <= 180
        ):
            raise web.ApiError(422, "Choose a point on the map.")
        # About a metre: taps on the same spot share one answer.
        key = (round(latitude, 5), round(longitude, 5))
        async with self.lock:
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key]
            source, _ = self.source
            elements = await self._fetch(self._nearby(latitude, longitude))
            found = choose(elements, latitude, longitude)
            if found is not None:
                box = ring_box([(lon, lat) for lon, lat in found["outline"]])
                if not (source == "osm-api" and _within(box, latitude, longitude)):
                    # The first answer may not reach the far side of a large building.
                    try:
                        elements = await self._fetch(self._parts(box))
                    except web.ApiError:
                        found["parts_complete"] = False
                        return found  # not cached, so a later tap tries again
                found["parts"] = parts_of(found, elements)
            self.cache[key] = found
            if len(self.cache) > CACHE_SIZE:
                self.cache.popitem(last=False)
            return found

    async def area_elements(self, box: tuple[float, ...]) -> list[dict[str, Any]]:
        """Every building and building part in a box widened by 30 m, as Overpass shapes them."""
        if self.source is None:
            raise web.ApiError(503, "The building lookup is turned off. Draw the shape instead.")
        wider = ring_box([(box[0], box[1]), (box[2], box[3])], margin=30.0)
        source, url = self.source
        if source == "overpass":
            request = ("post", url, {"data": overpass_area_query(wider)})
        else:
            request = ("get", f"{url}/map.json", {"bbox": ",".join(f"{v:.7f}" for v in wider)})
        return await self._fetch(request)

    def _nearby(self, latitude: float, longitude: float):
        assert self.source is not None
        source, url = self.source
        if source == "overpass":
            return ("post", url, {"data": overpass_query(latitude, longitude)})
        return ("get", f"{url}/map.json", {"bbox": bounding_box(latitude, longitude)})

    def _parts(self, box: tuple[float, ...]):
        assert self.source is not None
        source, url = self.source
        if source == "overpass":
            return ("post", url, {"data": overpass_parts_query(box)})
        return ("get", f"{url}/map.json", {"bbox": ",".join(f"{v:.7f}" for v in box)})

    async def _fetch(self, request: tuple[str, str, dict[str, str]]) -> list[dict[str, Any]]:
        assert self.source is not None
        source, _ = self.source
        method, url, values = request
        try:
            async with httpx.AsyncClient(
                transport=self.transport,
                timeout=TIMEOUT,
                headers={"user-agent": USER_AGENT, "accept": web.JSON},
            ) as client:
                if method == "post":
                    response = await client.post(url, data=values)
                else:
                    response = await client.get(url, params=values)
        except httpx.TimeoutException as error:
            raise web.ApiError(504, UNAVAILABLE) from error
        except httpx.HTTPError as error:
            raise web.ApiError(502, UNAVAILABLE) from error
        if response.status_code in (429, 502, 503, 504):
            # Public servers answer these when their queues are full.
            raise web.ApiError(503, BUSY)
        if response.status_code != 200 or len(response.content) > MAX_RESPONSE:
            raise web.ApiError(502, UNAVAILABLE)
        try:
            elements = json.loads(response.content).get("elements")
        except (ValueError, AttributeError) as error:
            raise web.ApiError(502, UNAVAILABLE) from error
        if not isinstance(elements, list):
            return []
        return elements if source == "overpass" else from_osm_api(elements)


def _within(box: tuple[float, ...], latitude: float, longitude: float) -> bool:
    """Whether a box lies inside the OSM API box already fetched around a point."""
    west, south, east, north = (float(v) for v in bounding_box(latitude, longitude).split(","))
    return west <= box[0] and south <= box[1] and box[2] <= east and box[3] <= north
