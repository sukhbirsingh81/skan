/**
 * Planar polygon helpers for building reconstruction: orientation, point tests,
 * simplification, convex clipping and triangulation of polygons with holes.
 * Points are `[x, y]` metres in a local frame.
 */
export type P2 = [number, number];

/** Twice the signed area: positive when counter-clockwise. */
export function signedArea(ring: P2[]): number {
  let sum = 0;
  ring.forEach(([x0, y0], i) => {
    const [x1, y1] = ring[(i + 1) % ring.length];
    sum += x0 * y1 - x1 * y0;
  });
  return sum / 2;
}

export function orient(ring: P2[], counterClockwise: boolean): P2[] {
  return signedArea(ring) > 0 === counterClockwise ? ring : [...ring].reverse();
}

/** Whether a point lies inside a ring (even-odd rule). */
export function contains(ring: P2[], [x, y]: P2): boolean {
  let inside = false;
  ring.forEach(([x0, y0], i) => {
    const [x1, y1] = ring[(i + 1) % ring.length];
    if (y0 > y !== y1 > y && x < x0 + ((y - y0) * (x1 - x0)) / (y1 - y0)) inside = !inside;
  });
  return inside;
}

/** Distance from a point to a segment. */
export function segmentDistance([x, y]: P2, [x0, y0]: P2, [x1, y1]: P2): number {
  const dx = x1 - x0,
    dy = y1 - y0;
  const length = dx * dx + dy * dy;
  const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / length));
  return Math.hypot(x0 + t * dx - x, y0 + t * dy - y);
}

/** Distance from a point to the nearest edge of a ring. */
export function ringDistance(ring: P2[], point: P2): number {
  let best = Infinity;
  ring.forEach((a, i) => {
    best = Math.min(best, segmentDistance(point, a, ring[(i + 1) % ring.length]));
  });
  return best;
}

/** Whether a point is inside a polygon with holes, or within `tolerance` of its outline. */
export function covers(outer: P2[], holes: P2[][], point: P2, tolerance = 0): boolean {
  if (tolerance > 0 && ringDistance(outer, point) <= tolerance) return true;
  return contains(outer, point) && !holes.some((hole) => contains(hole, point));
}

/** The area centroid of a ring. */
export function centroid(ring: P2[]): P2 {
  let cx = 0,
    cy = 0,
    twice = 0;
  ring.forEach(([x0, y0], i) => {
    const [x1, y1] = ring[(i + 1) % ring.length];
    const cross = x0 * y1 - x1 * y0;
    twice += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  });
  if (Math.abs(twice) < 1e-12) {
    const n = ring.length || 1;
    return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
  }
  return [cx / (3 * twice), cy / (3 * twice)];
}

function douglasPeucker(points: P2[], tolerance: number): P2[] {
  if (points.length <= 2) return points;
  const first = points[0],
    last = points[points.length - 1];
  let index = -1,
    worst = tolerance;
  for (let i = 1; i < points.length - 1; i++) {
    const d = segmentDistance(points[i], first, last);
    if (d > worst) {
      worst = d;
      index = i;
    }
  }
  if (index < 0) return [first, last];
  const left = douglasPeucker(points.slice(0, index + 1), tolerance);
  return [...left.slice(0, -1), ...douglasPeucker(points.slice(index), tolerance)];
}

/**
 * Simplifies a closed ring so every original corner stays within `tolerance`
 * metres of it: repeated corners go, and runs of nearly straight edges, such as
 * a curved wall traced in many short pieces, become fewer, longer walls.
 */
export function simplifyRing(ring: P2[], tolerance = 0.3): P2[] {
  const unique = ring.filter((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.05;
  });
  if (unique.length <= 3) return unique;
  // Split the ring at the corner farthest from the first, and simplify both halves.
  let far = 1;
  unique.forEach((p, i) => {
    const d = Math.hypot(p[0] - unique[0][0], p[1] - unique[0][1]);
    if (d > Math.hypot(unique[far][0] - unique[0][0], unique[far][1] - unique[0][1])) far = i;
  });
  const a = douglasPeucker(unique.slice(0, far + 1), tolerance);
  const b = douglasPeucker([...unique.slice(far), unique[0]], tolerance);
  const result = [...a.slice(0, -1), ...b.slice(0, -1)];
  return result.length >= 3 ? result : unique;
}

/** A linear constraint `a·x + b·y + c <= 0`. */
export type HalfPlane = [number, number, number];

/** Clips a convex polygon to a half-plane (Sutherland–Hodgman). */
export function clipConvex(polygon: P2[], [a, b, c]: HalfPlane): P2[] {
  const result: P2[] = [];
  const value = ([x, y]: P2) => a * x + b * y + c;
  polygon.forEach((p, i) => {
    const q = polygon[(i + 1) % polygon.length];
    const vp = value(p),
      vq = value(q);
    if (vp <= 0) result.push(p);
    if (vp < 0 !== vq < 0 && vp !== vq && !(vp === 0 || vq === 0)) {
      const t = vp / (vp - vq);
      result.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
    }
  });
  return result;
}

function cross(o: P2, a: P2, b: P2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function properlyIntersect(p1: P2, p2: P2, q1: P2, q2: P2): boolean {
  const d1 = cross(q1, q2, p1),
    d2 = cross(q1, q2, p2),
    d3 = cross(p1, p2, q1),
    d4 = cross(p1, p2, q2);
  return d1 * d2 < -1e-12 && d3 * d4 < -1e-12;
}

const same = (a: P2, b: P2) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

/** Joins each hole to the outer ring with a two-way cut, leaving one simple ring. */
function bridge(outer: P2[], holes: P2[][]): P2[] {
  let ring = [...outer];
  const edges = (): [P2, P2][] =>
    [ring, ...holes].flatMap((r) => r.map((p, i) => [p, r[(i + 1) % r.length]] as [P2, P2]));
  // Rightmost holes first, so later cuts can reach past earlier ones.
  const order = [...holes].sort(
    (a, b) => Math.max(...b.map((p) => p[0])) - Math.max(...a.map((p) => p[0])),
  );
  for (const hole of order) {
    const m = hole.reduce((best, p, i) => (p[0] > hole[best][0] ? i : best), 0);
    const from = hole[m];
    const all = edges();
    const candidates = ring
      .map((p, i) => ({ i, d: Math.hypot(p[0] - from[0], p[1] - from[1]) }))
      .sort((a, b) => a.d - b.d);
    const visible = candidates.find(
      ({ i }) =>
        !all.some(([a, b]) => {
          const to = ring[i];
          if (same(a, to) || same(b, to) || same(a, from) || same(b, from)) return false;
          return properlyIntersect(from, to, a, b);
        }),
    );
    const i = (visible ?? candidates[0]).i;
    const loop = [...hole.slice(m), ...hole.slice(0, m), from];
    ring = [...ring.slice(0, i + 1), ...loop, ...ring.slice(i)];
  }
  return ring;
}

function inTriangle(p: P2, a: P2, b: P2, c: P2): boolean {
  return cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
}

/**
 * Triangulates a polygon with holes by ear clipping. Returns the points (the
 * outer ring, then each hole's, as given) and counter-clockwise triangles that
 * index them.
 */
export function triangulate(
  outer: P2[],
  holes: P2[][] = [],
): { points: P2[]; triangles: [number, number, number][] } {
  const ccw = orient(outer, true);
  const cw = holes.filter((h) => h.length >= 3).map((h) => orient(h, false));
  const points = [ccw, ...cw].flat();
  const index = new Map<string, number>();
  points.forEach((p, i) => {
    const key = `${p[0]},${p[1]}`;
    if (!index.has(key)) index.set(key, i);
  });
  const ring = bridge(ccw, cw);
  let remaining = ring.map((p) => index.get(`${p[0]},${p[1]}`) as number);
  const triangles: [number, number, number][] = [];
  let guard = 0;
  while (remaining.length > 3 && guard++ < 10_000) {
    const n = remaining.length;
    let clipped = false;
    for (let k = 0; k < n; k++) {
      const [ia, ib, ic] = [remaining[(k + n - 1) % n], remaining[k], remaining[(k + 1) % n]];
      const [a, b, c] = [points[ia], points[ib], points[ic]];
      const turn = cross(a, b, c);
      if (Math.abs(turn) <= 1e-12) {
        // A flat corner encloses nothing: drop it without a triangle.
        remaining.splice(k, 1);
        clipped = true;
        break;
      }
      if (turn < 0) continue;
      const blocked = remaining.some((j) => {
        if (j === ia || j === ib || j === ic) return false;
        const p = points[j];
        if (same(p, a) || same(p, b) || same(p, c)) return false;
        return inTriangle(p, a, b, c);
      });
      if (blocked) continue;
      triangles.push([ia, ib, ic]);
      remaining.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Degenerate input: finish with a fan rather than loop forever.
      for (let k = 1; k + 1 < remaining.length; k++)
        if (cross(points[remaining[0]], points[remaining[k]], points[remaining[k + 1]]) > 1e-12)
          triangles.push([remaining[0], remaining[k], remaining[k + 1]]);
      remaining = [];
    }
  }
  if (remaining.length === 3) {
    const [ia, ib, ic] = remaining;
    if (cross(points[ia], points[ib], points[ic]) > 1e-12) triangles.push([ia, ib, ic]);
  }
  return { points, triangles };
}
