import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

async function load(entry) {
  const { outputFiles } = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  );
}
const { poseAt, lastCapture, isCapturing, clock } = await load('src/playback.ts');
const {
  boxCorners,
  cameraAxes,
  cellCorners,
  cesiumHeading,
  coverageLevel,
  fromLocal,
  frustumCorners,
  stationCount,
  toLocal,
  traceFootprint,
} = await load('src/geo.ts');

const near = (a, b, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≉ ${b}`);

// One quintic rest-to-rest leg of 10 m over 8 s, sampled every 0.25 s like the planner.
function quinticReference() {
  const samples = [];
  for (let i = 0; i <= 32; i++) {
    const t = i * 0.25,
      u = t / 8;
    const s = 10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5;
    const ds = (30 * (u * (1 - u)) ** 2) / 8;
    samples.push({
      time: t,
      position: [10 * s, 0, 5],
      velocity: [10 * ds, 0, 0],
      acceleration: [0, 0, 0],
      heading: ((170 + 20 * s + 540) % 360) - 180,
      pitch: -10 * s,
    });
  }
  return samples;
}

test('Hermite playback follows the quintic between samples', () => {
  const reference = quinticReference();
  for (const t of [0.1, 1.37, 3.9, 6.66]) {
    const u = t / 8;
    const exact = 10 * (10 * u ** 3 - 15 * u ** 4 + 6 * u ** 5);
    near(poseAt(reference, t).position[0], exact, 2e-4);
  }
  assert.deepEqual(poseAt(reference, -1), reference[0]);
  assert.deepEqual(poseAt(reference, 100), reference.at(-1));
  assert.throws(() => poseAt([], 0));
});

test('heading interpolation turns the short way across ±180°', () => {
  const reference = quinticReference();
  const pose = poseAt(reference, 4.125);
  assert.ok(Math.abs(pose.heading) > 170, `heading ${pose.heading}`);
  for (const sample of reference)
    assert.ok(Math.abs(poseAt(reference, sample.time).heading) <= 180);
});

test('captures are counted and their holds detected', () => {
  const viewpoints = [{ capture_time: 3 }, { capture_time: 7 }];
  assert.equal(lastCapture(viewpoints, 1), -1);
  assert.equal(lastCapture(viewpoints, 3), 0);
  assert.equal(lastCapture(viewpoints, 9), 1);
  assert.equal(isCapturing(viewpoints, 3.4, 1), true);
  assert.equal(isCapturing(viewpoints, 4, 1), false);
  assert.equal(clock(125.9), '2:05');
});

test('camera axes, headings and frustum corners follow the planner conventions', () => {
  const { forward, right, up } = cameraAxes(90, 0);
  [0, 1, 0].forEach((value, i) => near(forward[i], value));
  [1, 0, 0].forEach((value, i) => near(right[i], value));
  [0, 0, 1].forEach((value, i) => near(up[i], value));
  assert.equal(cesiumHeading(90), 0);
  assert.equal(cesiumHeading(0), 90);
  const corners = frustumCorners([0, 0, 10], 0, -90, 90, 90, 10);
  for (const corner of corners) {
    near(corner[2], 0);
    near(Math.abs(corner[0]), 10);
    near(Math.abs(corner[1]), 10);
  }
});

test('box corners rotate counter-clockwise and coverage cells sit just off the face', () => {
  const corners = boxCorners(20, 10, 90);
  near(corners[0][0], 5);
  near(corners[0][1], -10);
  const grid = {
    origin: [-10, -5, 0],
    u: [1, 0, 0],
    v: [0, 0, 1],
    cell_width: 2,
    cell_height: 3,
    columns: 10,
    rows: 4,
    views: [],
  };
  const cell = cellCorners(grid, 1, 2, 0.1);
  assert.deepEqual(
    cell.map((p) => p.map((x) => Math.round(x * 100) / 100)),
    [
      [-8, -5.1, 6],
      [-6, -5.1, 6],
      [-6, -5.1, 9],
      [-8, -5.1, 9],
    ],
  );
  assert.deepEqual([0, 1, 4].map(coverageLevel), ['missed', 'single', 'multiple']);
});

test('tangent-plane offsets round-trip and traced footprints work on either side', () => {
  const origin = { longitude: 11.5, latitude: 48.1 };
  const moved = fromLocal(origin, 40, -25);
  const [east, north] = toLocal(origin, moved);
  near(east, 40, 1e-9);
  near(north, -25, 1e-9);
  // A wall running north, with the opposite wall 12 m to its right (east).
  const shape = traceFootprint(origin, fromLocal(origin, 0, 20), fromLocal(origin, 12, 3));
  near(shape.width, 20, 1e-6);
  near(shape.depth, 12, 1e-6);
  near(shape.rotation, 90, 1e-9);
  const [ce, cn] = toLocal(origin, shape.center);
  near(ce, 6, 1e-6);
  near(cn, 10, 1e-6);
  assert.equal(stationCount(8, 10, 0.5), 1);
  assert.equal(stationCount(18, 10, 0.5), 3);
});
