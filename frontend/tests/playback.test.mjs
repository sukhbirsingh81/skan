import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({
  entryPoints: ['src/types.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const { pointAt, format, tubeBounds } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString('base64')}`
);
const point = (time, x) => ({
  time,
  position: [x, 0, 0],
  velocity: [1, 0, 0],
  reference_position: [x + 1, 0, 0],
  position_error: x,
  command: [0, 0, 0],
});

test('empty playback has no fabricated point', () => assert.equal(pointAt([], 0), null));
test('irregular timestamp interpolation follows elapsed time', () => {
  const value = pointAt([point(0, 0), point(0.2, 2), point(2, 20)], 1.1);
  assert.equal(value.time, 1.1);
  assert.ok(Math.abs(value.position[0] - 11) < 1e-12);
  assert.ok(Math.abs(value.reference_position[0] - 12) < 1e-12);
});
test('playback clamps before first and after final sample', () => {
  const trace = [point(2, 3), point(5, 9)];
  assert.equal(pointAt(trace, -1).position[0], 3);
  assert.equal(pointAt(trace, 8).position[0], 9);
  assert.equal(pointAt(trace, 8).time, 5);
});
test('single-point stationary playback remains finite', () => {
  assert.deepEqual(pointAt([point(0, 0)], 0), point(0, 0));
});
test('format does not present missing or nonfinite data as zero', () => {
  assert.equal(format(undefined), '—');
  assert.equal(format(Infinity), '—');
  assert.equal(format(0), '0.00');
  assert.equal(format(1e-9), '1.00e-9');
});
test('tube summary belongs only to tube runs and retains its distinct radii', () => {
  const tube = { position_error: 0.001, velocity_error: 0.02, feedback_acceleration: 0.3 };
  assert.deepEqual(tubeBounds({ request: { controller: 'tube' }, simulation: { tube } }), tube);
  assert.equal(tubeBounds({ request: { controller: 'nominal' }, simulation: { tube } }), null);
});
test('malformed optional diagnostics never become displayed assurance', () => {
  assert.equal(tubeBounds(null), null);
  assert.equal(
    tubeBounds({
      request: { controller: 'tube' },
      simulation: { tube: { position_error: Infinity } },
    }),
    null,
  );
});
