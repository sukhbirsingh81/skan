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
  beginPlanning,
  canPlan,
  createInspection,
  editPick,
  failPlanning,
  faces,
  hint,
  inspectionRequest,
  isInspectionPlan,
  resetInspection,
  selectPoint,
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
  return selectPoint(selectPoint(marked(), takeoff), landing);
}

test('marking takes the base height from the ground and the centre from the top', () => {
  let state = createInspection();
  assert.equal(state.selecting, 'base');
  assert.match(hint(state), /ground beside/);
  state = selectPoint(state, ground);
  assert.equal(state.selecting, 'roof');
  const low = selectPoint(state, { ...roof, height: 2.5 });
  assert.equal(low.target, null);
  assert.match(hint(low), /at least 1 m above/);
  const far = selectPoint(state, { ...roof, height: 200 });
  assert.equal(far.target, null);
  assert.match(hint(far), /more than 120 m/);
  state = selectPoint(state, roof);
  assert.deepEqual(state.target.center, { ...roof, height: ground.height });
  assert.equal(state.target.height, 18);
  assert.equal(state.selecting, 'takeoff');
  state = selectPoint(selectPoint(state, takeoff), landing);
  assert.equal(state.stage, 'ready');
  assert.equal(state.selecting, null);
  assert.equal(canPlan(state), true);
});

test('box edits are clamped and every edit invalidates the plan', () => {
  let state = ready();
  const version = state.version;
  state = updateTarget(state, { width: 1000, depth: Number.NaN, rotation: 30 });
  assert.equal(state.target.width, 150);
  assert.equal(state.target.depth, 15);
  assert.equal(state.target.rotation, 30);
  assert.ok(state.version > version);
  state = beginPlanning(state);
  state = acceptPlan(state, state.version, plan());
  assert.equal(state.stage, 'planned');
  const moved = updateTarget(state, { height: 12 });
  assert.equal(moved.plan, null);
  assert.equal(moved.stage, 'ready');
  const resized = updateSettings(state, { standoff: 99 });
  assert.equal(resized.settings.standoff, 40);
  assert.equal(resized.plan, null);
});

test('re-marking the ground clears the structure but keeps the endpoints', () => {
  let state = editPick(ready(), 'base');
  assert.equal(state.target, null);
  assert.equal(state.selecting, 'base');
  assert.ok(state.takeoff && state.landing);
  state = selectPoint(selectPoint(state, ground), roof);
  assert.equal(state.stage, 'ready');
  const retake = editPick(state, 'takeoff');
  assert.equal(retake.takeoff, null);
  assert.equal(retake.selecting, 'takeoff');
  assert.equal(canPlan(retake), false);
  assert.equal(resetInspection(state).base, null);
});

test('the request carries the box, selected faces and camera', () => {
  let state = updateSettings(ready(), { roof: false, horizontal_fov: 65 });
  const request = inspectionRequest(state);
  assert.deepEqual(request.settings.faces, ['front', 'right', 'back', 'left']);
  assert.equal(request.camera.horizontal_fov, 65);
  assert.deepEqual(request.takeoff, takeoff);
  assert.equal(request.target.height, 18);
  state = updateSettings(state, { sides: false });
  assert.deepEqual(faces(state.settings), []);
  assert.equal(canPlan(state), false);
});

test('late, superseded and malformed replies are ignored or reported', () => {
  let state = beginPlanning(ready());
  const version = state.version;
  const edited = updateTarget(state, { width: 10 });
  assert.equal(edited, state, 'edits wait while planning');
  assert.equal(acceptPlan(state, version - 1, plan()).stage, 'planning');
  const broken = acceptPlan(state, version, { ...plan(), viewpoints: [] });
  assert.equal(broken.stage, 'error');
  assert.match(broken.error, /unreadable/);
  assert.equal(canPlan(broken), true);
  const failed = failPlanning(state, version, 'No route.');
  assert.equal(hint(failed), 'No route.');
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
