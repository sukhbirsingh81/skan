/**
 * Pure geometry in a local east-north-up (ENU) frame, shared by the map, the
 * camera view and tests. Headings are degrees counter-clockwise from east, as
 * the planner returns them; pitch is degrees, positive up.
 */
import type { Vec3 } from './types';

export const radians = (degrees: number) => (degrees * Math.PI) / 180;

export function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

export function scale(a: Vec3, k: number): Vec3 {
  return [a[0] * k, a[1] * k, a[2] * k];
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/** Camera axes for a heading and pitch: optical axis, image right and image up. */
export function cameraAxes(
  heading: number,
  pitch: number,
): { forward: Vec3; right: Vec3; up: Vec3 } {
  const h = radians(heading),
    p = radians(pitch);
  const forward: Vec3 = [Math.cos(p) * Math.cos(h), Math.cos(p) * Math.sin(h), Math.sin(p)];
  const right: Vec3 = [Math.sin(h), -Math.cos(h), 0];
  return { forward, right, up: cross(right, forward) };
}

/** Cesium measures heading clockwise from north. */
export function cesiumHeading(heading: number): number {
  return 90 - heading;
}

/** Base corners of a box centred on the origin, counter-clockwise from the front-left. */
export function boxCorners(width: number, depth: number, rotation: number): Vec3[] {
  const c = Math.cos(radians(rotation)),
    s = Math.sin(radians(rotation));
  return [
    [-width / 2, -depth / 2],
    [width / 2, -depth / 2],
    [width / 2, depth / 2],
    [-width / 2, depth / 2],
  ].map(([x, y]) => [c * x - s * y, s * x + c * y, 0] as Vec3);
}

/** Far corners of the camera frustum at `range`, clockwise from the top left of the image. */
export function frustumCorners(
  position: Vec3,
  heading: number,
  pitch: number,
  horizontalFov: number,
  verticalFov: number,
  range: number,
): Vec3[] {
  const { forward, right, up } = cameraAxes(heading, pitch);
  const w = Math.tan(radians(horizontalFov) / 2) * range;
  const h = Math.tan(radians(verticalFov) / 2) * range;
  const centre = add(position, scale(forward, range));
  return [
    [-w, h],
    [w, h],
    [w, -h],
    [-w, -h],
  ].map(([x, y]) => add(add(centre, scale(right, x)), scale(up, y)));
}

/** Path through every frustum edge: the image rectangle, then the four rays from the camera. */
export function frustumPath(apex: Vec3, corners: Vec3[]): Vec3[] {
  const [a, b, c, d] = corners;
  return [a, b, c, d, a, apex, b, c, apex, d];
}

export interface CoverageGrid {
  origin: Vec3;
  u: Vec3;
  v: Vec3;
  cell_width: number;
  cell_height: number;
  columns: number;
  rows: number;
  views: number[];
}

/** Corners of one coverage cell, lifted `offset` metres off the face to avoid depth fighting. */
export function cellCorners(
  grid: CoverageGrid,
  column: number,
  row: number,
  offset = 0.05,
): Vec3[] {
  const normal = cross(grid.u, grid.v);
  const base = add(
    add(grid.origin, scale(grid.u, column * grid.cell_width)),
    add(scale(grid.v, row * grid.cell_height), scale(normal, offset)),
  );
  const du = scale(grid.u, grid.cell_width),
    dv = scale(grid.v, grid.cell_height);
  return [base, add(base, du), add(add(base, du), dv), add(base, dv)];
}

export type CoverageLevel = 'missed' | 'single' | 'multiple';

export function coverageLevel(views: number): CoverageLevel {
  return views === 0 ? 'missed' : views === 1 ? 'single' : 'multiple';
}
