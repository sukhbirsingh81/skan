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
  acceptPlan,
  beginPick,
  beginPlanning,
  cancelPick,
  canPlan,
  createInspection,
  estimate,
  failPlanning,
  instruction,
  inspectionRequest,
  isInspectionPlan,
  nudgeTarget,
  offsetFrom,
  resetInspection,
  selectPoint,
  setLandAtTakeoff,
  toggleFace,
  updateSettings,
  updateTarget,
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
    settings: { standoff: 10, overlap: 0.7, dwell: 1, faces: ['front'] },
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

function marked() {
  let state = createInspection();
  state = selectPoint(state, ground);
  state = selectPoint(state, roof);
  return state;
}

function ready() {
  return selectPoint(beginPick(marked(), 'takeoff'), takeoff);
}

const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≉ ${b}`);

test('marking takes the base height from the ground and the centre from the top', () => {
  let state = createInspection();
  assert.equal(state.selecting, 'base');
  assert.match(instruction(state), /ground right next/);
  state = selectPoint(state, ground);
  assert.equal(state.selecting, 'roof');
  const low = selectPoint(state, { ...roof, height: 2.5 });
  assert.equal(low.target, null);
  assert.match(instruction(low), /at least 1 m above/);
  const far = selectPoint(state, { ...roof, height: 200 });
  assert.equal(far.target, null);
  assert.match(instruction(far), /more than 120 m/);
  state = selectPoint(state, roof);
  assert.deepEqual(state.target.center, { ...roof, height: ground.height });
  assert.equal(state.target.height, 18);
  assert.equal(state.selecting, null, 'one selection at a time');
  assert.equal(instruction(state), '');
  assert.equal(selectPoint(state, takeoff), state, 'taps do nothing until a pick starts');
});

test('takeoff doubles as landing unless a separate landing is chosen', () => {
  let state = ready();
  assert.deepEqual(state.landing, takeoff);
  assert.equal(state.selecting, null);
  assert.equal(canPlan(state), true);
  state = setLandAtTakeoff(state, false);
  assert.equal(state.landing, null);
  assert.equal(state.selecting, 'landing');
  assert.equal(canPlan(state), false);
  state = selectPoint(state, landing);
  assert.deepEqual(state.landing, landing);
  assert.equal(canPlan(state), true);
  state = setLandAtTakeoff(state, true);
  assert.deepEqual(state.landing, takeoff);
});

test('re-marking the ground keeps the top of the box in place', () => {
  let state = beginPick(ready(), 'base');
  assert.equal(state.selecting, 'base');
  state = selectPoint(state, { ...ground, height: 5 });
  assert.equal(state.target.center.height, 5);
  assert.equal(state.target.height, 15);
  assert.equal(state.selecting, null);
  assert.equal(beginPick(createInspection(), 'corner').selecting, 'base', 'needs a box first');
  assert.equal(cancelPick(beginPick(state, 'takeoff')).selecting, null);
  assert.equal(resetInspection(state).base, null);
});

test('tracing three corners shapes, turns and centres the box', () => {
  let state = beginPick(marked(), 'corner');
  const at = (east, north) => {
    const k = (Math.PI / 180) * 6_378_137;
    return {
      longitude: ground.longitude + east / (k * Math.cos((ground.latitude * Math.PI) / 180)),
      latitude: ground.latitude + north / k,
      height: 7,
    };
  };
  // One wall from (0, 0) to (30, 30), the opposite wall 10 m to its left.
  state = selectPoint(state, at(0, 0));
  assert.match(instruction(state), /next corner/);
  state = selectPoint(state, at(30, 30));
  assert.match(instruction(state), /opposite wall/);
  state = selectPoint(state, at(-Math.SQRT1_2 * 10 + 5, Math.SQRT1_2 * 10 + 5));
  assert.equal(state.selecting, null);
  near(state.target.width, Math.hypot(30, 30), 1e-3);
  near(state.target.depth, 10, 1e-3);
  near(state.target.rotation, 45, 1e-6);
  assert.equal(state.target.center.height, ground.height);
  assert.equal(state.target.height, 18);
  const [east, north] = offsetFrom(ground, state.target.center);
  near(east, 15 - Math.SQRT1_2 * 5, 1e-3);
  near(north, 15 + Math.SQRT1_2 * 5, 1e-3);
  let tiny = beginPick(state, 'corner');
  tiny = selectPoint(selectPoint(selectPoint(tiny, at(0, 0)), at(0.2, 0)), at(0, 5));
  assert.equal(tiny.selecting, 'corner');
  assert.deepEqual(tiny.corners, []);
  assert.match(instruction(tiny), /too close/);
});

test('box edits are clamped, rotation wraps and every edit invalidates the plan', () => {
  let state = ready();
  const version = state.version;
  state = updateTarget(state, { width: 1000, depth: Number.NaN, rotation: 190 });
  assert.equal(state.target.width, 150);
  assert.equal(state.target.depth, 15);
  assert.equal(state.target.rotation, -170);
  assert.ok(state.version > version);
  const moved = nudgeTarget(state, 3, -4);
  const [east, north] = offsetFrom(state.target.center, moved.target.center);
  near(east, 3, 1e-6);
  near(north, -4, 1e-6);
  state = beginPlanning(state);
  state = acceptPlan(state, state.version, plan());
  assert.equal(state.stage, 'planned');
  const taller = updateTarget(state, { height: 12 });
  assert.equal(taller.plan, null);
  assert.equal(taller.stage, 'editing');
  const resized = updateSettings(state, { standoff: 99, dwell: 0 });
  assert.equal(resized.settings.standoff, 40);
  assert.equal(resized.settings.dwell, 0.1);
  assert.equal(resized.plan, null);
});

test('the request carries the box, the chosen faces in order and the camera', () => {
  let state = updateSettings(ready(), { horizontal_fov: 65, aspect: 1.5, min_height: 4 });
  state = toggleFace(state, 'roof');
  state = toggleFace(toggleFace(state, 'front'), 'front');
  const request = inspectionRequest(state);
  assert.deepEqual(request.settings.faces, ['front', 'right', 'back', 'left']);
  assert.equal(request.settings.min_height, 4);
  assert.equal(request.settings.dwell, 1);
  assert.deepEqual(request.camera, { horizontal_fov: 65, aspect: 1.5 });
  assert.deepEqual(request.takeoff, takeoff);
  assert.deepEqual(request.landing, takeoff);
  assert.equal(request.target.height, 18);
  assert.equal('image_width' in request.settings, false);
  state = updateSettings(state, { faces: [] });
  assert.equal(canPlan(state), false);
});

test('the estimate counts photos per face and the detail per pixel', () => {
  const settings = { ...createInspection().settings, horizontal_fov: 90, aspect: 1, overlap: 0.5 };
  const box = { center: ground, width: 18, depth: 8, height: 18, rotation: 0 };
  // At 5 m a 90° lens sees 10 m, and images step 5 m at 50% overlap.
  const result = estimate(box, { ...settings, standoff: 5, image_width: 1000 });
  near(result.footprint[0], 10);
  near(result.detail, 10);
  // front, back: 18×18 → 3×3; left, right: 8×18 → 1×3; roof: 18×8 → 3×1.
  assert.equal(result.photos, 9 + 9 + 3 + 3 + 3);
  assert.equal(estimate(null, settings).photos, 0);
});

test('late, superseded and malformed replies are ignored or reported', () => {
  let state = beginPlanning(ready());
  const version = state.version;
  const edited = updateTarget(state, { width: 10 });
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

test('plan validation checks samples, viewpoints and coverage grids', () => {
  assert.equal(isInspectionPlan(plan()), true);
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

test('steps open in order and start the selection they need', async () => {
  const { STEPS, canOpenStep, isStepDone, pickForStep } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  );
  const ids = STEPS.map((step) => step.id);
  assert.deepEqual(ids, ['ground', 'top', 'shape', 'surfaces', 'camera', 'flight', 'review']);
  const fresh = createInspection();
  assert.equal(canOpenStep(fresh, 0), true);
  assert.equal(canOpenStep(fresh, 1), false);
  assert.equal(pickForStep(fresh, 'ground'), 'base');
  const state = ready();
  assert.equal(canOpenStep(state, ids.indexOf('review')), true);
  assert.equal(isStepDone(state, 'review'), false);
  assert.equal(pickForStep(state, 'flight'), null);
  const walls = updateSettings(state, { faces: [] });
  assert.equal(isStepDone(walls, 'surfaces'), false);
  assert.equal(canOpenStep(walls, ids.indexOf('camera')), false);
  assert.equal(pickForStep(setLandAtTakeoff(state, false), 'flight'), 'landing');
});
