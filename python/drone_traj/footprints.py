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
MAX_RESPONSE = 2 * 1024 * 1024
MAX_POINTS = 2000
CACHE_SIZE = 256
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
        if "building" not in tags:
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


def choose(elements: list[dict[str, Any]], latitude: float, longitude: float) -> dict | None:
    """The building whose outline contains the point, else the nearest, as the API answer."""
    candidates = []
    for element in elements:
        if element.get("type") == "way":
            rings = [_ring(element.get("geometry") or [])]
        elif element.get("type") == "relation":
            rings = _stitch(
                [
                    [
                        (float(p["lon"]), float(p["lat"]))
                        for p in member.get("geometry") or []
                        if "lon" in p and "lat" in p
                    ]
                    for member in element.get("members") or []
                    if member.get("role") == "outer"
                ]
            )
        else:
            continue
        for ring in rings:
            if len(ring) < 3 or len(ring) > MAX_POINTS:
                continue
            local = _local(ring, latitude, longitude)
            if _area(local) < 1.0:
                continue
            inside = _contains(local)
            candidates.append((0.0 if inside else _distance(local), -_area(local), element, ring))
    if not candidates:
        return None
    _, _, element, ring = min(candidates, key=lambda c: (c[0], c[1]))
    tags = element.get("tags") or {}
    return {
        "id": f"{element.get('type')}/{element.get('id')}",
        "name": tags.get("name"),
        "outline": [[lon, lat] for lon, lat in ring],
        "height": metres(tags.get("height")),
        "min_height": metres(tags.get("min_height")),
        "levels": levels(tags.get("building:levels")),
        "attribution": ATTRIBUTION,
    }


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
            elements = await self._fetch(latitude, longitude)
            found = choose(elements, latitude, longitude)
            self.cache[key] = found
            if len(self.cache) > CACHE_SIZE:
                self.cache.popitem(last=False)
            return found

    async def _fetch(self, latitude: float, longitude: float) -> list[dict[str, Any]]:
        assert self.source is not None
        source, url = self.source
        try:
            async with httpx.AsyncClient(
                transport=self.transport,
                timeout=TIMEOUT,
                headers={"user-agent": USER_AGENT, "accept": web.JSON},
            ) as client:
                if source == "overpass":
                    response = await client.post(
                        url, data={"data": overpass_query(latitude, longitude)}
                    )
                else:
                    response = await client.get(
                        f"{url}/map.json", params={"bbox": bounding_box(latitude, longitude)}
                    )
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
