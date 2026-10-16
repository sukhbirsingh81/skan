// Builds a planner fixture from a source file written by `drone_traj.surroundings`:
//
//   node fixture.mjs <dir> --ground <ellipsoid height> [--name <name>]
//
// It reads <dir>/source.json and writes, in the target's local frame:
// building.json and building.glb (the target's shell, as the model panel exports
// it), surroundings.json and surroundings.glb (the buildings around it) and
// input.json (the planner input: surfaces to scan, takeoff, landing, airspace,
// drone and settings). Every wall and roof of the target is scanned.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { ground: { type: 'string' }, name: { type: 'string' } },
});
const [dir] = positionals;
const ground = Number(values.ground);
if (!dir || !Number.isFinite(ground))
  throw new Error('usage: node fixture.mjs <dir> --ground <ellipsoid height> [--name <name>]');

const { outputFiles } = await build({
  stdin: {
    contents: `export * from './src/building.ts';
      export * from './src/modelExport.ts';
      export * from './src/plannerInput.ts';`,
    resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const m = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const source = JSON.parse(await readFile(join(dir, 'source.json'), 'utf8'));
const origin = { ...source.point, height: ground };
const target = m.buildModel(source.target, origin);
if (!target) throw new Error('the target is too small to rebuild');
const surfaces = m.modelSurfaces(target);
const scan = surfaces.filter((surface) => surface.kind !== 'floor');
const around = m.neighbours(source.surroundings, origin);
const takeoff = m.openSpot(
  target,
  around.map((n) => n.model),
);
if (!takeoff) throw new Error('no open spot for takeoff');

const json = (value) => `${JSON.stringify(value, null, 1)}\n`;
const glbOf = (name, list) =>
  m.glb({
    copyright: target.attribution,
    scene: {
      name,
      extras: { format: m.SURROUNDINGS_FORMAT, frame: { ...m.frame(target), axes: m.GLTF_AXES } },
    },
    meshes: list.map((n) => ({
      name: n.model.name ?? n.model.id,
      surfaces: n.surfaces,
      extras: { building: n.model.id, height_assumed: n.assumed },
    })),
  });

const files = { target: 'building.json', surroundings: 'surroundings.json' };
await writeFile(
  join(dir, files.target),
  json(
    m.surfacesJson(
      target,
      surfaces,
      scan.map((s) => s.id),
    ),
  ),
);
await writeFile(join(dir, 'building.glb'), m.surfacesGlb(target, surfaces));
await writeFile(
  join(dir, files.surroundings),
  json(m.surroundingsJson(target, around, source.radius)),
);
await writeFile(join(dir, 'surroundings.glb'), glbOf('surroundings', around));
await writeFile(
  join(dir, 'input.json'),
  json(
    m.inspectionInput({
      name: values.name ?? target.name ?? target.id,
      target,
      scan,
      around,
      takeoff,
      landing: takeoff,
      radius: source.radius,
      files,
    }),
  ),
);
console.error(
  `${target.name ?? target.id}: ${surfaces.length} surfaces (${scan.length} to scan), ` +
    `${around.length} buildings around (${around.filter((n) => n.assumed).length} with assumed heights), ` +
    `top ${m.modelTop(target).toFixed(1)} m, takeoff [${takeoff.map((v) => v.toFixed(0))}]`,
);
