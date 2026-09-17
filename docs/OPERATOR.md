# Operator map and mission workflow

The operator screen contains only three steps:

1. Click a visible map surface to select takeoff, then landing.
2. Press **Plan route**. The Rust planner returns a route; simulation has not started.
3. Press **Simulate**. The simulator executes that stored route and the viewer plays the returned flight.

**Change** replaces one selected point and clears the previous route. **Start over** cancels pending requests and clears both points. **Stop simulation** ends playback while retaining the route. Expired plans can be planned again without reselecting points. The numerical research scenarios remain available through the CLI rather than operator settings.

## Administrator: map access

Configure credentials on the server process before launching it. They are runtime settings, not frontend build variables. They are deliberately absent from Git, the source bundle and operator forms. A browser renderer necessarily receives its scoped token/key; restrict it to the intended local web origin and the needed provider resources. Do not paste credentials into commits or issue descriptions.

The preferred integration uses a Cesium ion token with Google Photorealistic 3D Tiles enabled. Check that the account is eligible for that content. A direct Google key with Map Tiles API enabled is also supported. [Cesium setup](https://cesium.com/learn/cesiumjs-learn/cesiumjs-photorealistic-3d-tiles/) · [Google setup](https://developers.google.com/maps/documentation/tile/get-api-key)

For local development, copy `.env.example` to `.env` in the repository root and set `DRONE_CESIUM_ION_TOKEN` there. The server loads it automatically; `.env` is ignored by Git. Use file permissions such as `chmod 600 .env`. Existing process environment variables take precedence, including explicitly empty values. Restart the server after editing the file. Values are literal, with optional matching quotes; shell commands and variable interpolation are never evaluated. Invalid assignments are reported by line number without printing their contents.

The example enables the explicitly labeled free-space simulation. Configure `DRONE_SITE_MODEL` for independent building-aware planning.

Alternatively, for a development session in Bash, read the token without echoing it:

```sh
read -r -s -p 'Cesium ion token: ' DRONE_CESIUM_ION_TOKEN
printf '\n'
export DRONE_CESIUM_ION_TOKEN
```

For direct Google access, configure `DRONE_GOOGLE_MAPS_API_KEY` instead. If both variables are present, the ion token takes precedence and only the selected credential is delivered to the browser. No changes to the frontend build are needed when switching runtime credentials; restart the service and reload the page.

Google restricts direct Photorealistic 3D Tiles access for covered new or materially modified projects with EEA billing addresses. Changing the city displayed does not change project eligibility. Confirm Google or Cesium account eligibility before relying on either service. [Google EEA availability](https://developers.google.com/maps/comms/eea/map-tiles)

The initial camera opens at Munich. The administrator can set `DRONE_MAP_LONGITUDE`, `DRONE_MAP_LATITUDE` and `DRONE_MAP_HEIGHT` (WGS84 degrees and ellipsoid metres) for another initial site. Operators navigate directly in the 3D map; no location/API configuration is exposed in their panel.

## Administrator: planning geometry

Google tiles provide the visual map. The app does not extract their meshes into a collision map. The planner checks an independent site model or an explicitly enabled free-space demonstration. This distinction is shown after planning. Google also requires its logo and tile attribution to remain visible; the viewer retains Cesium's credit display and reserves bottom-edge space for it. [Map Tiles policies](https://developers.google.com/maps/documentation/tile/policies)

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

The operator sees **Free-space simulation. Buildings are not checked.** A site model takes precedence over this flag, and an invalid site file does not silently fall back. With neither setting the planner stays unavailable. Visible photorealistic buildings alone do not enable collision avoidance.

Map selections supply geodetic surface annotations, including the picked height. The mission uses a 0.5 m local-up offset for the modeled center. The independent airspace and building data must cover the chosen points and ascent/descent. Incompatible or blocked selections fail explicitly; the service does not infer terrain from the Google mesh. This prototype is a simulation, not a terrain-clearance-certified flight controller.

## Start the local application

After installing dependencies once, build and start from the repository root:

```sh
npm --prefix frontend ci
npm --prefix frontend run build
cargo run --locked -p drone-app -- --serve 8080
```

Open **http://127.0.0.1:8080** in a WebGL-capable browser. Google imagery needs internet access and eligible credentials. A failed provider load is shown as a map error; there is no substitute fake city or ellipsoid workflow. The loading deadline is 30 seconds, and unsupported depth picking produces a browser error rather than silently accepting sky clicks. Reload after correcting access settings.

## Developer contract

- `GET /api/map-config` returns the selected browser credential and initial camera settings. Do not log this response.
- `POST /api/mission/plan` accepts `{ "takeoff": { "longitude": ..., "latitude": ..., "height": ... }, "landing": { ... } }`. It returns an opaque `plan_id`, exact ENU `origin`, reference samples, waypoints, distance, duration and geometry coverage. It returns no simulated trace.
- `POST /api/mission/simulate` accepts `{ "plan_id": "..." }`. It executes the frozen route and returns its trace and summary with the same ID. Plans expire after 30 minutes or eviction by 16 newer entries; unknown IDs return 404.

Selections must be at least 1 m apart, within 300 m horizontally and 100 m vertically. The fixed simulation profile uses a 30 m cruise rise above the higher endpoint, with 3 m/s and 2 m/s² plant caps and conservative reference allocations. The service rejects routes beyond its workload limits. These are administrator/developer assumptions, not extra operator choices.

The map converts reference and plant samples using the exact plan origin and ENU transform, with `ArcType.NONE` for the displayed polyline. Only a rendered Google tileset surface may be picked. Request versions and aborts prevent old replies from reviving cleared routes or starting a different flight.

## Verification scope

Tests cover WGS84/ENU projection, plan caching and expiry, independent geometry checks, separate in-memory HTTP operations, mission transitions and late replies, and a fake Cesium renderer including loading and cleanup failures.
