import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/shape.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const shape = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);
const {
  alignRectangle,
  dominantRotation,
  evenHeights,
  exposedRegions,
  fromStructure,
  median,
  outlineToRectangles,
  rectangles,
  subtract,
  toStructure,
} = shape;

const ALL = ['front', 'right', 'back', 'left', 'roof'];
/** A block from its min and max corners, like the planner's tests. */
const block = (id, [x0, y0, z0], [x1, y1, z1]) => ({
  id,
  x: (x0 + x1) / 2,
  y: (y0 + y1) / 2,
  width: x1 - x0,
  depth: y1 - y0,
  base: z0,
  height: z1 - z0,
  faces: ALL,
});
const area = (regions) => regions.reduce((sum, r) => sum + (r.s1 - r.s0) * (r.t1 - r.t0), 0);
const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≉ ${b}`);
const ground = { longitude: 11.5, latitude: 48.1, height: 520 };

test('faces inside the structure are left out, as the planner does', () => {
  // The same tower on a podium as `planner::inspection::structure` tests.
  const blocks = [block('p', [-12, -12, 0], [12, 12, 6]), block('t', [-5, -5, 0], [5, 5, 24])];
  assert.deepEqual(exposedRegions(blocks, 1, 'front'), [{ s0: 0, s1: 10, t0: 6, t1: 24 }]);
  const roof = exposedRegions(blocks, 0, 'roof');
  near(area(roof), 24 * 24 - 10 * 10);
  assert.ok(roof.length <= 4);
  assert.deepEqual(exposedRegions(blocks, 0, 'right'), [{ s0: 0, s1: 24, t0: 0, t1: 6 }]);
  const pair = [block('a', [0, 0, 0], [10, 10, 8]), block('b', [10, 0, 0], [20, 10, 15])];
  assert.deepEqual(exposedRegions(pair, 0, 'right'), []);
  assert.deepEqual(exposedRegions(pair, 1, 'left'), [{ s0: 0, s1: 10, t0: 8, t1: 15 }]);
});

test('outlines become rectangles: exact for right angles, steps for slants', () => {
  // An L: 20 × 10 with a 10 × 10 wing.
  const l = rectangles([
    [0, 0],
    [20, 0],
    [20, 20],
    [10, 20],
    [10, 10],
    [0, 10],
  ]);
  assert.equal(l.length, 2);
  near(
    l.reduce((sum, r) => sum + r.width * r.depth, 0),
    300,
  );
  // A courtyard building becomes four rectangles around the hole.
  const ring = rectangles([
    [0, 0],
    [30, 0],
    [30, 30],
    [0, 30],
    [0, 0],
    [10, 10],
    [10, 20],
    [20, 20],
    [20, 10],
    [10, 10],
  ]);
  near(
    ring.reduce((sum, r) => sum + r.width * r.depth, 0),
    900 - 100,
  );
  // A triangle still gives something to work with.
  assert.ok(
    rectangles([
      [0, 0],
      [20, 0],
      [0, 20],
    ]).length >= 1,
  );
});

test('the main direction of an outline is found modulo 90°', () => {
  const turn = (deg) => {
    const c = Math.cos((deg * Math.PI) / 180),
      s = Math.sin((deg * Math.PI) / 180);
    return [
      [0, 0],
      [20, 0],
      [20, 10],
      [0, 10],
    ].map(([x, y]) => [c * x - s * y, s * x + c * y]);
  };
  near(dominantRotation(turn(0)), 0);
  near(dominantRotation(turn(30)), 30, 1e-9);
  near(dominantRotation(turn(120)), 30, 1e-9);
  near(dominantRotation(turn(-20)), -20, 1e-9);
});

test('structure coordinates round-trip and traced rectangles line up with the axes', () => {
  const structure = { center: ground, rotation: 30, blocks: [] };
  const point = fromStructure(structure, 12, -5);
  const [x, y] = toStructure(structure, point);
  near(x, 12, 1e-6);
  near(y, -5, 1e-6);
  const turned = alignRectangle(structure, point, 20, 8, 120);
  assert.deepEqual([turned.width, turned.depth], [8, 20]);
  const straight = alignRectangle(structure, point, 20, 8, 25);
  assert.deepEqual([straight.width, straight.depth], [20, 8]);
  near(straight.x, 12, 1e-6);
});

test('a new outline makes a frame centred on it and turned to it', () => {
  const structure = { center: ground, rotation: 0, blocks: [] };
  const corner = (x, y) => fromStructure(structure, x, y);
  const outline = [corner(100, 50), corner(130, 50), corner(130, 60), corner(100, 60)];
  const made = outlineToRectangles(outline, ground, null, 32);
  assert.equal(made.center.height, ground.height);
  near(made.rotation, 0, 1e-6);
  assert.equal(made.rectangles.length, 1);
  near(made.rectangles[0].x, 0, 0.3);
  near(made.rectangles[0].width, 30, 0.6);
  const [east] = toStructure(structure, made.center);
  near(east, 115, 0.5);
  // With no room left there is nothing to add.
  assert.equal(outlineToRectangles(outline, ground, null, 0).rectangles.length, 0);
});

test('cutting splits a block into the pieces around the cut', () => {
  const box = block('a', [0, 0, 0], [30, 10, 12]);
  const all = { min: [10, -5, -1], max: [20, 15, 100] };
  const pieces = subtract(box, all);
  assert.equal(pieces.length, 2);
  near(
    pieces.reduce((sum, p) => sum + p.width * p.depth * p.height, 0),
    20 * 10 * 12,
  );
  assert.ok(pieces.every((p) => p.faces.length === 5));
  // A notch in one corner leaves two pieces; a miss leaves the block itself.
  assert.equal(subtract(box, { min: [25, 5, -1], max: [40, 20, 100] }).length, 2);
  assert.deepEqual(subtract(box, { min: [50, 50, -1], max: [60, 60, 100] }), [box]);
  assert.deepEqual(subtract(box, { min: [-1, -1, -1], max: [40, 20, 100] }), []);
});

test('heights are evened out and sampled robustly', () => {
  assert.deepEqual(evenHeights([12, 12.8, 30, 31, 11.9]), [12.8, 12.8, 31, 31, 12.8]);
  assert.equal(median([3, 100, 4, Number.NaN, 5]), 4.5);
  assert.equal(median([]), null);
});

test('looked-up outlines are simplified: slivers dropped, at most twelve blocks', () => {
  // A 40 × 20 hall with a round end: many thin steps at a fine grid.
  const hall = [
    [-20, -10],
    [20, -10],
  ];
  for (let k = 0; k <= 16; k++) {
    const a = -Math.PI / 2 + (k * Math.PI) / 16;
    hall.push([20 + 10 * Math.cos(a), 10 * Math.sin(a)]);
  }
  hall.push([20, 10], [-20, 10]);
  const fine = rectangles(hall, 0.5);
  const simple = shape.simpleRectangles(hall, 32);
  assert.ok(fine.length > simple.length);
  assert.ok(simple.length <= shape.OUTLINE_BLOCKS);
  assert.ok(
    simple.every((r) => Math.min(r.width, r.depth) >= 2.5),
    JSON.stringify(simple),
  );
  const area = simple.reduce((sum, r) => sum + r.width * r.depth, 0);
  assert.ok(area > 0.9 * (800 + Math.PI * 50), `covers the hall: ${area}`);
  assert.equal(shape.simpleRectangles(hall, 1).length, 1, 'no room: the bounding rectangle');
  assert.deepEqual(shape.simpleRectangles(hall, 0), []);
});

test('a block is split where its measured roof height changes', () => {
  // A 60 m hall, 20 m deep: a 99 m tower over its first 12 m, 41 m roof beyond.
  const slices = shape.sliceRectangle({ x: 0, y: 0, width: 60, depth: 20 });
  assert.equal(slices.along, 'x');
  assert.equal(slices.count, 15);
  assert.equal(slices.points.length, 45);
  const heights = slices.points.map(([x], i) =>
    i === 20 ? null : x < -18 ? 99 + (i % 3) : 41 + (i % 2),
  );
  const parts = shape.splitByHeight(slices, heights);
  assert.equal(parts.length, 2);
  near(parts[0].rectangle.width, 12);
  near(parts[0].rectangle.x, -24);
  near(parts[1].rectangle.width, 48);
  assert.equal(parts[0].height, 100);
  near(parts[1].height, 41.5, 0.5);
  // Nothing measured keeps the block whole, with no height.
  const blank = shape.splitByHeight(
    slices,
    slices.points.map(() => null),
  );
  assert.equal(blank.length, 1);
  assert.equal(blank[0].height, null);
  near(blank[0].rectangle.width, 60);
});

test('short height changes are folded into their neighbours', () => {
  // A 60 m pitched roof: noisy samples, a chimney over one slice.
  const slices = shape.sliceRectangle({ x: 0, y: 0, width: 60, depth: 12 });
  const heights = slices.points.map(([x], i) =>
    Math.abs(x - 10) < 2 ? 30 : 18 + ((i * 7) % 5) * 0.9,
  );
  const parts = shape.splitByHeight(slices, heights);
  assert.equal(parts.length, 1);
  near(parts[0].rectangle.width, 60);
  assert.ok(parts[0].height > 17 && parts[0].height < 23);
});
