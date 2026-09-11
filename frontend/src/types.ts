export type Vec3 = [number, number, number];
export interface ScenarioRequest {
  start: Vec3;
  goal: Vec3;
  bounds: [Vec3, Vec3];
  buildings: number[][];
  max_speed: number;
  max_acceleration: number;
  clearance: number;
  cell_size: number;
  wind: Vec3;
  shear: Vec3;
  drag_rate: number;
  gust_bound: number;
  gust_period: number;
  controller: 'nominal' | 'tube' | 'vehicle';
  initial_offset: Vec3;
  initial_velocity: Vec3;
  timestep: number;
  horizon_steps: number;
  settling_time: number;
}
export interface TracePoint {
  time: number;
  position: Vec3;
  velocity: Vec3;
  reference_position: Vec3;
  position_error: number;
  command: Vec3;
  attitude?: number[] | null;
  rotor_thrusts?: number[] | null;
}
export interface ScenarioOutput {
  schema_version: number;
  request: ScenarioRequest;
  route: {
    distance: number;
    duration: number;
    expanded_nodes: number;
    collision_checks: number;
    peak_ground_speed: number;
    peak_net_acceleration: number;
    peak_mean_airspeed_bound?: number | null;
    peak_mean_command_acceleration_bound?: number | null;
  };
  waypoints: Vec3[];
  reference: { state: { position: Vec3; velocity: Vec3; time: number }; acceleration: Vec3 }[];
  trace: TracePoint[];
  simulation: unknown;
  summary: {
    final_position_error: number;
    position_rmse: number;
    max_speed: number;
    max_command: number;
    recorded_collision_segments: number;
    iteration_limit_steps: number;
  };
  warnings: string[];
  vehicle_parameters: unknown;
}
export interface Preset {
  id: string;
  label: string;
  request: ScenarioRequest;
}
export interface TubeBoundsSummary {
  position_error: number;
  velocity_error: number;
  feedback_acceleration: number;
}
/** Read optional nominal-deviation bounds without treating them as tracking-error bounds. */
export function tubeBounds(output: ScenarioOutput | null): TubeBoundsSummary | null {
  if (
    !output ||
    output.request.controller !== 'tube' ||
    typeof output.simulation !== 'object' ||
    output.simulation === null ||
    !('tube' in output.simulation)
  )
    return null;
  const value = output.simulation.tube;
  if (typeof value !== 'object' || value === null) return null;
  const bounds = value as Record<string, unknown>;
  if (
    !['position_error', 'velocity_error', 'feedback_acceleration'].every(
      (key) =>
        typeof bounds[key] === 'number' && Number.isFinite(bounds[key]) && Number(bounds[key]) >= 0,
    )
  )
    return null;
  return bounds as unknown as TubeBoundsSummary;
}
export const defaultRequest: ScenarioRequest = {
  start: [2, 3, 3],
  goal: [32, 23, 5],
  bounds: [
    [0, 0, 0],
    [36, 28, 18],
  ],
  buildings: [
    [10, 4, 0, 17, 18, 12],
    [22, 13, 0, 27, 26, 10],
  ],
  max_speed: 3,
  max_acceleration: 2,
  clearance: 1,
  cell_size: 2,
  wind: [0.6, 0, 0],
  shear: [0, 0, 0],
  drag_rate: 0.03,
  gust_bound: 0.025,
  gust_period: 4,
  controller: 'tube',
  initial_offset: [0.1, -0.1, 0.1],
  initial_velocity: [0, 0, 0],
  timestep: 0.1,
  horizon_steps: 15,
  settling_time: 2,
};

/** Linear interpolation for visual playback only; the Rust trace remains authoritative. */
export function pointAt(trace: TracePoint[], time: number): TracePoint | null {
  if (!trace.length) return null;
  let lo = 0,
    hi = trace.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (trace[mid].time <= time) lo = mid;
    else hi = mid - 1;
  }
  const a = trace[lo],
    b = trace[Math.min(lo + 1, trace.length - 1)];
  const f = b.time > a.time ? Math.max(0, Math.min(1, (time - a.time) / (b.time - a.time))) : 0;
  const mix = (u: Vec3, v: Vec3): Vec3 => u.map((x, i) => x + f * (v[i] - x)) as Vec3;
  return {
    ...a,
    time: Math.max(a.time, Math.min(b.time, time)),
    position: mix(a.position, b.position),
    velocity: mix(a.velocity, b.velocity),
    reference_position: mix(a.reference_position, b.reference_position),
    position_error: a.position_error + f * (b.position_error - a.position_error),
  };
}

export function format(value: number | undefined, digits = 2): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  return value !== 0 && Math.abs(value) < 0.001 ? value.toExponential(2) : value.toFixed(digits);
}
