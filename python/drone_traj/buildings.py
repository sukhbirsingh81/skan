"""Buildings within an area the operator draws, from one of several sources.

- `lod2`: the Bavarian surveying administration's LoD2 building models
  (CityGML, CC BY 4.0), with their real roof shapes. Tiles of 2 km cover
  Bavaria only; each is downloaded once and kept in the data directory.
- `osm`: OpenStreetMap buildings and their `building:part`s, through the
  configured outline lookup (see `footprints`).
- `microsoft`: Microsoft's Global ML Building Footprints (ODbL): footprints
  traced by machine learning with one estimated height each, where known.
  The zoom-9 tile files are downloaded once and kept in the data directory.

Only coordinates and tile names are sent to these services.

LoD2 heights are DHHN2016 normal heights. They are returned relative to the
lowest ground of the chosen buildings, so the browser can stand the model on
the ground point the operator marked, whose height is on the WGS84 ellipsoid.
"""

import csv
import gzip
import hashlib
import io
import json
import math
import os
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import anyio
import httpx2 as httpx

from drone_traj import footprints, settings, web

SOURCES = ("lod2", "osm", "microsoft")
LABELS = {
    "lod2": "Bavarian LoD2 3D buildings",
    "osm": "OpenStreetMap",
    "microsoft": "Microsoft Global ML Building Footprints",
}
ATTRIBUTION = {
    "lod2": "Bayerische Vermessungsverwaltung, CC BY 4.0",
    "osm": footprints.ATTRIBUTION,
    "microsoft": "Microsoft Global ML Building Footprints, ODbL",
}
DEFAULT_LOD2 = "https://download1.bayernwolke.de/a/lod2/citygml"
DEFAULT_MICROSOFT = (
    "https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv"
)
MAX_CORNERS = 64
MAX_SPAN = 600.0
MAX_BUILDINGS = 80
MAX_FACES = 4000
TILE = 2000
MANIFEST_AGE = 30 * 24 * 3600
DOWNLOAD_TIMEOUT = httpx.Timeout(600.0, connect=10.0)
METRES_PER_DEGREE = footprints.METRES_PER_DEGREE

B = "{http://www.opengis.net/citygml/building/1.0}"
G = "{http://www.opengis.net/gml}"
GEN = "{http://www.opengis.net/citygml/generics/1.0}"
KINDS = {
    "WallSurface": "wall",
    "RoofSurface": "roof",
    "OuterCeilingSurface": "roof",
    "GroundSurface": "ground",
    "OuterFloorSurface": "floor",
}


def data_dir() -> Path:
    """Where downloaded building data is kept: `DRONE_DATA_DIR`, or the user's cache."""
    configured = settings.value("DRONE_DATA_DIR")
    if configured:
        return Path(configured).expanduser()
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "drone-traj"


# --- UTM zone 32 (ETRS89, treated as WGS84 at this scale) ------------------

A = 6378137.0
F = 1 / 298.257223563
E2 = F * (2 - F)
EP2 = E2 / (1 - E2)
K0 = 0.9996
LON0 = math.radians(9.0)


def to_utm(lon: float, lat: float) -> tuple[float, float]:
    phi, lam = math.radians(lat), math.radians(lon)
    n = A / math.sqrt(1 - E2 * math.sin(phi) ** 2)
    t = math.tan(phi) ** 2
    c = EP2 * math.cos(phi) ** 2
    a = math.cos(phi) * (lam - LON0)
    m = A * (
        (1 - E2 / 4 - 3 * E2**2 / 64 - 5 * E2**3 / 256) * phi
        - (3 * E2 / 8 + 3 * E2**2 / 32 + 45 * E2**3 / 1024) * math.sin(2 * phi)
        + (15 * E2**2 / 256 + 45 * E2**3 / 1024) * math.sin(4 * phi)
        - (35 * E2**3 / 3072) * math.sin(6 * phi)
    )
    x = (
        K0
        * n
        * (a + (1 - t + c) * a**3 / 6 + (5 - 18 * t + t * t + 72 * c - 58 * EP2) * a**5 / 120)
    )
    y = K0 * (
        m
        + n
        * math.tan(phi)
        * (
            a * a / 2
            + (5 - t + 9 * c + 4 * c * c) * a**4 / 24
            + (61 - 58 * t + t * t + 600 * c - 330 * EP2) * a**6 / 720
        )
    )
    return x + 500000.0, y


def from_utm(x: float, y: float) -> tuple[float, float]:
    x -= 500000.0
    m = y / K0
    mu = m / (A * (1 - E2 / 4 - 3 * E2**2 / 64 - 5 * E2**3 / 256))
    e1 = (1 - math.sqrt(1 - E2)) / (1 + math.sqrt(1 - E2))
    phi1 = (
        mu
        + (3 * e1 / 2 - 27 * e1**3 / 32) * math.sin(2 * mu)
        + (21 * e1**2 / 16 - 55 * e1**4 / 32) * math.sin(4 * mu)
        + (151 * e1**3 / 96) * math.sin(6 * mu)
        + (1097 * e1**4 / 512) * math.sin(8 * mu)
    )
    n1 = A / math.sqrt(1 - E2 * math.sin(phi1) ** 2)
    t1 = math.tan(phi1) ** 2
    c1 = EP2 * math.cos(phi1) ** 2
    r1 = A * (1 - E2) / (1 - E2 * math.sin(phi1) ** 2) ** 1.5
    d = x / (n1 * K0)
    lat = phi1 - (n1 * math.tan(phi1) / r1) * (
        d * d / 2
        - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * EP2) * d**4 / 24
        + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * EP2 - 3 * c1 * c1) * d**6 / 720
    )
    lon = LON0 + (
        d
        - (1 + 2 * t1 + c1) * d**3 / 6
        + (5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * EP2 + 24 * t1 * t1) * d**5 / 120
    ) / math.cos(phi1)
    return math.degrees(lon), math.degrees(lat)


# --- The drawn area ----------------------------------------------------------


class Area:
    """The drawn polygon, in metres around its first corner for point tests."""

    def __init__(self, corners: list[tuple[float, float]]):
        self.corners = corners
        self.lon0, self.lat0 = corners[0]
        self.scale = METRES_PER_DEGREE * math.cos(math.radians(self.lat0))
        self.local = [self.metres(lon, lat) for lon, lat in corners]
        xs = [p[0] for p in self.local]
        ys = [p[1] for p in self.local]
        self.span = max(max(xs) - min(xs), max(ys) - min(ys))
        lons = [c[0] for c in corners]
        lats = [c[1] for c in corners]
        self.box = (min(lons), min(lats), max(lons), max(lats))

    def metres(self, lon: float, lat: float) -> tuple[float, float]:
        return ((lon - self.lon0) * self.scale, (lat - self.lat0) * METRES_PER_DEGREE)

    def inside(self, lon: float, lat: float) -> bool:
        x, y = self.metres(lon, lat)
        shifted = [(px - x, py - y) for px, py in self.local]
        return footprints._contains(shifted)

    def holds(self, ring: list[tuple[float, float]]) -> bool:
        """Whether a footprint belongs to the area: its centre, or most of its corners, inside."""
        if not ring:
            return False
        cx = sum(p[0] for p in ring) / len(ring)
        cy = sum(p[1] for p in ring) / len(ring)
        if self.inside(cx, cy):
            return True
        return sum(self.inside(lon, lat) for lon, lat in ring) >= 0.5 * len(ring)

    def overlaps(self, box: tuple[float, float, float, float]) -> bool:
        return not (
            box[2] < self.box[0]
            or box[0] > self.box[2]
            or box[3] < self.box[1]
            or box[1] > self.box[3]
        )


def parse_area(raw: Any) -> Area:
    if not isinstance(raw, list) or not 3 <= len(raw) <= MAX_CORNERS:
        raise web.ApiError(422, f"Draw the area with 3 to {MAX_CORNERS} corners.")
    corners = []
    for point in raw:
        if not (
            isinstance(point, list)
            and len(point) == 2
            and all(isinstance(v, (int, float)) and math.isfinite(v) for v in point)
            and -180 <= point[0] <= 180
            and -85 <= point[1] <= 85
        ):
            raise web.ApiError(422, "Each corner of the area must be a longitude and latitude.")
        corners.append((float(point[0]), float(point[1])))
    area = Area(corners)
    if area.span > MAX_SPAN:
        raise web.ApiError(422, f"Draw an area at most {MAX_SPAN:g} m across.")
    if footprints._area(area.local) < 4:
        raise web.ApiError(422, "The area is too small. Draw it around the building.")
    return area


# --- Downloads ---------------------------------------------------------------


class Unavailable(Exception):
    """The source has no data here."""


async def download(
    url: str, path: Path, transport: httpx.AsyncBaseTransport | None, missing: str
) -> Path:
    """Downloads a file once into the data directory; later calls use the kept copy."""
    if path.is_file():
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_suffix(path.suffix + ".part")
    try:
        async with (
            httpx.AsyncClient(
                transport=transport,
                timeout=DOWNLOAD_TIMEOUT,
                headers={"user-agent": footprints.USER_AGENT},
                follow_redirects=True,
            ) as client,
            client.stream("GET", url) as response,
        ):
            if response.status_code == 404:
                raise Unavailable(missing)
            if response.status_code != 200:
                raise web.ApiError(502, "The building data server did not answer. Try again.")
            expected = int(response.headers.get("content-length") or 0)
            written = 0
            with partial.open("wb") as file:
                async for chunk in response.aiter_bytes():
                    file.write(chunk)
                    written += len(chunk)
            if expected and written != expected:
                raise web.ApiError(502, "The building data download was cut short. Try again.")
    except httpx.TimeoutException as error:
        partial.unlink(missing_ok=True)
        raise web.ApiError(504, "The building data download timed out. Try again.") from error
    except httpx.HTTPError as error:
        partial.unlink(missing_ok=True)
        raise web.ApiError(502, "The building data server cannot be reached.") from error
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    partial.replace(path)
    return path


# --- Bavarian LoD2 -----------------------------------------------------------


def lod2_tiles(area: Area) -> list[str]:
    """Names of the 2 km tiles, such as `690_5334.gml`, that the area touches."""
    xs, ys = zip(*(to_utm(lon, lat) for lon, lat in area.corners), strict=True)
    names = []
    for tx in range(int(min(xs) // TILE), int(max(xs) // TILE) + 1):
        for ty in range(int(min(ys) // TILE), int(max(ys) // TILE) + 1):
            names.append(f"{tx * 2}_{ty * 2}.gml")
    return names


def _rings(polygon: ET.Element) -> list[list[tuple[float, float, float]]]:
    rings = []
    for boundary in (G + "exterior", G + "interior"):
        for ring in polygon.iter(boundary):
            values = [float(v) for text in ring.itertext() for v in text.split()]
            points = list(zip(values[0::3], values[1::3], values[2::3], strict=True))
            if len(points) > 1 and points[0] == points[-1]:
                points.pop()
            if len(points) >= 3:
                rings.append(points)
    return rings


def _surfaces(owner: ET.Element) -> list[dict[str, Any]]:
    """The bounding surfaces directly of a building or building part, in UTM."""
    found = []
    for bounded in owner.findall(B + "boundedBy"):
        for surface in bounded:
            kind = KINDS.get(surface.tag.removeprefix(B))
            if not kind:
                continue
            for polygon in surface.iter(G + "Polygon"):
                rings = _rings(polygon)
                if rings:
                    found.append({"kind": kind, "rings": rings})
    return found


def read_lod2(path: Path, area: Area) -> list[dict[str, Any]]:
    """Buildings of one tile that belong to the area, with their surfaces in UTM."""
    chosen = []
    for _, element in ET.iterparse(path, events=("end",)):
        if element.tag != B + "Building":
            continue
        owners = [element, *element.iter(B + "BuildingPart")]
        # Read the ids now: clearing the element below drops its attributes.
        building_id = element.get(G + "id") or ""
        parts = [(owner.get(G + "id") or building_id, _surfaces(owner)) for owner in owners]
        parts = [(owner, surfaces) for owner, surfaces in parts if surfaces]
        grounds = [p for _, ss in parts for s in ss if s["kind"] == "ground" for p in s["rings"][0]]
        points = [p for _, ss in parts for s in ss for ring in s["rings"] for p in ring]
        element.clear()
        if not points:
            continue
        footprint = [(x, y) for x, y, _ in (grounds or points)]
        lonlat = [from_utm(x, y) for x, y in footprint[:: max(1, len(footprint) // 200)]]
        box = (
            min(p[0] for p in lonlat),
            min(p[1] for p in lonlat),
            max(p[0] for p in lonlat),
            max(p[1] for p in lonlat),
        )
        if not area.overlaps(box) or not area.holds(lonlat):
            continue
        chosen.append(
            {
                "id": building_id,
                "parts": [{"id": owner, "surfaces": surfaces} for owner, surfaces in parts],
                "ground": min(p[2] for p in (grounds or points)),
            }
        )
    return chosen


def lod2_answer(buildings: list[dict[str, Any]]) -> dict[str, Any]:
    """Surfaces in longitude, latitude and metres above the lowest ground."""
    reference = min(b["ground"] for b in buildings)
    faces = 0
    out = []
    for building in buildings:
        parts = []
        for part in building["parts"]:
            surfaces = []
            for surface in part["surfaces"]:
                faces += 1
                if faces > MAX_FACES:
                    raise web.ApiError(422, "The area holds too much detail. Draw a smaller one.")
                surfaces.append(
                    {
                        "kind": surface["kind"],
                        "rings": [
                            [
                                [round(lon, 8), round(lat, 8), round(z - reference, 3)]
                                for lon, lat, z in ((*from_utm(x, y), z) for x, y, z in ring)
                            ]
                            for ring in surface["rings"]
                        ],
                    }
                )
            parts.append({"id": part["id"], "faces": surfaces})
        out.append(
            {
                "id": building["id"],
                "name": None,
                "ground": round(building["ground"] - reference, 3),
                "parts": parts,
            }
        )
    return {"reference": {"height": round(reference, 3), "datum": "DHHN2016"}, "buildings": out}


# --- Microsoft ---------------------------------------------------------------


def quadkey(lon: float, lat: float, zoom: int = 9) -> str:
    n = 2**zoom
    x = int((lon + 180) / 360 * n)
    s = math.sin(math.radians(lat))
    y = int((0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * n)
    digits = ""
    for i in range(zoom, 0, -1):
        mask = 1 << (i - 1)
        digits += str((1 if x & mask else 0) + (2 if y & mask else 0))
    return digits


def read_microsoft(path: Path, area: Area) -> list[dict[str, Any]]:
    found = []
    with gzip.open(path, "rt", encoding="utf-8") as lines:
        for n, line in enumerate(lines):
            try:
                feature = json.loads(line)
                ring = feature["geometry"]["coordinates"][0]
            except (ValueError, KeyError, IndexError, TypeError):
                continue
            lons = [p[0] for p in ring]
            lats = [p[1] for p in ring]
            if not area.overlaps((min(lons), min(lats), max(lons), max(lats))):
                continue
            outline = [(float(p[0]), float(p[1])) for p in ring]
            if outline and outline[0] == outline[-1]:
                outline.pop()
            if len(outline) < 3 or not area.holds(outline):
                continue
            height = (feature.get("properties") or {}).get("height")
            found.append(
                {
                    "id": f"ms/{path.stem.split('-')[0]}/{n}",
                    "name": None,
                    "parts": [
                        {
                            "id": f"ms/{path.stem.split('-')[0]}/{n}",
                            "outline": [list(p) for p in outline],
                            "height": height
                            if isinstance(height, (int, float)) and height > 0
                            else None,
                        }
                    ],
                }
            )
    return found


# --- The lookup --------------------------------------------------------------


class AreaLookup:
    """Finds the buildings of an area in one source, one request at a time."""

    def __init__(
        self,
        outlines: footprints.FootprintLookup,
        transport: httpx.AsyncBaseTransport | None = None,
        directory: Path | None = None,
    ):
        self.outlines = outlines
        self.transport = transport
        self.directory = directory
        self.lock = anyio.Lock()

    @property
    def root(self) -> Path:
        return self.directory or data_dir()

    def available(self) -> list[str]:
        return [s for s in SOURCES if s != "osm" or self.outlines.source is not None]

    async def find(self, raw_area: Any, source: Any) -> dict[str, Any]:
        if source not in SOURCES:
            raise web.ApiError(422, "Choose the building source: lod2, osm or microsoft.")
        if source not in self.available():
            raise web.ApiError(503, "The OpenStreetMap lookup is turned off.")
        area = parse_area(raw_area)
        async with self.lock:
            try:
                if source == "lod2":
                    answer = await self._lod2(area)
                elif source == "microsoft":
                    answer = await self._microsoft(area)
                else:
                    answer = await self._osm(area)
            except Unavailable as missing:
                raise web.ApiError(404, str(missing)) from missing
        if not answer["buildings"]:
            raise web.ApiError(404, f"{LABELS[source]} has no building in this area.")
        if len(answer["buildings"]) > MAX_BUILDINGS:
            raise web.ApiError(422, "The area holds too many buildings. Draw a smaller one.")
        return {
            "source": source,
            "label": LABELS[source],
            "attribution": ATTRIBUTION[source],
            "reference": None,
            **answer,
        }

    async def _lod2(self, area: Area) -> dict[str, Any]:
        base = (settings.value("DRONE_LOD2_URL") or DEFAULT_LOD2).strip().rstrip("/")
        buildings: list[dict[str, Any]] = []
        for name in lod2_tiles(area):
            path = await download(
                f"{base}/{name}",
                self.root / "lod2" / name,
                self.transport,
                "Bavarian LoD2 buildings cover Bavaria only.",
            )
            buildings += await anyio.to_thread.run_sync(read_lod2, path, area)
        if not buildings:
            return {"buildings": []}
        seen: set[str] = set()
        unique = [b for b in buildings if not (b["id"] in seen or seen.add(b["id"]))]
        return await anyio.to_thread.run_sync(lod2_answer, unique)

    async def _microsoft(self, area: Area) -> dict[str, Any]:
        manifest = self.root / "microsoft" / "dataset-links.csv"
        if manifest.is_file() and time.time() - manifest.stat().st_mtime > MANIFEST_AGE:
            manifest.unlink()
        url = (settings.value("DRONE_MICROSOFT_BUILDINGS_URL") or DEFAULT_MICROSOFT).strip()
        await download(url, manifest, self.transport, "The Microsoft building index is missing.")
        keys = {
            quadkey(lon, lat)
            for lon in (area.box[0], area.box[2])
            for lat in (area.box[1], area.box[3])
        }
        rows = [
            row
            for row in csv.DictReader(io.StringIO(manifest.read_text(encoding="utf-8")))
            if row.get("QuadKey") in keys and (row.get("Url") or "").startswith("https://")
        ]
        if not rows:
            raise Unavailable("Microsoft has no building footprints here.")
        buildings = []
        for row in rows:
            digest = hashlib.sha256(row["Url"].encode()).hexdigest()[:12]
            name = f"{row['QuadKey']}-{digest}.csv.gz"
            path = await download(row["Url"], self.root / "microsoft" / name, self.transport, "")
            buildings += await anyio.to_thread.run_sync(read_microsoft, path, area)
        return {"buildings": buildings}

    async def _osm(self, area: Area) -> dict[str, Any]:
        elements = await self.outlines.area_elements(area.box)
        buildings = []
        for element in elements:
            if "building" not in (element.get("tags") or {}):
                continue
            for ring, holes in footprints.polygons(element):
                if len(ring) < 3 or not area.holds(ring):
                    continue
                tags = element.get("tags") or {}
                building = {
                    "id": f"{element.get('type')}/{element.get('id')}",
                    "name": tags.get("name"),
                    "outline": [[lon, lat] for lon, lat in ring],
                    "holes": [[[lon, lat] for lon, lat in hole] for hole in holes],
                    **footprints.heights(tags),
                }
                parts = footprints.parts_of(building, elements)
                buildings.append(
                    {"id": building["id"], "name": building["name"], "parts": parts or [building]}
                )
        return {"buildings": buildings}
