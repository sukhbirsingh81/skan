/**
 * Building reconstruction from OpenStreetMap, following the Simple 3D Buildings
 * scheme: each `building:part` (or the outline, when there are none) is its
 * footprint polygon extruded from `min_height` to `height` above the ground,
 * topped with a roof from `roof:shape`, `roof:height` and `roof:direction`.
 *
 * Everything is in one local east-north-up frame in metres. Its origin is the
 * ground point the operator marked, at that point's ellipsoid height, so
 * `base = ground + min_height` and `top = ground + height` for every part. The
 * operator can correct the ground and each part with offsets.
 *
 * The model is then split into surfaces: every wall, roof face and underside,
 * each with its vertices, triangles, outward normal, centre and area. Google's
 * photorealistic tiles are only drawn behind the model for checking; none of
 * their geometry is used here.
 */
import { fromLocal, toLocal } from './geo';
import {
  centroid,
  clipConvex,
  covers,
  orient,
  ringDistance,
  signedArea,
  simplifyRing,
  triangulate,
} from './polygon';
import type { HalfPlane, P2 } from './polygon';
import {
  boundingRectangle,
  dominantRotation,
  rotateFromEnu,
  rotateToEnu,
  simpleRectangles,
} from './shape';
import type { GeoPoint, Rectangle } from './shape';
import type { Vec3 } from './types';

export type { P2 };

/** Roof tags as the BFF returns them. */
export interface RoofTags {
  shape?: string | null;
  height?: number | null;
  levels?: number | null;
  angle?: number | null;
  direction?: number | null;
  orientation?: 'along' | 'across' | null;
}

/** A building or building part as the BFF returns it: outlines are `[longitude, latitude]`. */
export interface PartData {
  id: string;
  name?: string | null;
  part?: string;
  outline: [number, number][];
  holes?: [number, number][][];
  height?: number | null;
  min_height?: number | null;
  levels?: number | null;
  min_level?: number | null;
  roof?: RoofTags | null;
}

export interface BuildingData extends PartData {
  parts?: PartData[];
  parts_complete?: boolean;
  attribution?: string;
}

export type RoofShape = 'flat' | 'gabled' | 'hipped' | 'skillion' | 'pyramidal' | 'dome';
export const ROOF_SHAPES: RoofShape[] = [
  'flat',
  'gabled',
  'hipped',
  'skillion',
  'pyramidal',
  'dome',
];

/** OSM roof shapes drawn as the nearest supported one. */
const NEAREST: Record<string, RoofShape> = {
  'half-hipped': 'hipped',
  mansard: 'hipped',
  gambrel: 'gabled',
  saltbox: 'gabled',
  round: 'gabled',
  cone: 'pyramidal',
  onion: 'dome',
};

/**
 * Where a value came from: an OSM tag, levels, a typical pitch, a default, the
 * operator, or a measurement on the 3D map when OSM had no height at all.
 */
export type Source = 'osm' | 'levels' | 'estimate' | 'default' | 'edited' | 'map';

/** Metres per storey when only levels are mapped, as Simple 3D Buildings suggests. */
export const LEVEL_HEIGHT = 3;
/** Height of a part with no height and no levels mapped, in metres. */
export const DEFAULT_PART_HEIGHT = 10;
/** Pitch used for a sloped roof with no roof height mapped, in degrees. */
export const DEFAULT_PITCH = 30;
/** Corners closer than this to a straight line between their neighbours are dropped, in metres. */
export const SIMPLIFY_TOLERANCE = 0.3;
/** Smallest surface kept, in square metres. */
const MIN_AREA = 0.05;

export interface Part {
  /** The OSM element, such as `way/225984496`. */
  id: string;
  name: string | null;
  /** The `building:part` value, or `outline` when the building has no parts. */
  kind: string;
  /** Outer ring, counter-clockwise, metres east and north of the model origin. */
  footprint: P2[];
  /** Courtyards, clockwise. */
  holes: P2[][];
  /** Height of the underside above the ground, as mapped. */
  base: number;
  /** Height of the top, roof included, above the ground, as mapped. */
  height: number;
  roofHeight: number;
  roof: RoofShape;
  /** The OSM `roof:shape`, when it was mapped. */
  mapped: string | null;
  /** Compass degrees the roof slope faces, when mapped. */
  direction: number | null;
  orientation: 'along' | 'across' | null;
  sources: { base: Source; height: Source; roof: Source };
  /** Operator corrections in metres: `base` raises the whole part, `height` its top only. */
  offsets: { base: number; height: number };
  /** Why the part is not drawn, or null when it is. */
  hidden: string | null;
  /** How the roof was approximated, when it was. */
  note: string | null;
}

export interface BuildingModel {
  id: string;
  name: string | null;
  /** The ground point: the frame origin, at its ellipsoid height. */
  origin: GeoPoint;
  /** Operator correction to the ground height, in metres. */
  groundOffset: number;
  parts: Part[];
  /** The building outline, counter-clockwise, in the model frame. */
  outline: P2[];
  /** Whether the building had parts, or its outline is drawn whole. */
  fromOutline: boolean;
  /**
   * False when the parts could not be loaded. The outline's height is then the
   * tallest part's, such as a spire's, and says nothing about the rest.
   */
  partsComplete: boolean;
  attribution: string;
}

export type SurfaceKind = 'wall' | 'roof' | 'floor';

export interface Surface {
  /** `<part>|<kind>|<n>`, stable while the part keeps its shape. */
  id: string;
  part: string;
  kind: SurfaceKind;
  /** East, north and up metres from the model origin (the ground offset included). */
  vertices: Vec3[];
  /** Counter-clockwise seen from outside. */
  triangles: [number, number, number][];
  /** Boundary loops, as vertex indices. */
  outline: number[][];
  /** Unit normal pointing out of the building; the area-weighted mean on a curved surface. */
  normal: Vec3;
  /** Area-weighted centre. */
  center: Vec3;
  area: number;
  planar: boolean;
  /** False when the surface lies against or inside another part, so cannot be seen. */
  exposed: boolean;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** The part's heights with offsets applied: underside, eaves and top, above the ground. */
export function levels(part: Part): { base: number; eave: number; top: number; roof: number } {
  const base = part.base + part.offsets.base;
  const top = Math.max(base + 0.5, part.height + part.offsets.base + part.offsets.height);
  const roof = Math.min(Math.max(0, part.roofHeight), top - base);
  return { base, eave: top - roof, top, roof };
}

/** A frame along the roof ridge: `u` along it, `v` across, and the footprint's extent in each. */
interface RidgeFrame {
  u: P2;
  v: P2;
  umin: number;
  umax: number;
  vmin: number;
  vmax: number;
}

const dot = (a: P2, b: P2) => a[0] * b[0] + a[1] * b[1];

function frameFor(ring: P2[], u: P2): RidgeFrame {
  const v: P2 = [-u[1], u[0]];
  const us = ring.map((p) => dot(p, u)),
    vs = ring.map((p) => dot(p, v));
  return {
    u,
    v,
    umin: Math.min(...us),
    umax: Math.max(...us),
    vmin: Math.min(...vs),
    vmax: Math.max(...vs),
  };
}

/** The smallest rectangle around the footprint, with `u` along its longer side. */
export function longAxis(ring: P2[]): RidgeFrame {
  let best: RidgeFrame | null = null;
  ring.forEach((p, i) => {
    const q = ring[(i + 1) % ring.length];
    const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (length < 1e-6) return;
    const frame = frameFor(ring, [(q[0] - p[0]) / length, (q[1] - p[1]) / length]);
    const area = (frame.umax - frame.umin) * (frame.vmax - frame.vmin);
    if (!best || area < (best.umax - best.umin) * (best.vmax - best.vmin) - 1e-9) best = frame;
  });
  const frame: RidgeFrame = best ?? frameFor(ring, [1, 0]);
  return frame.umax - frame.umin >= frame.vmax - frame.vmin
    ? frame
    : frameFor(ring, [-frame.v[0], -frame.v[1]]);
}

/** Unit vector, east and north, of a compass direction. */
const compass = (degrees: number): P2 => [
  Math.sin((degrees * Math.PI) / 180),
  Math.cos((degrees * Math.PI) / 180),
];

/** The ridge frame of a gabled or hipped roof: along the long side, or as tagged. */
export function ridgeFrame(
  part: Pick<Part, 'footprint' | 'direction' | 'orientation'>,
): RidgeFrame {
  if (part.direction !== null) {
    // The slopes face `direction`, so the ridge runs across it.
    const [x, y] = compass(part.direction);
    return frameFor(part.footprint, [y, -x]);
  }
  const frame = longAxis(part.footprint);
  return part.orientation === 'across' ? frameFor(part.footprint, frame.v) : frame;
}

/** Horizontal run from the eaves to the top of a sloped roof, in metres. */
function run(part: Pick<Part, 'footprint' | 'direction' | 'orientation'>, roof: RoofShape): number {
  if (roof === 'skillion') {
    const d = compass(part.direction ?? 0);
    const s = part.footprint.map((p) => dot(p, d));
    const across = longAxis(part.footprint);
    return part.direction !== null ? Math.max(...s) - Math.min(...s) : across.vmax - across.vmin;
  }
  const frame =
    roof === 'gabled' || roof === 'hipped' ? ridgeFrame(part) : longAxis(part.footprint);
  return (frame.vmax - frame.vmin) / 2;
}

/** A part from OSM data, with its heights filled in where they were not mapped. */
export function resolvePart(data: PartData, origin: GeoPoint, kind?: string): Part | null {
  const local = (ring: [number, number][]) =>
    simplifyRing(
      ring.map(([longitude, latitude]) => toLocal(origin, { longitude, latitude })),
      SIMPLIFY_TOLERANCE,
    );
  const footprint = orient(local(data.outline), true);
  if (footprint.length < 3 || Math.abs(signedArea(footprint)) < 1) return null;
  const holes = (data.holes ?? [])
    .map((hole) => orient(local(hole), false))
    .filter((hole) => hole.length >= 3 && Math.abs(signedArea(hole)) >= 0.5);
  const tags = data.roof ?? {};
  const mapped = tags.shape ?? null;
  let roof: RoofShape = 'flat';
  let note: string | null = null;
  if (mapped && (ROOF_SHAPES as string[]).includes(mapped)) roof = mapped as RoofShape;
  else if (mapped && NEAREST[mapped]) {
    roof = NEAREST[mapped];
    note = `The ${mapped} roof is drawn ${roof}.`;
  } else if (mapped) note = `The ${mapped} roof is drawn flat.`;
  const direction = finite(tags.direction) ? tags.direction : null;
  const orientation = tags.orientation ?? null;
  const shape = { footprint, direction, orientation };

  let roofHeight = 0;
  let roofSource: Source = 'osm';
  if (roof !== 'flat') {
    if (finite(tags.height)) roofHeight = tags.height;
    else if (finite(tags.levels)) {
      roofHeight = tags.levels * LEVEL_HEIGHT;
      roofSource = 'levels';
    } else if (finite(tags.angle)) {
      roofHeight = Math.tan((tags.angle * Math.PI) / 180) * run(shape, roof);
    } else {
      roofHeight =
        roof === 'dome'
          ? run(shape, roof)
          : Math.tan((DEFAULT_PITCH * Math.PI) / 180) * run(shape, roof);
      roofSource = 'estimate';
    }
  }
  let base = 0;
  let baseSource: Source = 'default';
  if (finite(data.min_height)) {
    base = data.min_height;
    baseSource = 'osm';
  } else if (finite(data.min_level)) {
    base = data.min_level * LEVEL_HEIGHT;
    baseSource = 'levels';
  }
  let height: number;
  let heightSource: Source;
  if (finite(data.height)) {
    height = data.height;
    heightSource = 'osm';
  } else if (finite(data.levels)) {
    // Levels do not include the roof, which sits on top of them.
    height = data.levels * LEVEL_HEIGHT + roofHeight;
    heightSource = 'levels';
  } else {
    height = Math.max(base, 0) + DEFAULT_PART_HEIGHT;
    heightSource = 'default';
  }
  if (height <= base) height = base + 1;
  if (roofHeight > height - base) roofHeight = height - base;
  return {
    id: data.id,
    name: data.name ?? null,
    kind: kind ?? data.part ?? 'yes',
    footprint,
    holes,
    base,
    height,
    roofHeight,
    roof,
    mapped,
    direction,
    orientation,
    sources: { base: baseSource, height: heightSource, roof: roof === 'flat' ? 'osm' : roofSource },
    offsets: { base: 0, height: 0 },
    hidden: null,
    note,
  };
}

/**
 * Whether part `a` lies wholly inside part `b`: its corners within b's footprint
 * and its heights between b's underside and eaves. Such parts add nothing.
 */
function enclosed(a: Part, b: Part): boolean {
  const la = levels(a),
    lb = levels(b);
  if (la.base < lb.base - 0.5 || la.top > lb.eave + 0.5) return false;
  return a.footprint.every((p) => covers(b.footprint, b.holes, p, 0.5));
}

/** Hides parts that would be drawn inside another, so no surface is doubled. */
export function hideEnclosed(parts: Part[]): Part[] {
  return parts.map((part, i) => {
    const outer = parts.find(
      (other, j) => j !== i && enclosed(part, other) && !(enclosed(other, part) && j > i),
    );
    return { ...part, hidden: outer ? `Inside ${outer.id}` : null };
  });
}

/**
 * The model of a looked-up building around the ground point. When the building
 * has parts, only they are drawn, as Simple 3D Buildings asks; the outline is
 * used on its own otherwise.
 */
export function buildModel(data: BuildingData, origin: GeoPoint): BuildingModel | null {
  const partData = data.parts ?? [];
  const fromOutline = partData.length === 0;
  const parts = fromOutline
    ? [resolvePart(data, origin, 'outline')]
    : partData.map((part) => resolvePart(part, origin));
  const kept = parts.filter((part): part is Part => part !== null);
  if (!kept.length) return null;
  const outline = orient(
    data.outline.map(([longitude, latitude]) => toLocal(origin, { longitude, latitude })),
    true,
  );
  return {
    id: data.id,
    name: data.name ?? null,
    origin: { ...origin },
    groundOffset: 0,
    parts: hideEnclosed(kept),
    outline,
    fromOutline,
    // An answer without a parts list (an older server) cannot say the building has none.
    partsComplete: Array.isArray(data.parts) && data.parts_complete !== false,
    attribution: data.attribution ?? '© OpenStreetMap contributors',
  };
}

export const drawnParts = (model: BuildingModel) => model.parts.filter((part) => !part.hidden);

export type PartPatch = Partial<
  Pick<Part, 'base' | 'height' | 'roofHeight' | 'roof' | 'direction'> & {
    offsetBase: number;
    offsetHeight: number;
  }
>;

/** Changes one part as the operator asks and re-checks which parts are hidden. */
export function updatePart(model: BuildingModel, id: string, patch: PartPatch): BuildingModel {
  const parts = model.parts.map((part) => {
    if (part.id !== id) return part;
    const next: Part = {
      ...part,
      offsets: {
        base: finite(patch.offsetBase) ? patch.offsetBase : part.offsets.base,
        height: finite(patch.offsetHeight) ? patch.offsetHeight : part.offsets.height,
      },
      sources: { ...part.sources },
    };
    if (finite(patch.base)) {
      next.base = Math.max(0, patch.base);
      next.sources.base = 'edited';
    }
    if (finite(patch.height)) {
      next.height = Math.max(next.base + 0.5, patch.height);
      next.sources.height = 'edited';
    }
    if (patch.roof && ROOF_SHAPES.includes(patch.roof) && patch.roof !== part.roof) {
      next.roof = patch.roof;
      next.note = null;
      next.sources.roof = 'edited';
      if (patch.roof === 'flat') next.roofHeight = 0;
      else if (next.roofHeight <= 0 && !finite(patch.roofHeight))
        next.roofHeight = Math.min(
          next.height - next.base,
          Math.tan((DEFAULT_PITCH * Math.PI) / 180) * run(next, patch.roof),
        );
    }
    if (finite(patch.roofHeight)) {
      next.roofHeight = Math.max(0, patch.roofHeight);
      next.sources.roof = 'edited';
    }
    if (patch.direction !== undefined)
      next.direction = finite(patch.direction) ? ((patch.direction % 360) + 360) % 360 : null;
    return next;
  });
  return { ...model, parts: hideEnclosed(parts) };
}

/** Moves the whole model up or down to match the ground. */
export function setGroundOffset(model: BuildingModel, offset: number): BuildingModel {
  return finite(offset) ? { ...model, groundOffset: offset } : model;
}

/*
 * Roofs. Flat, gabled, hipped and skillion roofs are the lowest of a few planes
 * over the footprint: z = a·x + b·y + c. Pyramidal roofs and domes rise from
 * every edge to a point above the footprint's centre.
 */
type Plane = [number, number, number];

const planeAt = ([a, b, c]: Plane, [x, y]: P2) => a * x + b * y + c;

/** Whether every edge of the footprint faces its centre, so a pointed roof can rise from them. */
function starShaped(ring: P2[], apex: P2): boolean {
  return ring.every((a, i) => {
    const b = ring[(i + 1) % ring.length];
    return (b[0] - a[0]) * (apex[1] - a[1]) - (b[1] - a[1]) * (apex[0] - a[0]) > 1e-6;
  });
}

/**
 * Whether the roof rises from every edge to a point above the centre. Pyramidal
 * roofs and domes on footprints with courtyards, or whose centre some edge does
 * not face, are drawn as a hipped roof over the smallest rectangle instead.
 */
export function pointed(part: Part): boolean {
  const { eave, top } = levels(part);
  return (
    (part.roof === 'pyramidal' || part.roof === 'dome') &&
    top - eave > 1e-6 &&
    part.holes.length === 0 &&
    starShaped(part.footprint, centroid(part.footprint))
  );
}

/** The planes of a part's roof; the lowest one at each point is the roof there. */
export function roofPlanes(part: Part): Plane[] {
  const { eave, top, roof } = levels(part);
  if (roof <= 1e-6 || part.roof === 'flat') return [[0, 0, top]];
  if (pointed(part)) return [[0, 0, eave]];
  const cap: Plane = [0, 0, top];
  if (part.roof === 'skillion') {
    const d = part.direction !== null ? compass(part.direction) : longAxis(part.footprint).v;
    const s = part.footprint.map((p) => dot(p, d));
    const [low, high] = [Math.min(...s), Math.max(...s)];
    const k = roof / Math.max(high - low, 1e-6);
    // Lowest along the side the slope faces, highest at the back.
    return [[-k * d[0], -k * d[1], eave + k * high]];
  }
  const f =
    part.roof === 'gabled' || part.roof === 'hipped' ? ridgeFrame(part) : longAxis(part.footprint);
  const kv = roof / Math.max((f.vmax - f.vmin) / 2, 1e-6);
  // A hipped roof's ends have the slope of its sides; a pyramid's rise to the centre.
  const ku = part.roof === 'hipped' ? kv : roof / Math.max((f.umax - f.umin) / 2, 1e-6);
  const rising = (axis: P2, k: number, from: number, sign: 1 | -1): Plane => [
    sign * k * axis[0],
    sign * k * axis[1],
    eave - sign * k * from,
  ];
  const planes = [rising(f.v, kv, f.vmin, 1), rising(f.v, kv, f.vmax, -1)];
  if (part.roof !== 'gabled') planes.push(rising(f.u, ku, f.umin, 1), rising(f.u, ku, f.umax, -1));
  return [...planes, cap];
}

/** Height of the roof above the ground at a point of the part's footprint. */
export function roofAt(part: Part, point: P2): number {
  if (pointed(part)) {
    const { eave, top } = levels(part);
    const apex = centroid(part.footprint);
    // Fraction of the way from the apex out to the edge, along the ray through the point.
    const d = Math.hypot(point[0] - apex[0], point[1] - apex[1]);
    const edge = d + ringDistance(part.footprint, point);
    const t = edge > 1e-9 ? Math.min(1, d / edge) : 0;
    const rise = part.roof === 'dome' ? Math.sqrt(Math.max(0, 1 - t * t)) : 1 - t;
    return eave + (top - eave) * rise;
  }
  return Math.min(...roofPlanes(part).map((plane) => planeAt(plane, point)));
}

/*
 * Surfaces.
 */
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const crossV = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);

/** Builds one surface from triangles, welding shared corners and finding its boundary. */
class SurfaceBuilder {
  vertices: Vec3[] = [];
  triangles: [number, number, number][] = [];
  private keys = new Map<string, number>();

  vertex(p: Vec3): number {
    const key = p.map((v) => Math.round(v * 1000)).join(',');
    let index = this.keys.get(key);
    if (index === undefined) {
      index = this.vertices.length;
      this.vertices.push(p);
      this.keys.set(key, index);
    }
    return index;
  }

  /** Adds a triangle, turned so its normal points along `outward`. */
  triangle(a: Vec3, b: Vec3, c: Vec3, outward?: Vec3) {
    const n = crossV(sub(b, a), sub(c, a));
    if (length(n) < 1e-9) return;
    const ia = this.vertex(a),
      ib = this.vertex(b),
      ic = this.vertex(c);
    if (ia === ib || ib === ic || ia === ic) return;
    const flip = outward && n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] < 0;
    this.triangles.push(flip ? [ia, ic, ib] : [ia, ib, ic]);
  }

  polygon(points: Vec3[], outward?: Vec3) {
    for (let k = 1; k + 1 < points.length; k++)
      this.triangle(points[0], points[k], points[k + 1], outward);
  }

  build(id: string, part: string, kind: SurfaceKind, planar: boolean): Surface | null {
    let area = 0;
    const sum: Vec3 = [0, 0, 0],
      center: Vec3 = [0, 0, 0];
    for (const [a, b, c] of this.triangles) {
      const [pa, pb, pc] = [this.vertices[a], this.vertices[b], this.vertices[c]];
      const n = crossV(sub(pb, pa), sub(pc, pa));
      const twice = length(n);
      area += twice / 2;
      for (let i = 0; i < 3; i++) {
        sum[i] += n[i] / 2;
        center[i] += ((pa[i] + pb[i] + pc[i]) / 3) * (twice / 2);
      }
    }
    if (area < MIN_AREA) return null;
    const norm = length(sum) || 1;
    return {
      id,
      part,
      kind,
      vertices: this.vertices,
      triangles: this.triangles,
      outline: this.loops(),
      normal: sum.map((v) => v / norm) as Vec3,
      center: center.map((v) => v / area) as Vec3,
      area,
      planar,
      exposed: true,
    };
  }

  /** Edges used by one triangle only, chained into loops. */
  private loops(): number[][] {
    const count = new Map<string, number>();
    const directed: [number, number][] = [];
    for (const [a, b, c] of this.triangles)
      for (const [p, q] of [
        [a, b],
        [b, c],
        [c, a],
      ]) {
        const key = p < q ? `${p},${q}` : `${q},${p}`;
        count.set(key, (count.get(key) ?? 0) + 1);
        directed.push([p, q]);
      }
    const next = new Map<number, number[]>();
    for (const [p, q] of directed) {
      if (count.get(p < q ? `${p},${q}` : `${q},${p}`) !== 1) continue;
      next.set(p, [...(next.get(p) ?? []), q]);
    }
    const loops: number[][] = [];
    for (const start of [...next.keys()]) {
      while (next.get(start)?.length) {
        const loop = [start];
        let at = start;
        for (let guard = 0; guard < 100_000; guard++) {
          const targets = next.get(at);
          if (!targets?.length) break;
          const to = targets.shift() as number;
          if (to === start) break;
          loop.push(to);
          at = to;
        }
        if (loop.length >= 3) loops.push(loop);
      }
    }
    return loops;
  }
}

/** Corners along an edge where the roof above the wall changes slope, as fractions of the edge. */
function breaks(planes: Plane[], a: P2, b: P2): number[] {
  const lines = planes.map((plane) => {
    const za = planeAt(plane, a),
      zb = planeAt(plane, b);
    return [zb - za, za] as [number, number];
  });
  const ts = [0, 1];
  for (let i = 0; i < lines.length; i++)
    for (let j = i + 1; j < lines.length; j++) {
      const slope = lines[i][0] - lines[j][0];
      if (Math.abs(slope) < 1e-12) continue;
      const t = (lines[j][1] - lines[i][1]) / slope;
      if (t > 1e-6 && t < 1 - 1e-6) ts.push(t);
    }
  return [...new Set(ts)].sort((x, y) => x - y);
}

/** Every surface of one part, in the model frame with the ground offset applied. */
export function partSurfaces(part: Part, groundOffset = 0): Surface[] {
  const { base, eave, top } = levels(part);
  const z = (value: number) => value + groundOffset;
  const surfaces: Surface[] = [];
  const add = (surface: Surface | null) => surface && surfaces.push(surface);
  const apex2 = centroid(part.footprint);
  const planes = roofPlanes(part);
  const wallTop = (p: P2) => Math.min(...planes.map((plane) => planeAt(plane, p)));

  // Walls: one per edge of the footprint and of each courtyard.
  [part.footprint, ...part.holes].forEach((ring, r) => {
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) return;
      const outward: Vec3 = [dy / len, -dx / len, 0];
      const builder = new SurfaceBuilder();
      const ts = breaks(planes, a, b);
      for (let k = 0; k + 1 < ts.length; k++) {
        const [p, q] = [ts[k], ts[k + 1]].map((t) => [a[0] + t * dx, a[1] + t * dy] as P2);
        builder.polygon(
          [
            [p[0], p[1], z(base)],
            [q[0], q[1], z(base)],
            [q[0], q[1], z(wallTop(q))],
            [p[0], p[1], z(wallTop(p))],
          ],
          outward,
        );
      }
      add(builder.build(`${part.id}|wall|${r}-${i}`, part.id, 'wall', true));
    });
  });

  // The roof.
  if (pointed(part)) {
    const apex: Vec3 = [apex2[0], apex2[1], z(top)];
    const rings = part.roof === 'dome' ? 4 : 1;
    part.footprint.forEach((a, i) => {
      const b = part.footprint[(i + 1) % part.footprint.length];
      const builder = new SurfaceBuilder();
      const at = (p: P2, j: number): Vec3 => {
        if (part.roof !== 'dome') return j === 0 ? [p[0], p[1], z(eave)] : apex;
        const angle = (j / rings) * (Math.PI / 2);
        const k = Math.cos(angle);
        return [
          apex2[0] + (p[0] - apex2[0]) * k,
          apex2[1] + (p[1] - apex2[1]) * k,
          z(eave + (top - eave) * Math.sin(angle)),
        ];
      };
      const mid: P2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const out: Vec3 = [mid[0] - apex2[0], mid[1] - apex2[1], 0.5];
      for (let j = 0; j < rings; j++)
        builder.polygon([at(a, j), at(b, j), at(b, j + 1), at(a, j + 1)], out);
      add(builder.build(`${part.id}|roof|${i}`, part.id, 'roof', part.roof !== 'dome'));
    });
  } else {
    const { points, triangles } = triangulate(part.footprint, part.holes);
    planes.forEach((plane, k) => {
      // Where this plane is the lowest: a convex region, clipped from each triangle.
      const limits: HalfPlane[] = planes
        .filter((_, j) => j !== k)
        .map((other) => [plane[0] - other[0], plane[1] - other[1], plane[2] - other[2]]);
      const builder = new SurfaceBuilder();
      for (const [ia, ib, ic] of triangles) {
        let piece: P2[] = [points[ia], points[ib], points[ic]];
        for (const limit of limits) {
          piece = clipConvex(piece, limit);
          if (piece.length < 3) break;
        }
        if (piece.length < 3) continue;
        builder.polygon(
          piece.map(([x, y]) => [x, y, z(planeAt(plane, [x, y]))] as Vec3),
          [0, 0, 1],
        );
      }
      add(builder.build(`${part.id}|roof|${k}`, part.id, 'roof', true));
    });
  }

  // The underside of a part that does not reach the ground.
  if (base > 0.3) {
    const { points, triangles } = triangulate(part.footprint, part.holes);
    const builder = new SurfaceBuilder();
    for (const [ia, ib, ic] of triangles)
      builder.triangle(
        [...points[ia], z(base)],
        [...points[ib], z(base)],
        [...points[ic], z(base)],
        [0, 0, -1],
      );
    add(builder.build(`${part.id}|floor|0`, part.id, 'floor', true));
  }
  return surfaces;
}

/** Whether a point lies inside a part's volume. */
function inside(part: Part, [x, y, h]: Vec3): boolean {
  const { base } = levels(part);
  if (h < base || !covers(part.footprint, part.holes, [x, y])) return false;
  return h <= roofAt(part, [x, y]);
}

/**
 * Every surface of the drawn parts. A surface whose centre, stepped a little
 * outwards, falls inside another part is marked as not exposed: it is a shared
 * wall or covered roof that no camera can see.
 */
export function modelSurfaces(model: BuildingModel): Surface[] {
  const parts = drawnParts(model);
  return parts.flatMap((part) =>
    partSurfaces(part, model.groundOffset).map((surface) => {
      const probe: Vec3 = [
        surface.center[0] + 0.3 * surface.normal[0],
        surface.center[1] + 0.3 * surface.normal[1],
        surface.center[2] - model.groundOffset + 0.3 * surface.normal[2],
      ];
      const exposed =
        probe[2] > 0.05 && !parts.some((other) => other !== part && inside(other, probe));
      return exposed ? surface : { ...surface, exposed };
    }),
  );
}

/** Highest point of the drawn model above a footprint point, or null outside it. */
export function modelHeightAt(model: BuildingModel, point: P2): number | null {
  let best: number | null = null;
  for (const part of drawnParts(model)) {
    if (!covers(part.footprint, part.holes, point)) continue;
    const h = roofAt(part, point);
    if (best === null || h > best) best = h;
  }
  return best === null ? null : best + model.groundOffset;
}

/** Most footprint rectangles made from one part. */
const PART_RECTANGLES = 3;

/**
 * Blocks for the planner, which flies around axis-aligned blocks in one frame:
 * each drawn part becomes up to three rectangles in the frame of the largest
 * part, from its underside to its top, roof included. When there are more
 * parts than `room`, parts fall back to their bounding rectangle, and then the
 * whole outline is covered instead, each rectangle as high as the model above it.
 */
export function modelBlocks(
  model: BuildingModel,
  room: number,
  frame?: { center: GeoPoint; rotation: number },
): {
  center: GeoPoint;
  rotation: number;
  rectangles: Rectangle[];
  bases: number[];
  heights: number[];
} | null {
  const parts = drawnParts(model);
  if (!parts.length || room <= 0) return null;
  const largest = parts.reduce((best, part) =>
    Math.abs(signedArea(part.footprint)) > Math.abs(signedArea(best.footprint)) ? part : best,
  );
  const rotation = frame?.rotation ?? dominantRotation(largest.footprint);
  // Model points relative to the frame's centre, or to the model origin for a new frame.
  const [oe, on] = frame ? toLocal(frame.center, model.origin) : [0, 0];
  const turn = (ring: P2[]) => ring.map(([e, n]) => rotateFromEnu(rotation, e + oe, n + on));
  const all = frame
    ? { x: 0, y: 0 }
    : boundingRectangle(parts.flatMap((part) => turn(part.footprint)));
  const [east, north] = rotateToEnu(rotation, all.x, all.y);
  const ground = model.origin.height + model.groundOffset;
  const center = frame?.center ?? { ...fromLocal(model.origin, east, north), height: ground };
  // Heights are above the model's ground; blocks stand on the frame's.
  const lift = ground - center.height;
  const local = (ring: P2[]) => turn(ring).map(([x, y]) => [x - all.x, y - all.y] as P2);
  const options = parts.map((part) => {
    const ring = local(part.footprint);
    return {
      part,
      detailed: simpleRectangles(ring, PART_RECTANGLES),
      whole: [boundingRectangle(ring)],
    };
  });
  const chosen = options.map((option) => option.detailed);
  const total = () => chosen.reduce((sum, list) => sum + list.length, 0);
  while (total() > room) {
    let most = -1;
    chosen.forEach((list, i) => {
      if (list.length > 1 && (most < 0 || list.length > chosen[most].length)) most = i;
    });
    if (most < 0) break;
    chosen[most] = options[most].whole;
  }
  if (total() <= room) {
    const rectangles: Rectangle[] = [],
      bases: number[] = [],
      heights: number[] = [];
    chosen.forEach((list, i) => {
      const { base, top } = levels(options[i].part);
      const under = Math.max(0, base + lift);
      for (const rectangle of list) {
        rectangles.push(rectangle);
        bases.push(under);
        heights.push(top + lift - under);
      }
    });
    return { center, rotation, rectangles, bases, heights };
  }
  // Too many parts: cover the outline, each rectangle as high as the model above it.
  const rectangles = simpleRectangles(local(model.outline), room);
  const heights = rectangles.map((r) => {
    let top = 0;
    const steps = (size: number) => Math.min(20, Math.max(2, Math.ceil(size / 1.5)));
    const [nx, ny] = [steps(r.width), steps(r.depth)];
    for (let i = 0; i <= nx; i++)
      for (let j = 0; j <= ny; j++) {
        const x = r.x - r.width / 2 + (i / nx) * r.width + all.x;
        const y = r.y - r.depth / 2 + (j / ny) * r.depth + all.y;
        const [e, n] = rotateToEnu(rotation, x, y);
        const h = modelHeightAt(model, [e - oe, n - on]);
        if (h !== null) top = Math.max(top, h + model.origin.height - center.height);
      }
    return top || DEFAULT_PART_HEIGHT;
  });
  return { center, rotation, rectangles, bases: rectangles.map(() => 0), heights };
}
