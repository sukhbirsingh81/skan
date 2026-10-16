# Planner fixture: St. Peter, Munich

St. Peter, its spire and the 85 buildings within 150 m, rebuilt from OpenStreetMap. This is the test input for the planner that works on reconstructed buildings. The format, how to rebuild the files and the chosen algorithm are described in [docs/PLANNER.md](../../docs/PLANNER.md).

| File | Contents |
| --- | --- |
| `input.json` | Planner input: the surfaces to scan (every wall and roof), takeoff and landing, airspace, test drone and settings |
| `building.json`, `building.glb` | The church as one shell |
| `surroundings.json`, `surroundings.glb` | The buildings around it, and the ground plane |
| `source.json` | The OpenStreetMap data the other files were built from |

The `.glb` files open in any glTF viewer. They are y-up, so north is −z.

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL 1.0). The derived files carry the same attribution.
