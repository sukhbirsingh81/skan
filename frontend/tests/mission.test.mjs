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
  acceptSimulation,
  beginPlanning,
  beginSimulation,
  canPlan,
  canSimulate,
  createMission,
  editPoint,
  expirePlan,
  failMission,
  finishPlayback,
  isGeoPoint,
  resetMission,
  selectPoint,
  stopPlayback,
} = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const takeoff = { longitude: 4.896, latitude: 52.371, height: 22 };
const landing = { ...takeoff, longitude: 4.897 };
const plan = {
  plan_id: 'route-1',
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
const result = {
  plan_id: plan.plan_id,
  trace: [0, 1, 3].map((time) => ({
    time,
    position: [time, 0, 0.5],
    velocity: [0, 0, 0],
    reference_position: [time, 0, 0.5],
    command: [0, 0, 0],
    position_error: 0,
  })),
  summary: {
    final_position_error: 0,
    position_rmse: 0,
    max_speed: 1,
    max_command: 1,
    recorded_collision_segments: 0,
    iteration_limit_steps: 0,
  },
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

test('a planned route waits for an explicit simulation before playback', () => {
  const planned = plannedMission();
  assert.equal(planned.stage, 'planned');
  assert.equal(planned.plan, plan);
  assert.equal(planned.result, null);
  assert.equal(acceptSimulation(planned, planned.version, result), planned);
  assert.equal(canSimulate(planned), true);
  const simulating = beginSimulation(planned);
  assert.equal(simulating.stage, 'simulating');
  assert.equal(simulating.result, null);
  assert.equal(beginSimulation(simulating), simulating);
  const playing = acceptSimulation(simulating, simulating.version, result);
  assert.equal(playing.stage, 'playing');
  assert.equal(playing.result, result);
  const completed = finishPlayback(playing);
  assert.equal(completed.stage, 'complete');
  assert.equal(completed.result, result);
});

test('editing either endpoint immediately invalidates the route and flight', () => {
  const simulating = beginSimulation(plannedMission());
  const playing = acceptSimulation(simulating, simulating.version, result);
  const editing = editPoint(playing, 'takeoff');
  assert.equal(editing.selecting, 'takeoff');
  assert.equal(editing.takeoff, null);
  assert.deepEqual(editing.landing, landing);
  assert.equal(editing.plan, null);
  assert.equal(editing.result, null);
  assert.equal(canSimulate(editing), false);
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
  const simulating = beginSimulation(acceptPlan(replanning, replanning.version, plan));
  const reset = resetMission(simulating);
  assert.equal(reset.stage, 'takeoff');
  assert.equal(reset.takeoff, null);
  assert.equal(reset.landing, null);
  assert.equal(reset.plan, null);
  assert.equal(reset.result, null);
  assert.equal(acceptSimulation(reset, simulating.version, result), reset);
});

test('plan and simulation errors leave their respective actions available for retry', () => {
  const planning = beginPlanning(readyMission());
  const planError = failMission(planning, planning.version, 'Choose a closer landing point.');
  assert.equal(planError.stage, 'error');
  assert.equal(planError.error, 'Choose a closer landing point.');
  assert.equal(canPlan(planError), true);
  const retryPlanning = beginPlanning(planError);
  const planned = acceptPlan(retryPlanning, retryPlanning.version, plan);
  const simulating = beginSimulation(planned);
  const wrongPlan = acceptSimulation(simulating, simulating.version, {
    ...result,
    plan_id: 'other',
  });
  assert.equal(wrongPlan.stage, 'error');
  assert.equal(wrongPlan.result, null);
  assert.equal(wrongPlan.plan, plan);
  assert.equal(canSimulate(wrongPlan), true);
  const retrySimulation = beginSimulation(wrongPlan);
  assert.equal(retrySimulation.error, '');
  assert.equal(acceptSimulation(retrySimulation, simulating.version, result), retrySimulation);
  assert.equal(acceptSimulation(retrySimulation, retrySimulation.version, result).stage, 'playing');
});

test('repeated simulation uses the current route and clears the previous flight', () => {
  const simulating = beginSimulation(plannedMission());
  const complete = finishPlayback(acceptSimulation(simulating, simulating.version, result));
  const next = beginSimulation(complete);
  assert.equal(next.stage, 'simulating');
  assert.equal(next.plan.plan_id, plan.plan_id);
  assert.equal(next.result, null);
  assert.equal(acceptSimulation(next, simulating.version, result), next);
  assert.equal(acceptSimulation(next, next.version, result).result, result);
});

test('an expired route can be planned again using the same endpoints', () => {
  const simulating = beginSimulation(plannedMission());
  const message = 'This plan has expired. Plan the route again before simulating.';
  const expired = expirePlan(simulating, simulating.version, message);
  assert.equal(expired.stage, 'error');
  assert.equal(expired.error, message);
  assert.equal(expired.plan, null);
  assert.equal(expired.result, null);
  assert.equal(expired.selecting, null);
  assert.equal(expired.takeoff, simulating.takeoff);
  assert.equal(expired.landing, simulating.landing);
  assert.equal(canPlan(expired), true);
  assert.equal(canSimulate(expired), false);
  const replanning = beginPlanning(expired);
  const newPlan = { ...plan, plan_id: 'replacement' };
  const planned = acceptPlan(replanning, replanning.version, newPlan);
  const next = beginSimulation(planned);
  assert.equal(expirePlan(next, simulating.version, message), next);
  assert.equal(next.plan, newPlan);
  const playing = acceptSimulation(next, next.version, { ...result, plan_id: newPlan.plan_id });
  assert.equal(playing.stage, 'playing');
});

test('stopping playback clears the flight and preserves the route and endpoints', () => {
  const planned = plannedMission();
  assert.equal(stopPlayback(planned), planned);
  const simulating = beginSimulation(planned);
  const playing = acceptSimulation(simulating, simulating.version, result);
  const stopped = stopPlayback(playing);
  assert.equal(stopped.stage, 'planned');
  assert.equal(stopped.version, playing.version + 1);
  assert.equal(stopped.result, null);
  assert.equal(stopped.plan, plan);
  assert.deepEqual(stopped.takeoff, takeoff);
  assert.deepEqual(stopped.landing, landing);
  assert.equal(canSimulate(stopped), true);
});

test('unusable route and trace samples produce recoverable errors', () => {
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
    { ...plan, coverage: 'global' },
    { ...plan, duration: Infinity },
  ]) {
    const rejected = acceptPlan(planning, planning.version, broken);
    assert.equal(rejected.stage, 'error');
    assert.equal(rejected.plan, null);
    assert.equal(canPlan(rejected), true);
  }
  const simulating = beginSimulation(plannedMission());
  for (const broken of [
    { ...result, trace: [result.trace[0], result.trace[0]] },
    { ...result, trace: [{ ...result.trace[0], position: [2, 0] }, ...result.trace.slice(1)] },
    { ...result, summary: { ...result.summary, recorded_collision_segments: -1 } },
  ]) {
    const rejected = acceptSimulation(simulating, simulating.version, broken);
    assert.equal(rejected.stage, 'error');
    assert.equal(rejected.result, null);
    assert.equal(canSimulate(rejected), true);
  }
});
