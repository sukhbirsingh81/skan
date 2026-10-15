import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents: `export * from './src/building.ts';
      export * from './src/polygon.ts';
      export * from './src/modelExport.ts';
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
/** An OSM outline from metres east and north of the origin. */
const ring = (points) =>
  points.map(([e, n]) => {
    const { longitude, latitude } = m.fromLocal(ORIGIN, e, n);
    return [longitude, latitude];
  });
const rect = (e0, n0, e1, n1) => [
  [e0, n0],
  [e1, n0],
  [e1, n1],
  [e0, n1],
];
const near = (actual, expected, tolerance = 0.05, label = '') =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} expected ${expected}, got ${actual}`,
  );
const sum = (list) => list.reduce((s, x) => s + x, 0);
const model = (tags, parts) =>
  m.buildModel(
    {
      id: 'way/1',
      name: 'Test',
      outline: ring(rect(0, 0, 10, 20)),
      ...tags,
      ...(parts ? { parts } : {}),
    },
    ORIGIN,
  );
const surfaces = (built) => m.modelSurfaces(built);
const of = (list, kind) => list.filter((s) => s.kind === kind);
/** The wall whose outward normal points along a compass axis. */
const wall = (list, [x, y]) =>
  of(list, 'wall').find(
    (s) => Math.abs(s.normal[0] - x) < 1e-6 && Math.abs(s.normal[1] - y) < 1e-6,
  );
const top = (s) => Math.max(...s.vertices.map((v) => v[2]));

test('a flat building is its footprint extruded from the ground to its height', () => {
  const built = model({ height: 12 });
  assert.equal(built.fromOutline, true);
  const list = surfaces(built);
  assert.equal(of(list, 'wall').length, 4);
  assert.equal(of(list, 'floor').length, 0, 'it stands on the ground');
  const [roof] = of(list, 'roof');
  near(roof.area, 200, 0.01);
  assert.deepEqual(
    roof.normal.map((v) => Math.round(v)),
    [0, 0, 1],
  );
  near(roof.center[2], 12, 1e-6);
  near(wall(list, [1, 0]).area, 20 * 12, 0.01, 'east wall');
  near(wall(list, [0, 1]).area, 10 * 12, 0.01, 'north wall');
  near(wall(list, [1, 0]).center[0], 10, 0.01);
  assert.ok(list.every((s) => s.outline.length === 1 && s.parts.length === 1));
});

test('a gabled roof runs along the long side unless tagged across', () => {
  const list = surfaces(model({ height: 15, roof: { shape: 'gabled', height: 5 } }));
  const roofs = of(list, 'roof');
  assert.equal(roofs.length, 2);
  roofs.forEach((roof) => near(roof.area, 20 * Math.hypot(5, 5), 0.05, 'slope'));
  near(wall(list, [1, 0]).area, 20 * 10, 0.05, 'eaves wall');
  near(top(wall(list, [1, 0])), 10, 1e-6);
  near(wall(list, [0, 1]).area, 10 * 10 + 25, 0.05, 'gable wall');
  near(top(wall(list, [0, 1])), 15, 1e-6);
  // The slopes face east and west.
  assert.ok(roofs.every((roof) => Math.abs(roof.normal[1]) < 1e-6));

  const across = surfaces(
    model({ height: 15, roof: { shape: 'gabled', height: 5, orientation: 'across' } }),
  );
  of(across, 'roof').forEach((roof) => near(roof.area, 10 * Math.hypot(10, 5), 0.05));
  near(top(wall(across, [1, 0])), 15, 1e-6, 'the gable is now on the long side');
});

test('hipped, skillion and pyramidal roofs have the mapped height and slopes', () => {
  const hipped = of(surfaces(model({ height: 15, roof: { shape: 'hipped', height: 5 } })), 'roof');
  assert.equal(hipped.length, 4);
  near(sum(hipped.map((r) => r.area)), 200 * Math.SQRT2, 0.1, 'equal 45° slopes');
  near(Math.max(...hipped.map(top)), 15, 1e-6);

  // Facing east: low on the east side, high on the west.
  const skillion = surfaces(
    model({ height: 15, roof: { shape: 'skillion', height: 5, direction: 90 } }),
  );
  near(top(wall(skillion, [1, 0])), 10, 1e-6);
  near(top(wall(skillion, [-1, 0])), 15, 1e-6);
  near(of(skillion, 'roof')[0].area, 20 * Math.hypot(10, 5), 0.05);
  assert.ok(of(skillion, 'roof')[0].normal[0] > 0, 'it faces east');

  const tower = m.buildModel(
    {
      id: 'way/2',
      outline: ring(rect(0, 0, 10, 10)),
      height: 20,
      roof: { shape: 'pyramidal', height: 5 },
    },
    ORIGIN,
  );
  const pyramid = of(surfaces(tower), 'roof');
  assert.equal(pyramid.length, 4);
  pyramid.forEach((face) => near(face.area, 0.5 * 10 * Math.hypot(5, 5), 0.05));
  pyramid.forEach((face) => near(top(face), 20, 1e-6));
  near(m.roofAt(tower.parts[0], [5, 5]), 20, 1e-6, 'apex');

  const dome = m.buildModel(
    { id: 'way/3', outline: ring(rect(0, 0, 10, 10)), height: 20, roof: { shape: 'onion' } },
    ORIGIN,
  );
  assert.equal(dome.parts[0].roof, 'dome');
  assert.match(dome.parts[0].note, /onion/);
  near(dome.parts[0].roofHeight, 5, 1e-6, 'a half-sphere by default');
  assert.ok(of(surfaces(dome), 'roof').every((face) => !face.planar));
});

test('heights come from tags, levels, roof levels and pitch, or a default', () => {
  const part = (tags) =>
    m.resolvePart({ id: 'way/9', outline: ring(rect(0, 0, 10, 20)), ...tags }, ORIGIN);
  const tagged = part({ height: 30, min_height: 6 });
  assert.deepEqual([tagged.base, tagged.height], [6, 30]);
  assert.deepEqual(tagged.sources, { base: 'osm', height: 'osm', roof: 'osm' });
  const leveled = part({ levels: 4, min_level: 1, roof: { shape: 'gabled', levels: 1 } });
  assert.deepEqual([leveled.base, leveled.roofHeight, leveled.height], [3, 3, 15]);
  assert.equal(leveled.sources.height, 'levels');
  const pitched = part({ height: 20, roof: { shape: 'gabled', angle: 45 } });
  near(pitched.roofHeight, 5, 1e-6, 'half the 10 m span at 45°');
  const guessed = part({ roof: { shape: 'gabled' } });
  assert.equal(guessed.height, m.DEFAULT_PART_HEIGHT);
  assert.equal(guessed.sources.height, 'default');
  assert.equal(guessed.sources.roof, 'estimate');
  near(guessed.roofHeight, 5 * Math.tan(Math.PI / 6), 1e-6);
  const unknown = part({ height: 9, roof: { shape: 'crosspitched' } });
  assert.equal(unknown.roof, 'flat');
  assert.match(unknown.note, /crosspitched/);
  const capped = part({ height: 8, min_height: 6, roof: { shape: 'gabled', height: 5 } });
  assert.equal(capped.roofHeight, 2, 'a roof cannot reach below the underside');
});

test('parts replace the outline, and parts inside other parts are hidden', () => {
  const built = model({ height: 40 }, [
    {
      id: 'way/10',
      outline: ring(rect(0, 0, 10, 14)),
      height: 20,
      roof: { shape: 'gabled', height: 6 },
    },
    { id: 'way/11', outline: ring(rect(0, 14, 10, 20)), height: 40, part: 'tower' },
    // Inside the tower, lower than its top: a duplicate.
    { id: 'way/12', outline: ring(rect(1, 15, 9, 19)), height: 30 },
    // On top of the tower: a separate part that floats on its underside.
    { id: 'way/13', outline: ring(rect(3, 16, 7, 18)), min_height: 40, height: 46 },
  ]);
  assert.equal(built.fromOutline, false);
  assert.equal(built.partsComplete, true);
  // A building with no parts is complete only when the answer says it has none.
  assert.equal(model({ height: 91, parts: [] }).partsComplete, true);
  assert.equal(model({ height: 91 }).partsComplete, false, 'an answer without a parts list');
  assert.equal(model({ height: 91, parts: [], parts_complete: false }).partsComplete, false);
  assert.deepEqual(
    built.parts.map((p) => [p.id, p.hidden]),
    [
      ['way/10', null],
      ['way/11', null],
      ['way/12', 'Inside way/11'],
      ['way/13', null],
    ],
  );
  const list = surfaces(built);
  assert.ok(!list.some((s) => s.parts.includes('way/12')));
  assert.ok(!list.some((s) => s.parts.includes('way/1')), 'the outline is not drawn');
  // One shell: the part resting on the tower has no underside left.
  assert.equal(of(list, 'floor').length, 0);
  // The nave's north wall lies inside the tower and is gone; the tower's south
  // wall is left only above the nave's gable.
  const shared = list.filter((s) => s.kind === 'wall' && Math.abs(s.center[1] - 14) < 0.01);
  assert.deepEqual(
    shared.map((s) => s.parts),
    [['way/11']],
  );
  near(shared[0].area, 10 * 40 - (10 * 14 + 0.5 * 10 * 6), 0.05);
  // The east walls of nave and tower are one surface.
  const east = list.filter((s) => s.kind === 'wall' && s.normal[0] > 0.999);
  assert.equal(east.length, 2, 'the tower and the part on top of it');
  const joined = east.find((s) => s.parts.length === 2);
  assert.deepEqual(joined.parts, ['way/10', 'way/11']);
  near(joined.area, 14 * 14 + 6 * 40, 0.05);
  assert.equal(joined.outline.length, 1, 'one boundary, with no seam between the parts');
  // The tower's roof is left around the part standing on it.
  const towerRoof = of(list, 'roof').find((s) => s.part === 'way/11');
  near(towerRoof.area, 60 - 8, 0.05);
  // Hiding is re-checked when the operator changes a part.
  const raised = m.updatePart(built, 'way/12', { height: 60 });
  assert.equal(raised.parts[2].hidden, null);
  assert.equal(raised.parts[2].sources.height, 'edited');
});

test('parts are joined into one shell: overlaps cut, coinciding walls kept once', () => {
  // A hall and a taller wing over its south side, sharing the south wall's plane.
  const built = model({ height: 15 }, [
    { id: 'way/20', outline: ring(rect(0, 0, 10, 10)), height: 10 },
    { id: 'way/21', outline: ring(rect(0, 0, 10, 4)), height: 15 },
  ]);
  assert.ok(built.parts.every((p) => !p.hidden));
  const list = surfaces(built);
  const south = list.filter((s) => s.kind === 'wall' && s.normal[1] < -0.999);
  assert.equal(south.length, 1, 'one surface, not two overlapping ones');
  near(south[0].area, 10 * 15, 0.05);
  const hallRoof = of(list, 'roof').find((s) => s.part === 'way/20');
  near(hallRoof.area, 100 - 40, 0.05);
  // The wing's north wall shows only above the hall.
  const step = list.find((s) => s.kind === 'wall' && s.normal[1] > 0.999 && s.part === 'way/21');
  near(step.area, 10 * 5, 0.05);
  // The outside of the union: walls of a 10 × 10 block, 15 m high on the first 4 m.
  const walls = sum(of(list, 'wall').map((s) => s.area));
  near(walls, 10 * 15 + 2 * (4 * 15 + 6 * 10) + 10 * 10 + 10 * 5, 0.1);
  near(sum(of(list, 'roof').map((s) => s.area)), 100, 0.05);
});

test('courtyards get inward-facing walls and leave a hole in the roof', () => {
  const built = m.buildModel(
    {
      id: 'relation/5',
      outline: ring(rect(0, 0, 30, 30)),
      holes: [ring(rect(10, 10, 20, 20))],
      height: 10,
    },
    ORIGIN,
  );
  const list = surfaces(built);
  near(of(list, 'roof')[0].area, 900 - 100, 0.5);
  assert.equal(of(list, 'wall').length, 8);
  const inner = of(list, 'wall').filter((s) => s.id.includes('|wall|1-'));
  assert.equal(inner.length, 4);
  for (const s of inner) {
    // Facing into the courtyard, towards its centre.
    const toCentre = [15 - s.center[0], 15 - s.center[1]];
    assert.ok(s.normal[0] * toCentre[0] + s.normal[1] * toCentre[1] > 0, s.id);
  }
  assert.equal(of(list, 'roof')[0].outline.length, 2, 'an outer and an inner boundary');
});

test('ground and part offsets move the model', () => {
  let built = model({ height: 12 });
  built = m.setGroundOffset(built, -1.5);
  built = m.updatePart(built, 'way/1', { offsetBase: 2, offsetHeight: 3 });
  const levels = m.levels(built.parts[0]);
  assert.deepEqual([levels.base, levels.top], [2, 17]);
  const list = surfaces(built);
  near(of(list, 'roof')[0].center[2], 17 - 1.5, 1e-6);
  near(of(list, 'floor')[0].center[2], 2 - 1.5, 1e-6);
  near(m.modelHeightAt(built, [5, 5]), 15.5, 1e-6);
  assert.equal(m.modelHeightAt(built, [50, 5]), null);
  const gabled = m.updatePart(built, 'way/1', { roof: 'gabled' });
  assert.ok(gabled.parts[0].roofHeight > 0, 'a new sloped roof gets a typical pitch');
  assert.equal(gabled.parts[0].sources.roof, 'edited');
});

test('triangulation covers concave outlines and holes exactly', () => {
  const area = ({ points, triangles }) =>
    sum(
      triangles.map(([a, b, c]) => {
        const [pa, pb, pc] = [points[a], points[b], points[c]];
        return ((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0])) / 2;
      }),
    );
  const comb = [
    [0, 0],
    [30, 0],
    [30, 10],
    [25, 10],
    [25, 2],
    [20, 2],
    [20, 10],
    [15, 10],
    [15, 2],
    [10, 2],
    [10, 10],
    [0, 10],
  ];
  near(area(m.triangulate(comb)), 220, 1e-9);
  near(area(m.triangulate([...comb].reverse())), 220, 1e-9);
  const holes = [rect(5, 5, 8, 8), rect(12, 12, 15, 15)];
  near(area(m.triangulate(rect(0, 0, 20, 20), holes)), 400 - 18, 1e-9);
  const circle = Array.from({ length: 40 }, (_, i) => [
    10 * Math.cos((i * Math.PI) / 20),
    10 * Math.sin((i * Math.PI) / 20),
  ]);
  near(area(m.triangulate(circle)), Math.abs(m.signedArea(circle)), 1e-9);
  assert.ok(m.simplifyRing(circle, 0.3).length < 20, 'curved walls are merged');
  assert.equal(m.simplifyRing(rect(0, 0, 10, 10), 0.3).length, 4);
});

test('blocks for the planner follow the parts, from underside to top', () => {
  const built = model({ height: 40 }, [
    {
      id: 'way/10',
      outline: ring(rect(0, 0, 10, 14)),
      height: 20,
      roof: { shape: 'gabled', height: 6 },
    },
    { id: 'way/11', outline: ring(rect(0, 14, 10, 20)), height: 40 },
    { id: 'way/13', outline: ring(rect(3, 16, 7, 18)), min_height: 40, height: 46 },
  ]);
  const blocks = m.modelBlocks(built, 32);
  assert.equal(blocks.rectangles.length, 3);
  assert.deepEqual(blocks.bases, [0, 0, 40]);
  assert.deepEqual(blocks.heights, [20, 40, 6]);
  near(blocks.center.height, 500, 1e-9);
  const areas = blocks.rectangles.map((r) => r.width * r.depth);
  near(areas[0], 140, 0.5);
  near(areas[1], 60, 0.5);
  // Without room for every part, the outline is covered at the model's heights.
  const tight = m.modelBlocks(built, 2);
  assert.ok(tight.rectangles.length <= 2);
  assert.ok(tight.bases.every((b) => b === 0));
  assert.equal(Math.max(...tight.heights), 46);
});

test('exports describe the frame, parts and surfaces, and the GLB is well formed', () => {
  const built = model({ height: 15, roof: { shape: 'gabled', height: 5 }, name: 'Hall' });
  const list = surfaces(built);
  const json = m.surfacesJson(built, list, [list[0].id]);
  assert.equal(json.format, 'drone-traj.building-surfaces');
  assert.deepEqual(json.frame.origin, {
    latitude: 48,
    longitude: 11,
    height: 500,
    height_reference: 'WGS84 ellipsoid',
  });
  assert.equal(json.surfaces.length, list.length);
  assert.equal(json.surfaces[0].selected, true);
  assert.equal(json.parts[0].top, 15);
  assert.ok(json.attribution.includes('OpenStreetMap'));

  const glb = m.surfacesGlb(built, list);
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  assert.equal(view.getUint32(0, true), 0x46546c67);
  assert.equal(view.getUint32(4, true), 2);
  assert.equal(view.getUint32(8, true), glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  assert.equal(jsonLength % 4, 0);
  const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength)));
  assert.equal(gltf.nodes.length, 1, 'one model');
  assert.equal(gltf.meshes[0].primitives.length, list.length);
  assert.equal(gltf.meshes[0].primitives[0].extras.surface, list[0].id);
  assert.equal(gltf.accessors.length, 3 * list.length);
  const binLength = view.getUint32(20 + jsonLength, true);
  assert.equal(view.getUint32(24 + jsonLength, true), 0x004e4942);
  assert.ok(binLength >= gltf.buffers[0].byteLength);
  // Y is up: the ridge is 15 m high.
  assert.equal(Math.max(...gltf.accessors.filter((a) => a.max).map((a) => a.max[1])), 15);
  assert.equal(m.exportName(built, 'glb'), 'Hall.glb');
});

/** A LoD2-style box building: ground, four walls and a flat roof, as explicit faces. */
function lod2Box(id, [e0, n0, e1, n1], z0, z1, ground = z0) {
  const geo = ([e, n, z]) => {
    const { longitude, latitude } = m.fromLocal(ORIGIN, e, n);
    return [longitude, latitude, z];
  };
  const c = [
    [e0, n0],
    [e1, n0],
    [e1, n1],
    [e0, n1],
  ];
  const walls = c.map((a, i) => {
    const b = c[(i + 1) % 4];
    return {
      kind: 'wall',
      rings: [
        [
          [...a, z0],
          [...b, z0],
          [...b, z1],
          [...a, z1],
        ].map(geo),
      ],
    };
  });
  return {
    id,
    ground,
    parts: [
      {
        id,
        faces: [
          { kind: 'ground', rings: [[...c].reverse().map(([e, n]) => geo([e, n, z0]))] },
          ...walls,
          { kind: 'roof', rings: [c.map(([e, n]) => geo([e, n, z1]))] },
        ],
      },
    ],
  };
}
const AREA = [
  [-5, -5],
  [40, -5],
  [40, 15],
  [-5, 15],
].map(([e, n]) => m.fromLocal(ORIGIN, e, n));

test('LoD2 buildings keep their faces and are joined into one shell', () => {
  const answer = {
    source: 'lod2',
    label: 'Bavarian LoD2 3D buildings',
    attribution: 'Bayerische Vermessungsverwaltung, CC BY 4.0',
    reference: { height: 515, datum: 'DHHN2016' },
    buildings: [lod2Box('HALL', [0, 0, 20, 10], 0, 10), lod2Box('TOWER', [20, 0, 30, 10], 0, 15)],
  };
  const built = m.buildAreaModel(answer, ORIGIN, AREA);
  assert.equal(built.sourceKey, 'lod2');
  assert.equal(built.name, '2 buildings');
  assert.deepEqual(
    built.parts.map((p) => [p.id, p.building, p.base, p.height, p.faces.length]),
    [
      ['HALL', 'HALL', 0, 10, 6],
      ['TOWER', 'TOWER', 0, 15, 6],
    ],
  );
  near(m.roofAt(built.parts[0], [5, 5]), 10, 1e-6);
  const list = surfaces(built);
  // The hall's east wall lies against the tower; the tower's west wall shows above the hall.
  const shared = list.filter((s) => s.kind === 'wall' && Math.abs(s.center[0] - 20) < 0.01);
  assert.deepEqual(
    shared.map((s) => s.parts),
    [['TOWER']],
  );
  near(shared[0].area, 10 * 5, 0.05);
  near(sum(of(list, 'roof').map((s) => s.area)), 300, 0.05);
  // The long south walls of the two buildings are one surface.
  const south = list.filter((s) => s.kind === 'wall' && s.normal[1] < -0.999);
  assert.equal(south.length, 1);
  near(south[0].area, 20 * 10 + 10 * 15, 0.05);
  const blocks = m.modelBlocks(built, 32);
  assert.deepEqual(blocks.heights, [10, 15]);
  // Offsets stretch a modelled part upwards.
  const taller = m.updatePart(built, 'TOWER', { offsetHeight: 3 });
  near(m.roofAt(taller.parts[1], [25, 5]), 18, 1e-6);
});

test('an area model stands on the ground of the building nearest the marked point', () => {
  const answer = {
    source: 'lod2',
    label: 'LoD2',
    attribution: '',
    reference: { height: 515, datum: 'DHHN2016' },
    // Heights from the lowest ground: the hall next to the marked point stands 2 m up a slope.
    buildings: [lod2Box('HALL', [0, 0, 20, 10], 2, 12, 2), lod2Box('LOW', [30, 0, 38, 8], 0, 6, 0)],
  };
  const built = m.buildAreaModel(answer, ORIGIN, AREA);
  assert.deepEqual(
    built.parts.map((p) => [p.base, p.height]),
    [
      [0, 10],
      [-2, 4],
    ],
  );
});
