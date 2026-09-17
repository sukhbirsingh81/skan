export type Vec3 = [number, number, number];

/** One time-stamped sample of a planned 4D reference. */
export interface ReferenceSample {
  state: { position: Vec3; velocity: Vec3; time: number };
  acceleration: Vec3;
}

/** Research scenario input accepted by `POST /api/run`. */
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
  sample_interval: number;
}

/** Research scenario output returned by `POST /api/run`. */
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
    planned_speed_limit: number;
    planned_acceleration_limit: number;
  };
  waypoints: Vec3[];
  reference: ReferenceSample[];
}

export interface Preset {
  id: string;
  label: string;
  request: ScenarioRequest;
}
