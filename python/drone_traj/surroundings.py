"""The buildings around an inspected one, from OpenStreetMap, for planner fixtures.

The planner needs the target building and what stands around it, so routes can
avoid it and sight lines can be checked against it. This module asks an
Overpass server for every `building` and `building:part` within a radius of a
point and answers in the same shape as `/api/building-outline`: one record per
building, with its outline, heights, roof tags and parts. The browser's
reconstruction (`frontend/src/building.ts`) turns each record into a model.

Run it to write the source file of a fixture:

    uv run python -m drone_traj.surroundings --latitude 48.1365 --longitude 11.5758 \
        --radius 150 --out fixtures/st-peter/source.json

The target is the building at the point, chosen as the browser's lookup chooses it,
from the same answer.

Map data © OpenStreetMap contributors, available under the Open Database
License (ODbL).
"""

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import anyio
import httpx2 as httpx

from drone_traj import footprints

DEFAULT_RADIUS = 150.0
MAX_RADIUS = 500.0
SOURCE_FORMAT = "drone-traj.osm-buildings"


def overpass_around_query(latitude: float, longitude: float, radius: float) -> str:
    """Buildings and building parts within `radius` metres, with geometry and tags."""
    around = f"(around:{radius:.0f},{latitude:.7f},{longitude:.7f})"
    selectors = [
        f'{kind}["{key}"]{around};'
        for key in ("building", "building:part")
        for kind in ("way", "relation")
    ]
    return f"[out:json][timeout:60];({''.join(selectors)});out geom tags;"


def buildings(
    elements: list[dict[str, Any]], latitude: float, longitude: float
) -> list[dict[str, Any]]:
    """Every building in the answer as an outline record with its parts, nearest first.

    A multipolygon with several outer rings gives one record per ring. Parts are
    matched to buildings as the outline lookup matches them.
    """
    found = []
    for element in elements:
        tags = element.get("tags") or {}
        if "building" not in tags or tags.get("building") == "no":
            continue
        rings = footprints.polygons(element)
        for n, (ring, holes) in enumerate(rings):
            if not footprints._usable(ring, latitude, longitude):
                continue
            identifier = f"{element.get('type')}/{element.get('id')}"
            record = {
                "id": identifier if len(rings) == 1 else f"{identifier}#{n + 1}",
                "name": tags.get("name"),
                "outline": footprints._outline(ring),
                "holes": [footprints._outline(hole) for hole in holes],
                **footprints.heights(tags),
                "parts_complete": True,
                "attribution": footprints.ATTRIBUTION,
            }
            record["parts"] = footprints.parts_of(record, elements)
            local = footprints._local(ring, latitude, longitude)
            distance = 0.0 if footprints._contains(local) else footprints._distance(local)
            found.append((distance, record))
    found.sort(key=lambda item: item[0])
    return [record for _, record in found]


async def fetch_elements(latitude: float, longitude: float, radius: float, overpass: str) -> list:
    """The Overpass answer for the buildings around the point."""
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(90.0, connect=10.0),
        headers={"user-agent": footprints.USER_AGENT, "accept": "application/json"},
    ) as client:
        response = await client.post(
            overpass, data={"data": overpass_around_query(latitude, longitude, radius)}
        )
    response.raise_for_status()
    return response.json().get("elements") or []


def source(
    elements: list[dict[str, Any]], latitude: float, longitude: float, radius: float
) -> dict[str, Any]:
    """The fixture source: the building at the point, as the outline lookup would
    choose it, and every other building around it."""
    target = footprints.choose(elements, latitude, longitude)
    if target is None:
        raise LookupError("no building at that point")
    target["parts"] = footprints.parts_of(target, elements)
    around = [
        record
        for record in buildings(elements, latitude, longitude)
        if record["id"] != target["id"]
    ]
    return {
        "format": SOURCE_FORMAT,
        "version": 1,
        "point": {"latitude": latitude, "longitude": longitude},
        "radius": radius,
        "attribution": footprints.ATTRIBUTION,
        "license": "ODbL-1.0",
        "target": target,
        "surroundings": around,
    }


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--latitude", type=float, required=True)
    parser.add_argument("--longitude", type=float, required=True)
    parser.add_argument("--radius", type=float, default=DEFAULT_RADIUS)
    parser.add_argument("--overpass", default=footprints.DEFAULT_OVERPASS)
    parser.add_argument(
        "--elements", type=Path, help="a saved Overpass JSON answer to use instead of asking"
    )
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    if not 0 < args.radius <= MAX_RADIUS:
        parser.error(f"--radius must be within 0–{MAX_RADIUS:.0f} m")
    if args.elements:
        elements = json.loads(args.elements.read_text()).get("elements") or []
    else:
        elements = anyio.run(
            fetch_elements, args.latitude, args.longitude, args.radius, args.overpass
        )
    found = source(elements, args.latitude, args.longitude, args.radius)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(found, indent=1, ensure_ascii=False) + "\n")
    print(
        f"{found['target']['id']} ({found['target'].get('name')}), "
        f"{len(found['target']['parts'])} parts, {len(found['surroundings'])} buildings around",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
