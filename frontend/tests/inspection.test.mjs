import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/inspection.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const {
  STEPS,
  acceptPlan,
  addRectangles,
  beginLookup,
  beginPick,
  beginPlanning,
  cancelPick,
  canOpenStep,
  canPlan,
  clearStructure,
  createInspection,
  deleteBlock,
  duplicateBlock,
  estimate,
  failLookup,
  failPlanning,
  finishArea,
  finishOutline,
  inspectionRequest,
  instruction,
  isInspectionPlan,
  isStepDone,
  nudgeBlock,
  pickForStep,
  resetInspection,
  rotateStructure,
  selectBlock,
  selectPoint,
  setLandAtTakeoff,
  setSurfaces,
  stackBlock,
  toggleSurface,
  updateBlock,
  updateSettings,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const ground = { longitude: 4.896, latitude: 52.371, height: 2 };
const roof = { longitude: 4.8961, latitude: 52.3711, height: 20 };
const takeoff = { longitude: 4.8955, latitude: 52.3705, height: 2 };
const landing = { longitude: 4.8965, latitude: 52.3705, height: 2 };

function plan() {
  const sample = (time) => ({
    time,
    position: [0, 0, time],
    velocity: [0, 0, 0],
    acceleration: [0, 0, 0],
    heading: 90,
    pitch: 0,
  });
  return {
    origin: ground,
    geometry: 'free_space',
    site_label: 'Free-space demonstration',
    camera: { horizontal_fov: 84, vertical_fov: 68, aspect: 4 / 3 },
    settings: { standoff: 10, overlap: 0.7, dwell: 1 },
    viewpoints: [
      {
        position: [0, -20, 5],
        aim: [0, -10, 5],
        heading: 90,
        pitch: 0,
        face: 'front',
        capture_time: 4,
      },
    ],
    skipped_viewpoints: 0,
    reference: [sample(0), sample(8)],
    waypoints: [
      [0, 0, 0],
      [0, 0, 8],
    ],
    distance: 8,
    duration: 8,
    limits: {},
    coverage: {
      fraction: 0.5,
      faces: [
        {
          face: 'front',
          fraction: 0.5,
          origin: [-5, -10, 0],
          u: [1, 0, 0],
          v: [0, 0, 1],
          cell_width: 5,
          cell_height: 18,
          columns: 2,
          rows: 1,
          views: [1, 0],
        },
      ],
    },
  };
}

const K = (Math.PI / 180) * 6_378_137;
/** A point `east` and `north` metres from the ground mark, at `height`. */
const at = (east, north, height = 20) => ({
  longitude: ground.longitude + east / (K * Math.cos((ground.latitude * Math.PI) / 180)),
  latitude: ground.latitude + north / K,
  height,
});
const tap = (state, ...points) => points.reduce(selectPoint, state);

/** Ground marked, then a 30 m × 10 m box traced on its roof edge, 18 m above the ground. */
function marked() {
  let state = selectPoint(createInspection(), ground);
  state = beginPick(state, 'box');
  return tap(state, at(0, 0), at(30, 0), at(10, 10));
}

function ready() {
  return selectPoint(beginPick(marked(), 'takeoff'), takeoff);
}

const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≉ ${b}`);
const only = (state) => state.structure.blocks[0];

test('the ground comes first, then a traced box takes its size and height from the taps', () => {
  let state = createInspection();
  assert.equal(state.selecting, 'base');
  assert.match(instruction(state), /ground right next/);
  assert.equal(beginPick(state, 'box').selecting, 'base', 'shapes need the ground');
  state = selectPoint(state, ground);
  assert.equal(state.selecting, null);
  assert.equal(selectPoint(state, takeoff), state, 'taps do nothing until a pick starts');
  state = beginPick(state, 'box');
  state = selectPoint(state, at(0, 0));
  assert.match(instruction(state), /next corner/);
  state = selectPoint(state, at(30, 0));
  assert.match(instruction(state), /opposite wall/);
  state = selectPoint(state, at(10, 10));
  assert.equal(state.selecting, null);
  const { structure } = state;
  assert.equal(structure.center.height, ground.height);
  near(structure.rotation, 0, 1e-6);
  const block = only(state);
  near(block.width, 30, 1e-2);
  near(block.depth, 10, 1e-2);
  assert.equal(block.height, 18);
  assert.equal(block.base, 0);
  assert.deepEqual(block.faces, ['front', 'right', 'back', 'left', 'roof']);
  assert.equal(state.selected, block.id);
  // Taps at the foot of the walls give the default height instead.
  const low = tap(
    beginPick(selectPoint(createInspection(), ground), 'box'),
    at(0, 0, 2),
    at(8, 0, 2),
    at(0, 8, 2),
  );
  assert.equal(only(low).height, 10);
  const tiny = tap(beginPick(state, 'box'), at(0, 0), at(0.2, 0), at(0, 5));
  assert.equal(tiny.selecting, 'box');
  assert.deepEqual(tiny.corners, []);
  assert.match(instruction(tiny), /too close/);
});

test('a second box lines up with the structure and joins it', () => {
  let state = marked();
  // Traced turned by 90°, so its width and depth swap to match the structure's axes.
  state = tap(beginPick(state, 'box'), at(35, 0, 12), at(35, 20, 12), at(25, 5, 12));
  const [, wing] = state.structure.blocks;
  near(wing.width, 10, 1e-2);
  near(wing.depth, 20, 1e-2);
  near(wing.x, 15, 1e-2);
  near(wing.y, 5, 1e-2);
  assert.equal(wing.height, 10);
  assert.equal(state.selected, wing.id);
});

test('an outline closes on its first corner and becomes blocks', () => {
  let state = beginPick(selectPoint(createInspection(), ground), 'outline');
  // An L: 20 × 10 with a 10 × 10 wing on the right end.
  const corners = [
    at(0, 0, 14),
    at(20, 0, 14),
    at(20, 20, 14),
    at(10, 20, 14),
    at(10, 10, 14),
    at(0, 10, 14),
  ];
  state = tap(state, ...corners);
  assert.match(instruction(state), /first one to finish/);
  assert.equal(finishOutline(beginPick(state, 'outline')).structure, null, 'needs three corners');
  state = selectPoint(state, at(0.5, 0.5, 14));
  assert.equal(state.selecting, null);
  const blocks = state.structure.blocks;
  assert.equal(blocks.length, 2);
  const area = blocks.reduce((sum, b) => sum + b.width * b.depth, 0);
  near(area, 300, 1);
  assert.ok(blocks.every((b) => b.height === 12));
});

test('re-marking the ground keeps the tops of the blocks in place', () => {
  let state = stackBlock(ready(), only(ready()).id);
  state = selectPoint(beginPick(state, 'base'), { ...ground, height: 5 });
  const [low, high] = state.structure.blocks;
  assert.equal(state.structure.center.height, 5);
  assert.equal(low.height, 15);
  assert.equal(high.base, 15);
  assert.equal(cancelPick(beginPick(state, 'takeoff')).selecting, null);
  assert.equal(resetInspection(state).base, null);
});

test('blocks are edited, stacked, duplicated, moved and deleted; edits invalidate the plan', () => {
  let state = ready();
  const id = only(state).id;
  const version = state.version;
  state = updateBlock(state, id, { width: 1000, depth: Number.NaN, base: 200 });
  assert.equal(only(state).width, 150);
  near(only(state).depth, 10, 1e-2);
  assert.equal(only(state).base, 102, 'raised as far as the 120 m ceiling allows');
  assert.ok(state.version > version);
  state = updateBlock(state, id, { base: 0 });
  state = stackBlock(state, id);
  const top = state.structure.blocks[1];
  assert.equal(top.base, 18);
  assert.equal(state.selected, top.id);
  state = duplicateBlock(state, id);
  assert.equal(state.structure.blocks.length, 3);
  state = rotateStructure(state, 190);
  assert.equal(state.structure.rotation, -170);
  const before = only(state);
  const moved = nudgeBlock(state, id, 0, 1);
  // Turned by −170°, north is mostly −y in the structure frame.
  near(only(moved).y - before.y, -Math.cos((10 * Math.PI) / 180), 1e-2);
  assert.equal(selectBlock(state, 'missing'), state);
  assert.equal(selectBlock(state, id).version, state.version, 'selection is not an edit');
  state = beginPlanning(selectPoint(beginPick(state, 'takeoff'), takeoff));
  state = acceptPlan(state, state.version, plan());
  assert.equal(state.stage, 'planned');
  assert.equal(
    only(updateBlock(state, id, { base: 110, height: 50 })).height,
    10,
    'grows to the ceiling',
  );
  const taller = updateBlock(state, id, { height: 12 });
  assert.equal(taller.plan, null);
  assert.equal(taller.stage, 'editing');
  let emptied = state;
  for (const block of state.structure.blocks) emptied = deleteBlock(emptied, block.id);
  assert.equal(emptied.structure, null);
  assert.equal(clearStructure(state).structure, null);
  const resized = updateSettings(state, { standoff: 99, dwell: 0 });
  assert.equal(resized.settings.standoff, 40);
  assert.equal(resized.settings.dwell, 0.1);
});

test('a cut removes a part of every block through the full height', () => {
  let state = stackBlock(marked(), only(marked()).id);
  // Cut the left 10 m off the 30 m block (and off the stacked block above it).
  state = tap(beginPick(state, 'cut'), at(-1, -1), at(-1, 11), at(10, 4));
  assert.equal(state.selecting, null);
  for (const block of state.structure.blocks)
    assert.ok(block.x - block.width / 2 >= -5.01, JSON.stringify(block));
  const missed = tap(beginPick(state, 'cut'), at(100, 100), at(110, 100), at(105, 110));
  assert.match(instruction(missed), /misses/);
  const whole = tap(beginPick(marked(), 'cut'), at(-5, -5), at(40, -5), at(10, 20));
  assert.match(instruction(whole), /whole structure/);
});

test('an area drawn around buildings starts their lookup, and blocks keep their credit', () => {
  let state = beginPick(selectPoint(createInspection(), ground), 'building');
  assert.match(instruction(state), /corner 1 of the area/);
  assert.match(instruction(finishArea(state)), /three corners/, 'three corners at least');
  state = selectPoint(state, at(-30, -30));
  state = selectPoint(state, at(30, -30));
  state = selectPoint(state, at(30, 30));
  assert.equal(state.corners.length, 3);
  assert.equal(state.lookingUp, false);
  // Tapping the first corner again closes the area and starts the lookup.
  state = selectPoint(state, at(-30.5, -29.5));
  assert.equal(state.area.length, 3);
  assert.deepEqual(state.corners, []);
  assert.equal(state.selecting, null);
  assert.equal(state.lookingUp, true);
  assert.match(instruction(state), /Finding the buildings/);
  assert.equal(beginPick(state, 'box'), state, 'no other tool while looking up');
  assert.equal(beginLookup(state), state, 'one lookup at a time');
  const failed = failLookup(state, 'Nothing here.');
  assert.equal(failed.lookingUp, false);
  assert.equal(instruction(failed), 'Nothing here.');
  // The same area can be looked up again, in another source.
  assert.equal(beginLookup(failed).lookingUp, true);
  // Finish area closes it too.
  const drawn = [at(0, 0), at(20, 0), at(20, 20)].reduce(
    (s, p) => selectPoint(s, p),
    beginPick(selectPoint(createInspection(), ground), 'building'),
  );
  assert.equal(finishOutline(drawn).lookingUp, true);
  state = addRectangles(
    state,
    { center: ground, rotation: 10 },
    [
      { x: 0, y: 0, width: 20, depth: 10 },
      { x: 15, y: 0, width: 10, depth: 10 },
    ],
    [12, 30],
    'Hall, © OpenStreetMap contributors',
  );
  assert.equal(state.lookingUp, false);
  assert.equal(state.selecting, null);
  assert.deepEqual(
    state.structure.blocks.map((b) => b.height),
    [12, 30],
  );
  assert.equal(state.structure.rotation, 10);
  assert.match(state.credit, /OpenStreetMap/);
  const many = Array.from({ length: 33 }, (_, i) => ({ x: i * 2, y: 0, width: 1, depth: 1 }));
  assert.match(
    instruction(addRectangles(state, { center: ground, rotation: 0 }, many, [])),
    /at most 32/,
  );
});

test('the request carries the structure, its surfaces and the camera', () => {
  let state = updateSettings(ready(), { horizontal_fov: 65, aspect: 1.5, min_height: 4 });
  const id = only(state).id;
  state = toggleSurface(state, id, 'roof');
  state = toggleSurface(toggleSurface(state, id, 'front'), id, 'front');
  const request = inspectionRequest(state);
  assert.deepEqual(request.structure.blocks[0].faces, ['front', 'right', 'back', 'left']);
  assert.equal('id' in request.structure.blocks[0], false);
  assert.equal(request.structure.blocks[0].height, 18);
  assert.equal('target' in request, false);
  assert.equal(request.settings.min_height, 4);
  assert.equal('faces' in request.settings, false);
  assert.deepEqual(request.camera, { horizontal_fov: 65, aspect: 1.5 });
  assert.deepEqual(request.takeoff, takeoff);
  assert.deepEqual(request.landing, takeoff);
  assert.equal('image_width' in request.settings, false);
  assert.equal(canPlan(setSurfaces(state, 'none')), false);
  assert.deepEqual(only(setSurfaces(state, 'roofs')).faces, ['roof']);
});

test('the estimate counts photos on the outside of the structure only', () => {
  const settings = { ...createInspection().settings, horizontal_fov: 90, aspect: 1, overlap: 0.5 };
  const block = (id, x, width, height) => ({
    id,
    x,
    y: 0,
    width,
    depth: 8,
    base: 0,
    height,
    faces: ['front', 'right', 'back', 'left', 'roof'],
  });
  const single = { center: ground, rotation: 0, blocks: [block('a', 0, 18, 18)] };
  // At 5 m a 90° lens sees 10 m, and images step 5 m at 50% overlap.
  const result = estimate(single, { ...settings, standoff: 5, image_width: 1000 });
  near(result.footprint[0], 10);
  near(result.detail, 10);
  // front, back: 18×18 → 3×3; left, right: 8×18 → 1×3; roof: 18×8 → 3×1.
  assert.equal(result.photos, 9 + 9 + 3 + 3 + 3);
  // A second block against the right wall hides it completely.
  const joined = { ...single, blocks: [block('a', 0, 18, 18), block('b', 13, 8, 18)] };
  const both = estimate(joined, { ...settings, standoff: 5 });
  // Block a loses its right wall (24); block b's left is hidden too: front, back and
  // right 8×18 → 1×3 each, roof 8×8 → 1×1 (10).
  assert.equal(both.photos, 24 + 10);
  assert.equal(estimate(null, settings).photos, 0);
});

test('late, superseded and malformed replies are ignored or reported', () => {
  let state = beginPlanning(ready());
  const version = state.version;
  const edited = updateBlock(state, only(state).id, { width: 10 });
  assert.equal(edited, state, 'edits wait while planning');
  assert.equal(beginPick(state, 'takeoff'), state);
  assert.equal(acceptPlan(state, version - 1, plan()).stage, 'planning');
  const broken = acceptPlan(state, version, { ...plan(), viewpoints: [] });
  assert.equal(broken.stage, 'error');
  assert.match(broken.error, /unreadable/);
  assert.equal(canPlan(broken), true);
  const failed = failPlanning(state, version, 'No route.');
  assert.equal(failed.error, 'No route.');
  assert.equal(failPlanning(failed, version, 'Later.').error, 'No route.');
});

test('plan validation checks samples, viewpoints, blocks and coverage grids', () => {
  assert.equal(isInspectionPlan(plan()), true);
  const structured = plan();
  structured.viewpoints[0].block = 1;
  structured.coverage.faces[0].block = 1;
  structured.coverage.faces[0].hidden = [false, true];
  assert.equal(isInspectionPlan(structured), true);
  structured.coverage.faces[0].hidden = [false];
  assert.equal(isInspectionPlan(structured), false);
  const unordered = plan();
  unordered.reference.reverse();
  assert.equal(isInspectionPlan(unordered), false);
  const badGrid = plan();
  badGrid.coverage.faces[0].views = [1];
  assert.equal(isInspectionPlan(badGrid), false);
  const badFace = plan();
  badFace.viewpoints[0].face = 'side';
  assert.equal(isInspectionPlan(badFace), false);
  assert.equal(isInspectionPlan(null), false);
});

test('steps open in order and start the selection they need', () => {
  const ids = STEPS.map((step) => step.id);
  assert.deepEqual(ids, ['ground', 'shape', 'surfaces', 'camera', 'flight', 'review']);
  const fresh = createInspection();
  assert.equal(canOpenStep(fresh, 0), true);
  assert.equal(canOpenStep(fresh, 1), false);
  assert.equal(pickForStep(fresh, 'ground'), 'base');
  const grounded = selectPoint(fresh, ground);
  assert.equal(pickForStep(grounded, 'shape', true), 'building');
  assert.equal(pickForStep(grounded, 'shape', false), 'box');
  const state = ready();
  assert.equal(pickForStep(state, 'shape', true), null);
  assert.equal(canOpenStep(state, ids.indexOf('review')), true);
  assert.equal(isStepDone(state, 'review'), false);
  assert.equal(pickForStep(state, 'flight'), null);
  const none = setSurfaces(state, 'none');
  assert.equal(isStepDone(none, 'surfaces'), false);
  assert.equal(canOpenStep(none, ids.indexOf('camera')), false);
  assert.equal(pickForStep(setLandAtTakeoff(state, false), 'flight'), 'landing');
});

test('a looked-up building model makes blocks that follow it when rebuilt', async () => {
  const { outputFiles: files } = await build({
    stdin: {
      contents: `export * from './src/inspection.ts';
        export { buildModel, updatePart } from './src/building.ts';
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
    `data:text/javascript;base64,${Buffer.from(files[0].contents).toString('base64')}`
  );
  const ring = (e0, n0, e1, n1) =>
    [
      [e0, n0],
      [e1, n0],
      [e1, n1],
      [e0, n1],
    ].map(([e, n]) => {
      const { longitude, latitude } = m.fromLocal(ground, e, n);
      return [longitude, latitude];
    });
  const data = {
    id: 'way/1',
    outline: ring(0, 0, 10, 20),
    parts: [
      { id: 'way/2', outline: ring(0, 0, 10, 14), height: 20 },
      { id: 'way/3', outline: ring(0, 14, 10, 20), height: 45, min_height: 5 },
    ],
  };
  let state = m.selectPoint(m.beginPick(m.createInspection(), 'base'), ground);
  const model = m.buildModel(data, state.base);
  state = m.addModel(state, model, 'Church, © OpenStreetMap contributors');
  assert.equal(state.structure.blocks.length, 2);
  assert.deepEqual(state.modelBlocks, ['b1', 'b2']);
  assert.deepEqual(
    state.structure.blocks.map((b) => [b.base, b.height]),
    [
      [0, 20],
      [5, 40],
    ],
  );
  assert.equal(state.model, model);
  assert.equal(state.modelChanged, false);

  // Selecting and display changes leave the plan alone.
  const version = state.version;
  state = m.selectModel(state, 'way/3', 'way/3|wall|0-0');
  state = m.setModelDisplay(state, { xray: true, blocks: false });
  assert.equal(state.version, version);
  assert.equal(state.modelPart, 'way/3');
  assert.equal(m.selectModel(state, 'way/99'), state, 'unknown parts are ignored');

  // A hand-made block stays when the model's blocks are rebuilt.
  state = m.duplicateBlock(state, 'b1');
  state = m.editModel(state, m.updatePart(state.model, 'way/3', { offsetHeight: 5 }));
  assert.equal(state.modelChanged, true);
  assert.equal(state.structure.blocks[1].height, 40, 'blocks wait for a rebuild');
  state = m.rebuildFromModel(state);
  assert.equal(state.modelChanged, false);
  assert.equal(state.modelPart, 'way/3', 'the inspected part stays chosen');
  assert.deepEqual(
    state.structure.blocks.map((b) => b.id),
    ['b3', 'b4', 'b5'],
  );
  assert.equal(state.structure.blocks.find((b) => b.id === 'b5').height, 45);
  assert.deepEqual(state.modelBlocks, ['b4', 'b5']);

  state = m.clearStructure(state);
  assert.equal(state.model, null);
  assert.deepEqual(state.modelBlocks, []);
});
