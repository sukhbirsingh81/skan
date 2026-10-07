/**
 * The structure as blocks: pure 2.5D geometry for the Shape step.
 *
 * A structure has an origin on the ground (`center`) and one rotation. Every
 * block is an axis-aligned box in that frame: x along the width axis, y along
 * the depth axis, z up from the ground. Blocks may touch, overlap or stand on
 * each other; the parts of a face inside another block are not photographed.
 * This mirrors the planner (`planner::inspection::structure`), so the map, the
 * photo estimate and the plan agree.
 */
import { fromLocal, radians, toLocal } from './geo';
import type { LatLon } from './geo';
import type { Vec3 } from './types';

export type Face = 'front' | 'right' | 'back' | 'left' | 'roof';
export const SIDES: Face[] = ['front', 'right', 'back', 'left'];
export const ALL_FACES: Face[] = [...SIDES, 'roof'];

export interface GeoPoint {
  longitude: number;
  latitude: number;
  height: number;
}

export interface Block {
  id: string;
  /** Footprint centre in the structure frame, metres. */
  x: number;
  y: number;
  width: number;
  depth: number;
  /** Height of the bottom above the ground. */
  base: number;
  height: number;
  /** Faces to photograph. */
  faces: Face[];
}

export interface Structure {
  /** Frame origin; its height is the ground height. */
  center: GeoPoint;
  /** Degrees counter-clockwise from east to the width axis. */
  rotation: number;
  blocks: Block[];
}

/** Matches the planner's limits. */
export const BLOCK_LIMITS = {
  size: { min: 1, max: 150 },
  height: { min: 1, max: 120 },
  base: { min: 0, max: 119 },
  top: 120,
  offset: 200,
  count: 32,
} as const;

/** Another block covers a face when it reaches this far beyond it, in metres. */
const TOUCH = 0.05;
/** Uncovered strips narrower than this are ignored, in metres. */
const MIN_REGION = 0.3;
const SAME = 1e-6;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Wraps an angle in degrees to (−180, 180]. */
export function wrapDegrees(angle: number): number {
  const wrapped = ((((angle + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

/** Structure-frame x and y of a map point. */
export function toStructure(structure: Structure, point: LatLon): [number, number] {
  const [east, north] = toLocal(structure.center, point);
  const c = Math.cos(radians(structure.rotation)),
    s = Math.sin(radians(structure.rotation));
  return [c * east + s * north, -s * east + c * north];
}

/** East and north metres of a structure-frame vector. */
export function rotateToEnu(rotation: number, x: number, y: number): [number, number] {
  const c = Math.cos(radians(rotation)),
    s = Math.sin(radians(rotation));
  return [c * x - s * y, s * x + c * y];
}

/** Structure-frame vector of an east and north offset. */
export function rotateFromEnu(rotation: number, east: number, north: number): [number, number] {
  return rotateToEnu(-rotation, east, north);
}

/** The map point at structure-frame x and y. */
export function fromStructure(structure: Structure, x: number, y: number): LatLon {
  const [east, north] = rotateToEnu(structure.rotation, x, y);
  return fromLocal(structure.center, east, north);
}

/** Structure-frame corners of a block's footprint, counter-clockwise from the front-left. */
export function footprint(block: Block): [number, number][] {
  const hw = block.width / 2,
    hd = block.depth / 2;
  return [
    [block.x - hw, block.y - hd],
    [block.x + hw, block.y - hd],
    [block.x + hw, block.y + hd],
    [block.x - hw, block.y + hd],
  ];
}

interface Bounds {
  min: Vec3;
  max: Vec3;
}

function bounds(block: Block): Bounds {
  return {
    min: [block.x - block.width / 2, block.y - block.depth / 2, block.base],
    max: [block.x + block.width / 2, block.y + block.depth / 2, block.base + block.height],
  };
}

/** One face in the structure frame: an origin corner, in-plane axes and size. */
export interface FacePlane {
  origin: Vec3;
  u: Vec3;
  v: Vec3;
  width: number;
  height: number;
  normal: Vec3;
}

/** Same corner and axes as the planner, so regions match its viewpoints. */
export function facePlane(block: Block, face: Face): FacePlane {
  const {
    min: [x0, y0, z0],
    max: [x1, y1, z1],
  } = bounds(block);
  const w = x1 - x0,
    d = y1 - y0,
    h = z1 - z0;
  switch (face) {
    case 'front':
      return {
        origin: [x0, y0, z0],
        u: [1, 0, 0],
        v: [0, 0, 1],
        width: w,
        height: h,
        normal: [0, -1, 0],
      };
    case 'right':
      return {
        origin: [x1, y0, z0],
        u: [0, 1, 0],
        v: [0, 0, 1],
        width: d,
        height: h,
        normal: [1, 0, 0],
      };
    case 'back':
      return {
        origin: [x1, y1, z0],
        u: [-1, 0, 0],
        v: [0, 0, 1],
        width: w,
        height: h,
        normal: [0, 1, 0],
      };
    case 'left':
      return {
        origin: [x0, y1, z0],
        u: [0, -1, 0],
        v: [0, 0, 1],
        width: d,
        height: h,
        normal: [-1, 0, 0],
      };
    case 'roof':
      return {
        origin: [x0, y0, z1],
        u: [1, 0, 0],
        v: [0, 1, 0],
        width: w,
        height: d,
        normal: [0, 0, 1],
      };
  }
}

/** A rectangle of a face: `s` along u and `t` along v, in metres. */
export interface Region {
  s0: number;
  s1: number;
  t0: number;
  t1: number;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function covers(blocks: Block[], index: number, plane: FacePlane): Region[] {
  const axis = plane.normal.findIndex((n) => n !== 0);
  const probe = plane.origin[axis] + plane.normal[axis] * TOUCH;
  const result: Region[] = [];
  blocks.forEach((other, j) => {
    if (j === index) return;
    const { min, max } = bounds(other);
    if (!(min[axis] < probe && probe < max[axis])) return;
    const coordinates = (point: Vec3): [number, number] => {
      const d: Vec3 = [
        point[0] - plane.origin[0],
        point[1] - plane.origin[1],
        point[2] - plane.origin[2],
      ];
      return [dot(d, plane.u), dot(d, plane.v)];
    };
    const [sa, ta] = coordinates(min);
    const [sb, tb] = coordinates(max);
    const region = {
      s0: Math.max(Math.min(sa, sb), 0),
      s1: Math.min(Math.max(sa, sb), plane.width),
      t0: Math.max(Math.min(ta, tb), 0),
      t1: Math.min(Math.max(ta, tb), plane.height),
    };
    if (region.s0 < region.s1 && region.t0 < region.t1) result.push(region);
  });
  return result;
}

const covered = (regions: Region[], s: number, t: number) =>
  regions.some((c) => c.s0 < s && s < c.s1 && c.t0 < t && t < c.t1);

function edges(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.filter((value, i) => i === 0 || value - sorted[i - 1] >= SAME);
}

/** The parts of a face outside every other block, as rectangles (as the planner splits them). */
export function exposedRegions(blocks: Block[], index: number, face: Face): Region[] {
  const plane = facePlane(blocks[index], face);
  const cover = covers(blocks, index, plane);
  if (!cover.length) return [{ s0: 0, s1: plane.width, t0: 0, t1: plane.height }];
  const sEdges = edges([0, plane.width, ...cover.flatMap((c) => [c.s0, c.s1])]);
  const tEdges = edges([0, plane.height, ...cover.flatMap((c) => [c.t0, c.t1])]);
  const regions: Region[] = [];
  for (let i = 0; i + 1 < sEdges.length; i++) {
    const s0 = sEdges[i],
      s1 = sEdges[i + 1];
    const s = (s0 + s1) / 2;
    const runs: [number, number][] = [];
    for (let k = 0; k + 1 < tEdges.length; k++) {
      if (covered(cover, s, (tEdges[k] + tEdges[k + 1]) / 2)) continue;
      const run = runs.at(-1);
      if (run && Math.abs(run[1] - tEdges[k]) < SAME) run[1] = tEdges[k + 1];
      else runs.push([tEdges[k], tEdges[k + 1]]);
    }
    for (const [t0, t1] of runs) {
      const open = regions.find(
        (r) =>
          Math.abs(r.s1 - s0) < SAME && Math.abs(r.t0 - t0) < SAME && Math.abs(r.t1 - t1) < SAME,
      );
      if (open) open.s1 = s1;
      else regions.push({ s0, s1, t0, t1 });
    }
  }
  return regions.filter((r) => r.s1 - r.s0 >= MIN_REGION && r.t1 - r.t0 >= MIN_REGION);
}

/** Structure-frame corners of a face region, counter-clockwise seen from outside. */
export function regionCorners(block: Block, face: Face, region: Region): Vec3[] {
  const plane = facePlane(block, face);
  const at = (s: number, t: number): Vec3 => [
    plane.origin[0] + plane.u[0] * s + plane.v[0] * t,
    plane.origin[1] + plane.u[1] * s + plane.v[1] * t,
    plane.origin[2] + plane.u[2] * s + plane.v[2] * t,
  ];
  return [
    at(region.s0, region.t0),
    at(region.s1, region.t0),
    at(region.s1, region.t1),
    at(region.s0, region.t1),
  ];
}

/** Whether any part of a face is on the outside of the structure. */
export function isExposed(blocks: Block[], index: number, face: Face): boolean {
  return exposedRegions(blocks, index, face).length > 0;
}

/** Keeps a block inside the planner's limits. */
export function clampBlock(block: Block): Block {
  const size = BLOCK_LIMITS.size;
  // Keep the height and lower the block under the ceiling if it has to give.
  const height = clamp(
    Number.isFinite(block.height) ? block.height : BLOCK_LIMITS.height.min,
    BLOCK_LIMITS.height.min,
    BLOCK_LIMITS.height.max,
  );
  const base = clamp(
    Number.isFinite(block.base) ? block.base : 0,
    0,
    Math.min(BLOCK_LIMITS.base.max, BLOCK_LIMITS.top - height),
  );
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    ...block,
    x: round(clamp(block.x, -BLOCK_LIMITS.offset, BLOCK_LIMITS.offset)),
    y: round(clamp(block.y, -BLOCK_LIMITS.offset, BLOCK_LIMITS.offset)),
    width: round(clamp(block.width, size.min, size.max)),
    depth: round(clamp(block.depth, size.min, size.max)),
    base: round(base),
    height: round(height),
    faces: ALL_FACES.filter((face) => block.faces.includes(face)),
  };
}

/** The boxes left of `block` after removing `cutter` (same frame), at most six. */
export function subtract(block: Block, cutter: Bounds): Omit<Block, 'id'>[] {
  const a = bounds(block);
  const overlaps = [0, 1, 2].every((i) => a.min[i] < cutter.max[i] && cutter.min[i] < a.max[i]);
  if (!overlaps) return [block];
  const pieces: Bounds[] = [];
  const lo: Vec3 = [...a.min],
    hi: Vec3 = [...a.max];
  // Peel slabs off along x, then y, then z; what remains is inside the cutter.
  for (const axis of [0, 1, 2]) {
    if (cutter.min[axis] > lo[axis]) {
      const max: Vec3 = [...hi];
      max[axis] = cutter.min[axis];
      pieces.push({ min: [...lo], max });
      lo[axis] = cutter.min[axis];
    }
    if (cutter.max[axis] < hi[axis]) {
      const min: Vec3 = [...lo];
      min[axis] = cutter.max[axis];
      pieces.push({ min, max: [...hi] });
      hi[axis] = cutter.max[axis];
    }
  }
  return pieces
    .filter(
      (p) =>
        p.max[0] - p.min[0] >= BLOCK_LIMITS.size.min &&
        p.max[1] - p.min[1] >= BLOCK_LIMITS.size.min &&
        p.max[2] - p.min[2] >= BLOCK_LIMITS.height.min,
    )
    .map((p) => ({
      x: (p.min[0] + p.max[0]) / 2,
      y: (p.min[1] + p.max[1]) / 2,
      width: p.max[0] - p.min[0],
      depth: p.max[1] - p.min[1],
      base: p.min[2],
      height: p.max[2] - p.min[2],
      faces: [...block.faces],
    }));
}

/** A footprint rectangle in the structure frame, from three traced points. */
export interface Rectangle {
  x: number;
  y: number;
  width: number;
  depth: number;
}

/**
 * Lines a traced rectangle up with the structure axes: it keeps its centre and
 * area, and swaps width and depth when it was traced about 90° turned.
 */
export function alignRectangle(
  structure: Structure,
  center: LatLon,
  width: number,
  depth: number,
  rotation: number,
): Rectangle {
  const [x, y] = toStructure(structure, center);
  const turn = Math.abs(wrapDegrees(rotation - structure.rotation));
  const swapped = turn > 45 && turn < 135;
  return { x, y, width: swapped ? depth : width, depth: swapped ? width : depth };
}

/**
 * The main direction of an outline, in degrees from east, modulo 90°: edges vote
 * with their length for their angle on a four-fold circle.
 */
export function dominantRotation(points: [number, number][]): number {
  let sx = 0,
    sy = 0;
  points.forEach(([x0, y0], i) => {
    const [x1, y1] = points[(i + 1) % points.length];
    const length = Math.hypot(x1 - x0, y1 - y0);
    const angle = Math.atan2(y1 - y0, x1 - x0);
    sx += length * Math.cos(4 * angle);
    sy += length * Math.sin(4 * angle);
  });
  const angle = (Math.atan2(sy, sx) / 4) * (180 / Math.PI);
  return Math.abs(angle) < 1e-9 ? 0 : angle;
}

function intervals(points: [number, number][], x: number): [number, number][] {
  const ys: number[] = [];
  points.forEach(([x0, y0], i) => {
    const [x1, y1] = points[(i + 1) % points.length];
    if (x0 <= x !== x1 <= x) ys.push(y0 + ((x - x0) / (x1 - x0)) * (y1 - y0));
  });
  ys.sort((a, b) => a - b);
  const result: [number, number][] = [];
  for (let i = 0; i + 1 < ys.length; i += 2) result.push([ys[i], ys[i + 1]]);
  return result;
}

/**
 * Covers a polygon (structure-frame points) with axis-aligned rectangles: strips
 * between the vertex x positions, the polygon's y extent at each strip's middle,
 * equal neighbouring strips merged. Right-angled outlines are covered exactly;
 * slanted walls become steps. Vertices snap to `grid` metres first so small
 * jogs do not turn into slivers.
 */
export function rectangles(points: [number, number][], grid = 0.5): Rectangle[] {
  const snap = (value: number) => Math.round(value / grid) * grid;
  const snapped = points.map(([x, y]) => [snap(x), snap(y)] as [number, number]);
  const xs = edges(snapped.map(([x]) => x));
  const strips: { x0: number; x1: number; spans: [number, number][] }[] = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const spans = intervals(snapped, (xs[i] + xs[i + 1]) / 2).map(
      ([a, b]) => [snap(a), snap(b)] as [number, number],
    );
    const previous = strips.at(-1);
    const same =
      previous &&
      previous.x1 === xs[i] &&
      previous.spans.length === spans.length &&
      previous.spans.every(
        ([a, b], k) => Math.abs(a - spans[k][0]) < SAME && Math.abs(b - spans[k][1]) < SAME,
      );
    if (same) previous.x1 = xs[i + 1];
    else strips.push({ x0: xs[i], x1: xs[i + 1], spans });
  }
  return strips.flatMap(({ x0, x1, spans }) =>
    spans
      .filter(([a, b]) => b - a >= BLOCK_LIMITS.size.min && x1 - x0 >= BLOCK_LIMITS.size.min)
      .map(([a, b]) => ({ x: (x0 + x1) / 2, y: (a + b) / 2, width: x1 - x0, depth: b - a })),
  );
}

/** The smallest rectangle around the points in the given frame. */
export function boundingRectangle(points: [number, number][]): Rectangle {
  const xs = points.map(([x]) => x),
    ys = points.map(([, y]) => y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, width: x1 - x0, depth: y1 - y0 };
}

/**
 * Turns an outline into footprint rectangles for a structure. Without a structure,
 * a new frame is made at the outline's centre, turned to the outline's main
 * direction. Outlines that would need more than `room` rectangles fall back to
 * their bounding rectangle.
 */
export function outlineToRectangles(
  outline: LatLon[],
  ground: GeoPoint,
  structure: Structure | null,
  room: number,
): { center: GeoPoint; rotation: number; rectangles: Rectangle[] } {
  const origin = structure?.center ?? ground;
  const enu = outline.map((point) => toLocal(origin, point));
  const rotation = structure ? structure.rotation : dominantRotation(enu);
  let center = origin;
  let local = enu.map(([e, n]) => rotateFromEnu(rotation, e, n));
  if (!structure) {
    // Centre the new frame on the outline, on the ground.
    const box = boundingRectangle(local);
    const [east, north] = rotateToEnu(rotation, box.x, box.y);
    center = { ...fromLocal(ground, east, north), height: ground.height };
    local = local.map(([x, y]) => [x - box.x, y - box.y]);
  }
  return { center, rotation, rectangles: simpleRectangles(local, room) };
}

/** Most blocks made from one outline; more would be hard to edit by hand. */
export const OUTLINE_BLOCKS = 12;
/** Rectangles thinner than this are slivers of curved or slanted walls, in metres. */
const SLIVER = 2.5;

/** Area of a polygon (shoelace formula). */
export function polygonArea(points: [number, number][]): number {
  let sum = 0;
  points.forEach(([x0, y0], i) => {
    const [x1, y1] = points[(i + 1) % points.length];
    sum += x0 * y1 - x1 * y0;
  });
  return Math.abs(sum) / 2;
}

/**
 * A simple cover of an outline for editing: snapped to a 1, 2 or 4 m grid,
 * without slivers that add little area, in at most `OUTLINE_BLOCKS` rectangles.
 * The grid that covers the most of the outline wins; within 3% of the best,
 * fewer rectangles win. Falls back to the bounding rectangle.
 */
export function simpleRectangles(points: [number, number][], room: number): Rectangle[] {
  const limit = Math.min(room, OUTLINE_BLOCKS);
  if (limit <= 0) return [];
  const outline = polygonArea(points) || 1;
  const candidates = [1, 2, 4]
    .map((grid) => {
      const found = rectangles(points, grid);
      const total = found.reduce((sum, r) => sum + r.width * r.depth, 0);
      const kept = found.filter(
        (r) => Math.min(r.width, r.depth) >= SLIVER || r.width * r.depth >= 0.05 * total,
      );
      const area = kept.reduce((sum, r) => sum + r.width * r.depth, 0);
      return { kept, score: Math.min(area, outline) / outline };
    })
    .filter(({ kept }) => kept.length > 0 && kept.length <= limit);
  if (!candidates.length) return [boundingRectangle(points)];
  const best = Math.max(...candidates.map(({ score }) => score));
  return candidates
    .filter(({ score }) => score >= best - 0.03)
    .sort((a, b) => a.kept.length - b.kept.length)[0].kept;
}

/**
 * Gives blocks whose heights differ by less than `tolerance` metres the same
 * height (the tallest of the group), so measuring noise does not leave thin
 * strips of shared walls to photograph.
 */
export function evenHeights(heights: number[], tolerance = 1.5): number[] {
  const order = heights.map((h, i) => [h, i] as [number, number]).sort((a, b) => a[0] - b[0]);
  const result = [...heights];
  let group: [number, number][] = [];
  const flush = () => {
    const top = Math.max(...group.map(([h]) => h));
    for (const [, i] of group) result[i] = top;
    group = [];
  };
  for (const entry of order) {
    if (group.length && entry[0] - group[0][0] > tolerance) flush();
    group.push(entry);
  }
  if (group.length) flush();
  return result;
}

/** A rectangle cut into slices across its longer side, with roof sample points in each slice. */
export interface Slices {
  rectangle: Rectangle;
  /** The axis the slices run along. */
  along: 'x' | 'y';
  count: number;
  /** Three points across the middle of each slice, slice after slice. */
  points: [number, number][];
}

/** Slices of about `step` metres along a rectangle's longer side, three samples across each. */
export function sliceRectangle(rectangle: Rectangle, step = 4): Slices {
  const along = rectangle.width >= rectangle.depth ? 'x' : 'y';
  const length = along === 'x' ? rectangle.width : rectangle.depth;
  const across = along === 'x' ? rectangle.depth : rectangle.width;
  const count = Math.max(1, Math.round(length / step));
  const points: [number, number][] = [];
  for (let k = 0; k < count; k++) {
    const a = -length / 2 + ((k + 0.5) * length) / count;
    for (const f of [-0.25, 0, 0.25]) {
      const b = f * across;
      points.push(
        along === 'x' ? [rectangle.x + a, rectangle.y + b] : [rectangle.x + b, rectangle.y + a],
      );
    }
  }
  return { rectangle, along, count, points };
}

/**
 * Splits a sliced rectangle where its measured roof height changes by more than
 * `tolerance` metres, so a tower and the hall it stands on become separate
 * blocks. `heights` are the sampled roof heights above the ground, three per
 * slice in the order of `points`; null where nothing was measured.
 */
export function splitByHeight(
  slices: Slices,
  heights: (number | null)[],
  tolerance = 4,
  shortest = 8,
): { rectangle: Rectangle; height: number | null }[] {
  const { rectangle, along, count } = slices;
  const length = along === 'x' ? rectangle.width : rectangle.depth;
  const size = length / count;
  type Group = { first: number; last: number; heights: number[] };
  const level = (group: Group) => median(group.heights);
  // Consecutive slices whose heights stay within the tolerance form a group.
  let groups: Group[] = [];
  for (let k = 0; k < count; k++) {
    const measured = heights.slice(3 * k, 3 * k + 3).filter((h): h is number => h !== null);
    const height = median(measured);
    const group = groups.at(-1);
    const current = group ? level(group) : null;
    if (group && (height === null || current === null || Math.abs(height - current) <= tolerance)) {
      group.last = k;
      group.heights.push(...measured);
    } else groups.push({ first: k, last: k, heights: measured });
  }
  const span = (group: Group) => (group.last - group.first + 1) * size;
  const join = (a: Group, b: Group): Group => ({
    first: Math.min(a.first, b.first),
    last: Math.max(a.last, b.last),
    heights: [...a.heights, ...b.heights],
  });
  // Short groups are chimneys, domes or noise: fold each into its closer neighbour.
  for (;;) {
    const i = groups.findIndex((group) => span(group) < shortest);
    if (i < 0 || groups.length === 1) break;
    const here = level(groups[i]) ?? 0;
    const gap = (j: number) =>
      j < 0 || j >= groups.length ? Infinity : Math.abs((level(groups[j]) ?? here) - here);
    const j = gap(i - 1) <= gap(i + 1) ? i - 1 : i + 1;
    const [lo, hi] = [Math.min(i, j), Math.max(i, j)];
    groups.splice(lo, 2, join(groups[lo], groups[hi]));
  }
  // Neighbours that ended up at the same level become one again.
  groups = groups.reduce<Group[]>((merged, group) => {
    const previous = merged.at(-1);
    const a = previous ? level(previous) : null,
      b = level(group);
    if (previous && (a === null || b === null || Math.abs(a - b) <= tolerance))
      merged[merged.length - 1] = join(previous, group);
    else merged.push(group);
    return merged;
  }, []);
  const start = (along === 'x' ? rectangle.x : rectangle.y) - length / 2;
  return groups.map((group) => {
    const from = start + group.first * size,
      to = start + (group.last + 1) * size;
    const part =
      along === 'x'
        ? { ...rectangle, x: (from + to) / 2, width: to - from }
        : { ...rectangle, y: (from + to) / 2, depth: to - from };
    return { rectangle: part, height: level(group) };
  });
}

/** The middle value; robust against a sample that hits a chimney or misses the roof. */
export function median(values: number[]): number | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The structure-frame extent of all blocks. */
export function extent(structure: Structure): Bounds | null {
  if (!structure.blocks.length) return null;
  const all = structure.blocks.map(bounds);
  return {
    min: [0, 1, 2].map((i) => Math.min(...all.map((b) => b.min[i]))) as Vec3,
    max: [0, 1, 2].map((i) => Math.max(...all.map((b) => b.max[i]))) as Vec3,
  };
}

export function blockBounds(block: Block): Bounds {
  return bounds(block);
}
