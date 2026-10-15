# Operator inspection workflow

## Signing in

The app opens on a sign-in screen. In this prototype sign-in is a mock with one account: username **demo**, password **demo**. Other details are rejected with "Incorrect username or password." The check runs in the browser, nothing is sent to a server and the password is not stored. The session lasts for the browser tab. The initials button at the top right shows who is signed in and has **Sign out**.

## Planning an inspection

The 3D map fills the screen. Everything else floats over it: the logo at the top left, an instruction at the top centre while the map is waiting for a tap, the account button at the top right and the **control centre** at the bottom right. The chevron minimises the control centre to a small pill; tap the pill to bring it back.

The control centre walks through six steps, one at a time. Only one map selection is active at a time, and the instruction at the top says what the next tap does. The bar under the title shows progress; tap a segment to go back to an earlier step.

1. **Find the structure.** Search for an address or place, or move the map by hand. Then tap the ground right next to the structure. This sets the base height.
2. **Shape the structure.** The **Shape** module builds the structure from blocks: boxes that share one orientation and may touch, overlap or stand on each other. The parts of a block inside another block are never photographed. Its tools:
   - **Building:** seen from above, tap the corners of an area around the buildings to inspect, then the first corner again or **Finish area**. Every building whose footprint lies mostly inside the area is looked up, rebuilt as one [building model](#the-building-model) and made into blocks: up to three per part, from the part's underside to its top, roof included. When there are more parts than room for blocks, the area is covered instead, each block as high as the model above it. The data comes from the first [building source](#building-sources) that has buildings there; the panel switches between sources for the same area. Shown when a source is available.
   - **Box:** tap two corners at the ends of one wall, then any point on the opposite wall. Tap them on the roof edge and the box takes that height; otherwise it is 10 m tall. A box traced at an angle to the structure is lined up with it.
   - **Outline:** tap the corners of the roof edge in order, then the first corner again or **Finish outline**. Right-angled outlines become blocks exactly.
   - **Cut:** trace a rectangle like a box. It is removed from every block from top to bottom, for courtyards and notches.

   Select a block in the list or on the map. Set its width, depth, height and how far it is **raised** with the − and + steppers or by typing; move it with the arrows or by dragging it on the map. **Stack on top** adds a smaller block on it, **Duplicate** copies it beside itself and **Delete** removes it. **Turn the whole structure** rotates every block about the structure's origin. A structure can have up to 32 blocks, each below 120 m. The blocks are both the inspection target and collision obstacles.
3. **Choose the surfaces.** Click walls and roofs on the map to include or skip them; the chosen ones are blue and outlined. **All**, **Walls only**, **Roofs only** and **None** set every block at once, and the unfolded box sets the faces of the block chosen above it. Faces entirely inside the structure are marked **Inside**. **Lowest photo height** keeps the drone that far above the ground.
4. **Camera and detail.** Choose the lens (wide, standard or tele), the distance from the surface and the image overlap (light, standard or dense). A live estimate shows the detail in millimetres per pixel, the area each photo covers and about how many photos the inspection needs, and warns above the 400 photos one flight can take. **More camera settings** has the exact field of view and overlap, the image width used for the detail estimate, the pause at each photo and the photo shape (4:3, 3:2 or 16:9).
5. **Takeoff and landing.** Tap where the drone takes off. By default it lands there too; turn off **Land where it took off** to tap a separate landing point. Both must be within 300 m of the structure.
6. **Review and plan.** Check the summary. **Edit** returns to that step. Then press **Plan inspection**.

The result shows the number of photos, the flight time, the distance and the coverage, overall and for each surface. The map shows:

- the route
- the photo positions, as purple points
- the coverage on each surface: green where two or more photos see a part, orange where one does and red where none does
- the drone with its camera frustum

The **Drone camera** window at the top left shows the simulated view from the drone; its corner button makes it larger, and closing it stops its second map viewer until **Drone camera** brings it back. The playback bar at the bottom left plays the flight, and the speed button cycles through 1×, 2×, 5× and 10×. An orange border marks each photo.

**Adjust** returns to the surfaces step and **New inspection** clears everything. Every edit clears the plan, and replies to superseded requests are ignored. Marking the ground again keeps the tops of the blocks where they were. Traced corners closer than 1 m or more than 150 m apart, cuts that miss the structure or would remove all of it, and shapes that need more than 32 blocks are rejected with an explanation. The coverage results name each surface by its block number when there are several blocks.

The simulated drone follows the planned pose exactly, with no tracking error. The camera view renders the same map tiles from the drone pose. It is not a sensor model.

The planner's decisions, frames, limits and API are described in [Inspection planning](INSPECTION.md).

### The building model

Buildings from the Bavarian LoD2 data keep the walls and roof faces the surveying administration modelled. Buildings from OpenStreetMap and Microsoft are rebuilt the way OpenStreetMap's [Simple 3D Buildings](https://wiki.openstreetmap.org/wiki/Simple_3D_Buildings) scheme describes it. Each `building:part` is its footprint polygon, with any courtyards, extruded from `min_height` to `height` above the marked ground point and topped with its roof. When a building has parts, only the parts are drawn, never the outline around them; a part that lies wholly inside another one is not drawn either, so no surface is doubled. A building without parts is its outline. Microsoft footprints are extruded to their estimated height, or 10 m (marked as a default) where Microsoft has none.

Heights are measured from the ground of the building nearest the marked ground point, since that point is tapped right next to the structure; buildings further up or down a slope keep their difference. **Ground level correction** moves the whole model if the tap was not quite at that ground.

- **Heights.** `height` and `min_height` are used as mapped. Without them, `building:levels` and `building:min_level` count 3 m per storey, with the roof on top. A part with neither is 10 m tall and marked as a default.
- **Roofs.** Flat, gabled, hipped, skillion, pyramidal and dome roofs are drawn, from `roof:shape`, `roof:height` (or `roof:levels` or `roof:angle`), `roof:direction` and `roof:orientation`. A gabled or hipped ridge runs along the long side of the smallest rectangle around the footprint unless the tags say otherwise. Half-hipped and mansard roofs are drawn hipped, gambrel, saltbox and round roofs gabled, cone roofs pyramidal and onion roofs as a dome; other shapes are drawn flat, and the panel says so. A sloped roof without a mapped height gets a 30° pitch.
- **Frame.** Everything is in one local east-north-up frame in metres, whose origin is the marked ground point at its ellipsoid height. So the underside of every part is the ground plus `min_height` and its top the ground plus `height`.
- **One model.** The parts are joined into one outer shell. Whatever lies inside another part is cut away: shared walls, roofs under a tower, undersides resting on another part and the overlap of two parts. Where two parts' surfaces coincide and face the same way, one is kept. Surfaces of different parts that lie in one plane and meet, such as the continuous side wall of a nave and its tower, become one surface.
- **Surfaces.** Every wall, roof face and underside of the shell is a surface with its vertices, triangles, outline, outward normal, centre, area and the parts it is made from. This is the form the planner will take the building in.

The **Building model** panel in the Shape step lists every part with its OSM id, heights and roof, and says where each value came from (OSM, levels, an estimate, a default or an edit). Choose a part in the list, or click the model on the map, to see its footprint, underside, eaves, top and roof and the clicked surface's id, area, normal and centre. **Raise the part** and **Taller by** correct a part; the roof shape, roof height and the direction its slope faces can be changed too, and **Ground level correction** moves the whole model. Edits change the model only; **Update blocks** rebuilds the blocks made from it, leaving blocks made by hand alone. For now the planner still flies around blocks: a building model makes them for it, and they are hidden while shaping unless **Show the blocks** is on, with their list and editor. The surfaces step still chooses block faces.

To check the model against the 3D map, leave **Show the blocks** off. With **See through the 3D map** off, the map hides the parts of the model that lie inside the real building, so whatever still shows is where the model is too big or too tall. With it on, the whole model is drawn translucent over the map. Only the photorealistic tiles are drawn for this comparison; none of their geometry is read or used to build the model.

**Download GLB** saves the model as a binary glTF file: one node and one mesh named after the building, with one primitive per surface whose `extras` hold the surface id, its parts, kind, area and normal. glTF is y-up, so x is east, y up and z south. **Download surfaces JSON** saves the frame, every part with its heights, sources and offsets, and every surface of the shell with its parts, vertices, triangles, outline, normal, centre and area. Both carry the frame origin (WGS84 latitude, longitude and ellipsoid height) and the OpenStreetMap attribution, which must stay with the data. A model whose heights were measured on the 3D map says so in its sources (`map`); treat such files as derived from the map provider's content.

## Administrator: map access

Configure credentials on the service processes before launching them. They are runtime settings, not frontend build variables. They are deliberately absent from Git, the source bundle and operator forms. A browser renderer necessarily receives its scoped token/key; restrict it to the intended local web origin and the needed provider resources. Do not paste credentials into commits or issue descriptions.

The preferred integration uses a Cesium ion token with Google Photorealistic 3D Tiles enabled. Check that the account is eligible for that content. A direct Google key with Map Tiles API enabled is also supported. [Cesium setup](https://cesium.com/learn/cesiumjs-learn/cesiumjs-photorealistic-3d-tiles/) · [Google setup](https://developers.google.com/maps/documentation/tile/get-api-key)

For local development, copy `.env.example` to `.env` in the repository root and set `DRONE_CESIUM_ION_TOKEN` there. The services load it automatically from their working directory, or from the path in `DRONE_ENV_FILE`; `.env` is ignored by Git. Use file permissions such as `chmod 600 .env`. Existing process environment variables take precedence, including explicitly empty values. Restart the services after editing the file. Values are literal, with optional matching quotes; shell commands and variable interpolation are never evaluated. Invalid assignments are reported by line number without printing their contents.

The example enables the explicitly labeled free-space demonstration. Configure `DRONE_SITE_MODEL` for independent building-aware planning.

Alternatively, for a development session in Bash, read the token without echoing it:

```sh
read -r -s -p 'Cesium ion token: ' DRONE_CESIUM_ION_TOKEN
printf '\n'
export DRONE_CESIUM_ION_TOKEN
```

For direct Google access, configure `DRONE_GOOGLE_MAPS_API_KEY` instead. If both variables are present, the ion token takes precedence and only the selected credential is delivered to the browser. No changes to the frontend build are needed when switching runtime credentials; restart the service and reload the page.

Google restricts direct Photorealistic 3D Tiles access for covered new or materially modified projects with EEA billing addresses. Changing the city displayed does not change project eligibility. Confirm Google or Cesium account eligibility before relying on either service. [Google EEA availability](https://developers.google.com/maps/comms/eea/map-tiles)

The initial camera opens on St. Peter in central Munich, aimed at the middle of the church from 260 m away, looking north-north-east and down at 30°. The administrator can set `DRONE_MAP_LONGITUDE`, `DRONE_MAP_LATITUDE` and `DRONE_MAP_HEIGHT` (WGS84 degrees and ellipsoid metres) for another initial site. Operators search for places with Google's geocoder, as the photorealistic tiles require, or navigate directly in the 3D map; no API configuration is exposed to them.

## Administrator: planning geometry

Google tiles provide the visual map. The app does not extract their meshes into a collision map. The planner checks an independent site model or an explicitly enabled free-space demonstration. This distinction is shown after planning. Google also requires its logo and tile attribution to remain visible; the viewer retains Cesium's credit display and reserves bottom-edge space for it. [Map Tiles policies](https://developers.google.com/maps/documentation/tile/policies)

### Building sources

The BFF finds the buildings of a drawn area in one of three sources, tried in this order for a new area:

| Source | What it gives | Coverage | Measured on St. Peter, Munich |
| --- | --- | --- | --- |
| **Bavarian LoD2** (`lod2`), Bayerische Vermessungsverwaltung, CC BY 4.0 | Official 3D building models: every wall and roof face, footprints from the cadastre (ALKIS) | Bavaria only | Roof within 3 m of the photorealistic mesh on 83% of the church, median 1.35 m; the spire is generalised and tops out at 82 m |
| **OpenStreetMap** (`osm`), ODbL | Footprints and `building:part`s with mapped heights and roof tags | Worldwide, quality varies | 56% within 3 m, median 2.55 m; the nave, mapped without a roof shape, is flat |
| **Microsoft Global ML Building Footprints** (`microsoft`), ODbL | Footprints traced by machine learning, one estimated height each where known | Most countries | 26% within 3 m; the church is one 14.6 m box |

What the BFF needs: outbound HTTPS to `download1.bayernwolke.de` (LoD2) and `minedbuildings.z5.web.core.windows.net` (Microsoft), as well as the OpenStreetMap server below, and disk space in `DRONE_DATA_DIR` (default `~/.cache/drone-traj`). Each 2 km LoD2 tile (about 160 MB) and each Microsoft tile (about 40 MB) is downloaded the first time an area needs it, which can take a minute, and is read from disk afterwards; reading a LoD2 tile takes about five seconds. Delete the directory to fetch fresh data. Only tile names and the area's coordinates leave the machine.

The Bavarian ALKIS building outlines (*Hausumringe*) were also checked. They are offered only as one archive per administrative district (174 MB for Upper Bavaria) and carry no heights, and the LoD2 models already use the ALKIS footprints, so they are not a separate source.

A drawn area may be up to 600 m across with up to 64 corners and 80 buildings.

### Building outlines from OpenStreetMap

When an operator taps a building in the Shape step, the BFF looks up OpenStreetMap buildings within 25 m of the tapped point and takes the outline that contains it, or the nearest one. It then fetches the `building:part` outlines in the building's bounding box (a second request, unless the OSM API's first answer already covers the building) and keeps the parts that lie within the outline, with their height and roof tags. If that second request fails, the building comes back with its outline only and the answer is not cached, so tapping again retries. The browser rebuilds the building from the answer. Only the tapped coordinates are sent, with a generic `drone-traj building outline lookup` user agent; no credentials, names or other data leave the machine. The BFF sends one request at a time, caches up to 256 answers in memory and needs outbound HTTPS to the source.

Choose the source with `DRONE_BUILDING_LOOKUP`:

| Value | Source | Use |
| --- | --- | --- |
| `overpass` (default) | An [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) server at `DRONE_OVERPASS_URL`, by default the public `https://overpass-api.de/api/interpreter` | The service meant for reading OpenStreetMap data. The public servers need no key but are often at capacity and can take tens of seconds or refuse requests. For dependable answers run your own Overpass server (for example the `wiktorn/overpass-api` container loaded with a regional extract) or use a commercial provider, and point `DRONE_OVERPASS_URL` at it. |
| `osm-api` | The `map` call of the main OpenStreetMap API at `DRONE_OSM_API_URL`, by default `https://api.openstreetmap.org/api/0.6`, for a 50 m box | Answers in well under a second, but the API is meant mainly for editing. Use it only for occasional, light use such as demonstrations, within the [API usage policy](https://operations.osmfoundation.org/policies/api/). |
| `off` | None | Operators draw shapes by hand. |

OpenStreetMap data is © OpenStreetMap contributors under the Open Database License. The interface shows that attribution whenever a looked-up outline is on the map.

For building-aware planning, set `DRONE_SITE_MODEL` to an independent JSON file. Its schema is:

```json
{
  "label": "Independent test site",
  "origin": { "longitude": 0.0, "latitude": 0.0, "height": 0.0 },
  "bounds": [[-100, -100, -5], [100, 100, 100]],
  "buildings": [[10, 10, 0, 20, 20, 12]],
  "cruise_height_m": 30
}
```

This is a schema illustration, not a surveyed real-world map. Replace it with permitted, independently sourced data for the actual site. The origin is WGS84 longitude/latitude and ellipsoid height; bounds and building boxes are local east/north/up metres. The model must be correctly georeferenced, including its vertical datum. Each building is a closed box. Bounds may span at most 500 m on each axis and the file may contain at most 64 buildings.

```sh
export DRONE_SITE_MODEL=/absolute/path/to/site.json
```

For a free-space interface demonstration without independent building data, an administrator must explicitly enable:

```sh
export DRONE_ALLOW_FREE_SPACE=1
```

The operator sees **Free-space demonstration. Buildings are not checked.** A site model takes precedence over this flag, and an invalid site file does not silently fall back. With neither setting the planner stays unavailable. Visible photorealistic buildings alone do not enable collision avoidance.

Map selections supply geodetic surface annotations, including the picked height. The mission uses a 0.5 m local-up offset for the modeled center. The independent airspace and building data must cover the chosen points and ascent/descent. Incompatible or blocked selections fail explicitly; the service does not infer terrain from the Google mesh. This prototype is a planning tool, not a terrain-clearance-certified flight system.

## Start the local application

From the repository root, install dependencies once, then start:

```sh
./just.sh setup
./just.sh run --port 8080
```

`./just.sh run` rebuilds the UI when its sources have changed and then runs `uv run drone-traj serve` with the given options.

This runs the planner service on `127.0.0.1:8081` and the BFF on `127.0.0.1:8080` in one process; Ctrl+C stops both. To run them separately, for example under a process manager, start one service per process:

```sh
uv run drone-traj serve --only planner --planner-port 8081
uv run drone-traj serve --only bff --port 8080 --planner-url http://127.0.0.1:8081
```

The Cesium renderer (1.147.0) ships inside the package and the BFF serves it from `/cesium/1.147.0/`, so no CDN is contacted and browser blockers or proxies that stop CDNs do not stop the map. The browser still needs to reach Cesium ion and Google's map tiles.

The planner reads `DRONE_SITE_MODEL` and `DRONE_ALLOW_FREE_SPACE`. The BFF reads the map settings, `DRONE_BUILDING_LOOKUP`, `DRONE_OVERPASS_URL`, `DRONE_OSM_API_URL`, `DRONE_PLANNER_URL` when it is not given `--planner-url` (default `http://127.0.0.1:8081`) and `DRONE_STATIC_DIR` (default: the UI bundled in the `drone_traj` package). If the planner cannot be reached, the BFF answers 502, or 504 after a 30-second timeout.

Open **http://127.0.0.1:8080** in a WebGL-capable browser. Google imagery needs internet access and eligible credentials. A failed provider load is shown as a map error; there is no substitute fake city or ellipsoid workflow. The loading deadline is 30 seconds, and unsupported depth picking produces a browser error rather than silently accepting sky clicks. Reload after correcting access settings.

## Developer contract

- `GET /api/map-config` (BFF only) returns the selected browser credential, initial camera settings and whether the building lookup is on (`building_lookup`). Do not log this response.
- `POST /api/buildings` (BFF only) with `{"source": "lod2" | "osm" | "microsoft", "area": [[longitude, latitude], …]}` returns the buildings of the area: `source`, `label`, `attribution`, `reference` (for LoD2, the DHHN2016 normal height that heights are measured from) and `buildings`, each with `id`, `name`, for LoD2 `ground` (its lowest ground above the reference) and `parts`. LoD2 parts carry `faces` (`kind` wall, roof or ground, and `rings` of longitude, latitude and metres); the others carry the outline fields below. It answers 404 when the source has no data there (LoD2 outside Bavaria) or no building in the area, 422 for an invalid area and 502 or 504 when a download fails. `GET /api/map-config` lists the available sources in `building_sources`.
- `GET /api/building-outline?latitude=…&longitude=…` (BFF only) returns the OpenStreetMap building at or nearest to a point: `id`, `name`, `outline` (longitude–latitude pairs, not closed), `holes`, `height`, `min_height`, `levels` and `min_level` when tagged, `roof` (`shape`, `height`, `levels`, `angle`, `direction` in compass degrees, `orientation`), `parts` (the same fields for each `building:part` within the outline, plus `part`, largest first, at most 150), `parts_complete` and `attribution`. It answers 404 when no building is mapped within 25 m, 503 when the lookup is off or the source is busy, and 502 or 504 when the server cannot be reached.
- `POST /api/inspection/plan` plans an inspection; see [Inspection planning](INSPECTION.md) for the request and response.
- `POST /api/mission/plan` (point-to-point, kept for research use) accepts `{ "takeoff": { "longitude": ..., "latitude": ..., "height": ... }, "landing": { ... } }`. It returns the exact ENU `origin`, time-stamped reference samples, waypoints, distance, duration, geometry coverage and site label. Planning is stateless; the same request yields the same route.

Selections must be at least 1 m apart, within 300 m horizontally and 100 m vertically. The fixed planning profile uses a 30 m cruise rise above the higher endpoint, with 3 m/s and 2 m/s² vehicle caps and conservative reference allocations. The service rejects routes beyond its workload limits. These are administrator/developer assumptions, not extra operator choices.

The map converts reference samples using the exact plan origin and ENU transform, with `ArcType.NONE` for the displayed polyline. Only a rendered Google tileset surface may be picked. Request versions and aborts prevent old replies from reviving cleared routes.

## Verification scope

Tests cover WGS84/ENU projection, independent geometry checks, both FastAPI services wired together in process, mission transitions and late replies, and a fake Cesium renderer including loading and cleanup failures.
