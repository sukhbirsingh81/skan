/** Playback of a planned inspection: interpolating the sampled pose at any time. */
import type { PoseSample, Viewpoint } from './inspection';
import type { Vec3 } from './types';

function wrap(angle: number): number {
  const wrapped = ((((angle + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 ? 180 : wrapped;
}

/**
 * Pose at time `t`. Position uses cubic Hermite interpolation with the sampled
 * velocities, which reproduces the planner's quintic closely at 0.25 s spacing.
 * Heading turns the shorter way between samples.
 */
export function poseAt(reference: PoseSample[], t: number): PoseSample {
  if (reference.length === 0) throw new Error('An empty reference has no pose.');
  const first = reference[0],
    last = reference[reference.length - 1];
  if (t <= first.time) return first;
  if (t >= last.time) return last;
  let low = 0,
    high = reference.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (reference[middle].time <= t) low = middle;
    else high = middle;
  }
  const a = reference[low],
    b = reference[high];
  const span = b.time - a.time;
  const s = (t - a.time) / span;
  const h00 = 2 * s ** 3 - 3 * s ** 2 + 1,
    h10 = s ** 3 - 2 * s ** 2 + s,
    h01 = -2 * s ** 3 + 3 * s ** 2,
    h11 = s ** 3 - s ** 2;
  const position = [0, 1, 2].map(
    (i) =>
      h00 * a.position[i] +
      h10 * span * a.velocity[i] +
      h01 * b.position[i] +
      h11 * span * b.velocity[i],
  ) as Vec3;
  const lerp = (x: Vec3, y: Vec3) => [0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * s) as Vec3;
  return {
    time: t,
    position,
    velocity: lerp(a.velocity, b.velocity),
    acceleration: lerp(a.acceleration, b.acceleration),
    heading: wrap(a.heading + wrap(b.heading - a.heading) * s),
    pitch: a.pitch + (b.pitch - a.pitch) * s,
  };
}

/** Index of the latest capture at or before `t`, or −1 before the first one. */
export function lastCapture(viewpoints: Viewpoint[], t: number): number {
  let index = -1;
  for (let i = 0; i < viewpoints.length && viewpoints[i].capture_time <= t; i++) index = i;
  return index;
}

/** Whether `t` falls inside the hold of a capture lasting `dwell` seconds. */
export function isCapturing(viewpoints: Viewpoint[], t: number, dwell: number): boolean {
  return viewpoints.some((viewpoint) => Math.abs(viewpoint.capture_time - t) <= dwell / 2);
}

export function clock(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
}
