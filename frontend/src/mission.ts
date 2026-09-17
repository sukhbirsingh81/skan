import type { ReferenceSample, Vec3 } from './types';

export interface GeoPoint {
  longitude: number;
  latitude: number;
  height: number;
}

export interface MissionPlan {
  origin: GeoPoint;
  reference: ReferenceSample[];
  waypoints: Vec3[];
  distance: number;
  duration: number;
  coverage: 'free_space' | 'site_model';
  site_label: string;
}

export type MissionPoint = 'takeoff' | 'landing';
export type MissionStage = MissionPoint | 'ready' | 'planning' | 'planned' | 'error';

export interface MissionState {
  readonly stage: MissionStage;
  readonly version: number;
  readonly takeoff: GeoPoint | null;
  readonly landing: GeoPoint | null;
  readonly selecting: MissionPoint | null;
  readonly plan: MissionPlan | null;
  readonly error: string;
}

export function createMission(): MissionState {
  return {
    stage: 'takeoff',
    version: 0,
    takeoff: null,
    landing: null,
    selecting: 'takeoff',
    plan: null,
    error: '',
  };
}

export function resetMission(state: MissionState): MissionState {
  return { ...createMission(), version: state.version + 1 };
}

export function editPoint(state: MissionState, point: MissionPoint): MissionState {
  return {
    ...state,
    stage: point,
    version: state.version + 1,
    [point]: null,
    selecting: point,
    plan: null,
    error: '',
  };
}

export function selectPoint(state: MissionState, point: GeoPoint): MissionState {
  if (!state.selecting || !isGeoPoint(point)) return state;
  const updated = { ...state, [state.selecting]: { ...point } };
  const next = updated.takeoff ? (updated.landing ? null : 'landing') : 'takeoff';
  return {
    ...updated,
    stage: next ?? 'ready',
    version: state.version + 1,
    selecting: next,
  };
}

export function canPlan(state: MissionState): boolean {
  return (
    (state.stage === 'ready' || state.stage === 'error') &&
    isGeoPoint(state.takeoff) &&
    isGeoPoint(state.landing)
  );
}

export function beginPlanning(state: MissionState): MissionState {
  if (!canPlan(state)) return state;
  return { ...state, stage: 'planning', version: state.version + 1, error: '' };
}

export function acceptPlan(state: MissionState, version: number, value: unknown): MissionState {
  if (state.stage !== 'planning' || state.version !== version) return state;
  if (!isMissionPlan(value)) {
    return failMission(state, version, 'The engine returned an unreadable route. Try Plan again.');
  }
  return { ...state, stage: 'planned', plan: value };
}

export function failMission(state: MissionState, version: number, message: string): MissionState {
  if (state.version !== version || state.stage !== 'planning') return state;
  return { ...state, stage: 'error', error: message };
}

export function missionHint(state: MissionState): string {
  switch (state.stage) {
    case 'takeoff':
      return 'Click the map to place takeoff.';
    case 'landing':
      return 'Click the map to place landing.';
    case 'ready':
      return 'Choose Plan to create the route.';
    case 'planning':
      return 'Planning the route…';
    case 'planned':
      return 'Route planned. Change a point to plan another.';
    case 'error':
      return state.error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInRange(value: unknown, low: number, high: number): boolean {
  return isFiniteNumber(value) && value >= low && value <= high;
}

export function isGeoPoint(value: unknown): value is GeoPoint {
  return (
    isRecord(value) &&
    isInRange(value.longitude, -180, 180) &&
    isInRange(value.latitude, -85, 85) &&
    isInRange(value.height, -500, 10_000)
  );
}

function isVec3(value: unknown): value is Vec3 {
  return Array.isArray(value) && value.length === 3 && value.every(isFiniteNumber);
}

function isOrderedReference(times: number[]): boolean {
  return (
    times.length >= 2 && times[0] === 0 && times.every((time, i) => i === 0 || time > times[i - 1])
  );
}

function isReferenceSample(value: unknown): value is ReferenceSample {
  return (
    isRecord(value) &&
    isRecord(value.state) &&
    isFiniteNumber(value.state.time) &&
    isVec3(value.state.position) &&
    isVec3(value.state.velocity) &&
    isVec3(value.acceleration)
  );
}

function isMissionPlan(value: unknown): value is MissionPlan {
  return (
    isRecord(value) &&
    isGeoPoint(value.origin) &&
    isFiniteNumber(value.distance) &&
    value.distance > 0 &&
    isFiniteNumber(value.duration) &&
    value.duration > 0 &&
    (value.coverage === 'free_space' || value.coverage === 'site_model') &&
    typeof value.site_label === 'string' &&
    Array.isArray(value.waypoints) &&
    value.waypoints.length >= 2 &&
    value.waypoints.every(isVec3) &&
    Array.isArray(value.reference) &&
    value.reference.every(isReferenceSample) &&
    isOrderedReference(value.reference.map((sample) => sample.state.time))
  );
}
