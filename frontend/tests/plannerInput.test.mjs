import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents: `export * from './src/building.ts';
      export * from './src/modelExport.ts';
      export * from './src/plannerInput.ts';
      export { fromLocal } from './src/geo.ts';`,
    resolveDir: '.',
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

const ORIGIN = { latitude: 48, longitude: 11, height: 500 };
const ring = (points) =>
  points.map(([e, n]) => {
    const { longitude, latitude } = m.fromLocal(ORIGIN, e, n);
    return [longitude, latitude];
  });
const rect = (e0, n0, e1, n1) =>
  ring([
    [e0, n0],
    [e1, n0],
    [e1, n1],
    [e0, n1],
  ]);
const record = (id, outline, tags = {}) => ({ id, outline, parts: [], ...tags });

test('neighbours without a mapped height are assumed conservatively tall', () => {
  const around = m.neighbours(
    [
      record('way/2', rect(20, 0, 30, 10), { height: 12 }),
      record('way/3', rect(-30, 0, -20, 10)),
      record('way/4', rect(0, 40, 0.1, 40.1)),
    ],
    ORIGIN,
  );
  assert.equal(around.length, 2, 'too small to rebuild is left out');
  assert.equal(m.modelTop(around[0].model), 12);
  assert.equal(around[0].assumed, false);
  assert.equal(m.modelTop(around[1].model), m.CONSERVATIVE_HEIGHT);
  assert.equal(around[1].assumed, true);
  // A closed shell: four walls and a roof.
  assert.equal(around[1].surfaces.length, 5);
});

test('takeoff is the open spot nearest the target', () => {
  const target = m.buildModel(record('way/1', rect(-5, -5, 5, 5), { height: 10 }), ORIGIN);
  const around = m.neighbours([record('way/2', rect(-5, -20, 5, -8), { height: 8 })], ORIGIN);
  const spot = m.openSpot(
    target,
    around.map((n) => n.model),
    6,
    30,
  );
  assert.ok(spot);
  const [x, y, z] = spot;
  assert.equal(z, 0);
  // Not south, where the neighbour is: the nearest spot six metres off the target.
  assert.ok(y > -11);
  assert.ok(Math.abs(Math.max(Math.abs(x), Math.abs(y)) - 11) < 1.01);
});

test('the planner input names the files, the surfaces to scan and a drone', () => {
  const target = m.buildModel(record('way/1', rect(-5, -5, 5, 5), { height: 10 }), ORIGIN);
  const surfaces = m.modelSurfaces(target);
  const around = m.neighbours([record('way/2', rect(20, 0, 30, 10), { height: 30 })], ORIGIN);
  const input = m.inspectionInput({
    name: 'Test',
    target,
    scan: surfaces.filter((s) => s.kind === 'roof'),
    around,
    takeoff: [0, -15, 0],
    landing: [0, -15, 0],
    radius: 100,
    files: { target: 'building.json', surroundings: 'surroundings.json' },
  });
  assert.equal(input.format, m.INPUT_FORMAT);
  assert.deepEqual(input.target.scan, [surfaces.find((s) => s.kind === 'roof').id]);
  assert.deepEqual(input.airspace.max, [100, 100, 50], 'tallest building plus 20 m');
  assert.equal(input.frame.origin.height, 500);
  assert.equal(input.drone.camera, m.MATRICE_4E_WIDE);
  assert.equal(input.settings.stations, 'where-constrained');

  const doc = m.surroundingsJson(target, around, 100);
  assert.equal(doc.buildings[0].top, 30);
  assert.equal(doc.buildings[0].surfaces.length, 5);
  assert.equal(doc.ground.z, 0);

  const glb = m.glb({
    copyright: 'test',
    scene: { name: 'surroundings', extras: {} },
    meshes: around.map((n) => ({ name: n.model.id, surfaces: n.surfaces, extras: { a: 1 } })),
  });
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const gltf = JSON.parse(
    new TextDecoder().decode(glb.subarray(20, 20 + view.getUint32(12, true))),
  );
  assert.equal(gltf.nodes.length, 1);
  assert.deepEqual(gltf.nodes[0].extras, { a: 1 });
  assert.deepEqual(gltf.scenes[0].nodes, [0]);
});

test('the Matrice 4E camera follows from its datasheet', () => {
  const cam = m.MATRICE_4E_WIDE;
  // DJI's 84° is the diagonal; across the image it is 71.6° by 56.9°.
  assert.ok(Math.abs(cam.diagonal_fov - 84) < 0.2, String(cam.diagonal_fov));
  assert.equal(cam.horizontal_fov, 71.57);
  assert.equal(cam.vertical_fov, 56.89);
  assert.equal(cam.aspect, 1.3347);
  assert.equal(cam.pan, false);
  // 3.3 µm pixels behind a 12 mm lens: 2.73 mm per pixel at 10 m.
  assert.ok(Math.abs(m.gsd(cam, 10) - 2.73) < 0.01);
  // An oblique view stretches the pixel by 1 / cos(incidence).
  assert.ok(Math.abs(m.gsd(cam, 10, 60) - 2 * m.gsd(cam, 10)) < 1e-9);
  assert.ok(Math.abs(m.standoffFor(cam, 2.73) - 10) < 0.01);
  assert.equal(m.TEST_DRONE.camera, cam);
});

test('the saved St. Peter fixture agrees with itself', async () => {
  const dir = new URL('../../fixtures/st-peter/', import.meta.url);
  const read = async (name) => JSON.parse(await readFile(new URL(name, dir), 'utf8'));
  const input = await read('input.json');
  const target = await read(input.target.file);
  const surroundings = await read(input.surroundings.file);
  assert.deepEqual(target.frame, input.frame);
  assert.deepEqual(surroundings.frame, input.frame);
  const ids = new Set(target.surfaces.map((s) => s.id));
  assert.ok(input.target.scan.length > 0);
  for (const id of input.target.scan) assert.ok(ids.has(id), id);
  // Rebuilding from the source gives the saved shell.
  const source = await read('source.json');
  const model = m.buildModel(source.target, input.frame.origin);
  assert.deepEqual(
    m.modelSurfaces(model).map((s) => s.id),
    target.surfaces.map((s) => s.id),
  );
  assert.ok(surroundings.buildings.length > 50);
  // The saved input carries the current drone and settings.
  assert.deepEqual(input.drone, m.TEST_DRONE);
  assert.deepEqual(input.settings, m.DEFAULT_SETTINGS);
});
