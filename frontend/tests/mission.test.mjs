import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/mission.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const {
  acceptPlan,
  beginPlanning,
  canPlan,
  createMission,
  editPoint,
  failMission,
  isGeoPoint,
  missionHint,
  resetMission,
  selectPoint,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const takeoff = { longitude: 4.896, latitude: 52.371, height: 22 };
const landing = { ...takeoff, longitude: 4.897 };
const plan = {
  origin: takeoff,
  reference: [0, 2].map((time) => ({
    state: { time, position: [time, 0, 0.5], velocity: [0, 0, 0] },
    acceleration: [0, 0, 0],
  })),
  waypoints: [
    [0, 0, 0.5],
    [2, 0, 0.5],
  ],
  distance: 2,
  duration: 2,
  coverage: 'free_space',
  site_label: 'Free space',
};
function readyMission() {
  return selectPoint(selectPoint(createMission(), takeoff), landing);
}

function plannedMission() {
  const planning = beginPlanning(readyMission());
  return acceptPlan(planning, planning.version, plan);
}

test('map selection progresses from takeoff to landing to route planning', () => {
  const initial = createMission();
  assert.equal(initial.selecting, 'takeoff');
  assert.equal(beginPlanning(initial), initial);
  const pendingLanding = selectPoint(initial, takeoff);
  assert.equal(initial.takeoff, null);
  assert.deepEqual(pendingLanding.takeoff, takeoff);
  assert.equal(pendingLanding.selecting, 'landing');
  assert.equal(canPlan(pendingLanding), false);
  const ready = selectPoint(pendingLanding, landing);
  assert.equal(ready.stage, 'ready');
  assert.equal(ready.selecting, null);
  assert.equal(canPlan(ready), true);
  assert.equal(selectPoint(ready, takeoff), ready);
});

test('map selection rejects points outside the supported coordinate ranges', () => {
  const initial = createMission();
  assert.equal(isGeoPoint({ longitude: -180, latitude: 85, height: -500 }), true);
  for (const broken of [
    { ...takeoff, latitude: Infinity },
    { ...takeoff, longitude: 181 },
    { ...takeoff, height: 10_001 },
    { ...takeoff, height: '22' },
  ]) {
    assert.equal(isGeoPoint(broken), false);
    assert.equal(selectPoint(initial, broken), initial);
  }
});

test('planning requires two valid endpoints even after a request error', () => {
  const ready = readyMission();
  const missingLanding = { ...ready, stage: 'error', landing: null };
  const invalidTakeoff = { ...ready, takeoff: { ...takeoff, longitude: NaN } };
  assert.equal(canPlan(missingLanding), false);
  assert.equal(beginPlanning(missingLanding), missingLanding);
  assert.equal(canPlan(invalidTakeoff), false);
  assert.equal(beginPlanning(invalidTakeoff), invalidTakeoff);
});

test('a planned route is accepted once and needs no further step', () => {
  const planning = beginPlanning(readyMission());
  assert.equal(planning.stage, 'planning');
  assert.equal(beginPlanning(planning), planning);
  const planned = acceptPlan(planning, planning.version, plan);
  assert.equal(planned.stage, 'planned');
  assert.equal(planned.plan, plan);
  assert.equal(canPlan(planned), false);
  assert.equal(acceptPlan(planned, planned.version, plan), planned);
  assert.match(missionHint(planned), /Route planned/);
});

test('editing either endpoint immediately invalidates the route', () => {
  const editing = editPoint(plannedMission(), 'takeoff');
  assert.equal(editing.selecting, 'takeoff');
  assert.equal(editing.takeoff, null);
  assert.deepEqual(editing.landing, landing);
  assert.equal(editing.plan, null);
  assert.equal(canPlan(editing), false);
  const ready = selectPoint(editing, { ...takeoff, height: 24 });
  assert.equal(ready.stage, 'ready');
  assert.equal(ready.takeoff.height, 24);
  assert.equal(editPoint(ready, 'landing').takeoff, ready.takeoff);
});

test('editing and resetting ignore responses from invalidated requests', () => {
  const planning = beginPlanning(readyMission());
  const modified = selectPoint(editPoint(planning, 'landing'), { ...landing, height: 31 });
  const replanning = beginPlanning(modified);
  assert.equal(acceptPlan(replanning, planning.version, plan), replanning);
  assert.equal(failMission(replanning, planning.version, 'Late error'), replanning);
  const reset = resetMission(replanning);
  assert.equal(reset.stage, 'takeoff');
  assert.equal(reset.takeoff, null);
  assert.equal(reset.landing, null);
  assert.equal(reset.plan, null);
  assert.equal(acceptPlan(reset, replanning.version, plan), reset);
});

test('a planning error leaves planning available for retry', () => {
  const planning = beginPlanning(readyMission());
  const failed = failMission(planning, planning.version, 'No route was found.');
  assert.equal(failed.stage, 'error');
  assert.equal(failed.error, 'No route was found.');
  assert.equal(missionHint(failed), 'No route was found.');
  assert.equal(failed.plan, null);
  assert.equal(canPlan(failed), true);
  const retry = beginPlanning(failed);
  assert.equal(retry.error, '');
  assert.equal(acceptPlan(retry, retry.version, plan).stage, 'planned');
});

test('unusable route samples produce recoverable errors', () => {
  const planning = beginPlanning(readyMission());
  for (const broken of [
    {
      ...plan,
      waypoints: [
        [0, 0, 0.5],
        [NaN, 0, 0.5],
      ],
    },
    { ...plan, reference: [...plan.reference].reverse() },
    { ...plan, reference: [plan.reference[0], plan.reference[0]] },
    { ...plan, coverage: 'global' },
    { ...plan, duration: Infinity },
  ]) {
    const rejected = acceptPlan(planning, planning.version, broken);
    assert.equal(rejected.stage, 'error');
    assert.equal(rejected.plan, null);
    assert.equal(canPlan(rejected), true);
  }
});
