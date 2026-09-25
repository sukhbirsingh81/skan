/**
 * Operator workflow for an inspection mission, as a pure state machine.
 *
 * 1. Mark the structure: click the ground beside it (base height), then its top
 *    (centre and height), then adjust the box to match the 3D map.
 * 2. Choose what to inspect and from how far.
 * 3. Place takeoff and landing.
 * 4. Plan, then play the flight back.
 *
 * Every edit increments `version` and clears the plan, so late planner replies
 * for an older request are ignored.
 */
import type { Vec3 } from './types';

export interface GeoPoint {
  longitude: number;
  latitude: number;
  height: number;
}

export type Face = 'front' | 'right' | 'back' | 'left' | 'roof';
export const SIDES: Face[] = ['front', 'right', 'back', 'left'];

/** The marked structure: a box standing on `center`, which carries the base height. */
export interface TargetBox {
  center: GeoPoint;
  width: number;
  depth: number;
  height: number;
  rotation: number;
}

export interface InspectionSettings {
  standoff: number;
  overlap: number;
  sides: boolean;
  roof: boolean;
  horizontal_fov: number;
}

export interface PoseSample {
  time: number;
  position: Vec3;
  velocity: Vec3;
  acceleration: Vec3;
  heading: number;
  pitch: number;
}

export interface Viewpoint {
  position: Vec3;
  aim: Vec3;
  heading: number;
  pitch: number;
  face: Face;
  capture_time: number;
}

export interface FaceCoverage {
  face: Face;
  fraction: number;
  origin: Vec3;
  u: Vec3;
  v: Vec3;
  cell_width: number;
  cell_height: number;
  columns: number;
  rows: number;
  views: number[];
}

export interface InspectionPlan {
  origin: GeoPoint;
  geometry: 'free_space' | 'site_model';
  site_label: string;
  camera: { horizontal_fov: number; vertical_fov: number; aspect: number };
  settings: { standoff: number; overlap: number; dwell: number; faces: Face[] };
  viewpoints: Viewpoint[];
  skipped_viewpoints: number;
  reference: PoseSample[];
  waypoints: Vec3[];
  distance: number;
  duration: number;
  coverage: { fraction: number; faces: FaceCoverage[] };
}

export type Pick = 'base' | 'roof' | 'takeoff' | 'landing';
export type Stage = 'marking' | 'ready' | 'planning' | 'planned' | 'error';

export interface InspectionState {
  readonly stage: Stage;
  readonly version: number;
  readonly selecting: Pick | null;
  readonly base: GeoPoint | null;
  readonly target: TargetBox | null;
  readonly takeoff: GeoPoint | null;
  readonly landing: GeoPoint | null;
  readonly settings: InspectionSettings;
  readonly plan: InspectionPlan | null;
  readonly error: string;
  /** A transient explanation for a rejected map click. */
  readonly notice: string;
}

/** Input ranges, matching the planner's validation. */
export const LIMITS = {
  size: { min: 1, max: 150 },
  height: { min: 1, max: 120 },
  rotation: { min: -180, max: 180 },
  standoff: { min: 3, max: 40 },
  overlap: { min: 0, max: 0.9 },
  horizontal_fov: { min: 20, max: 120 },
} as const;

export const DEFAULT_SETTINGS: InspectionSettings = {
  standoff: 10,
  overlap: 0.7,
  sides: true,
  roof: true,
  horizontal_fov: 84,
};
export const DEFAULT_FOOTPRINT = 15;
const ASPECT = 4 / 3;

export function createInspection(): InspectionState {
  return {
    stage: 'marking',
    version: 0,
    selecting: 'base',
    base: null,
    target: null,
    takeoff: null,
    landing: null,
    settings: { ...DEFAULT_SETTINGS },
    plan: null,
    error: '',
    notice: '',
  };
}

export function resetInspection(state: InspectionState): InspectionState {
  return { ...createInspection(), version: state.version + 1 };
}

/** The first missing selection, in workflow order. */
function nextPick(state: Omit<InspectionState, 'stage'>): Pick | null {
  if (!state.base) return 'base';
  if (!state.target) return 'roof';
  if (!state.takeoff) return 'takeoff';
  if (!state.landing) return 'landing';
  return null;
}

function invalidate(state: InspectionState, changes: Partial<InspectionState>): InspectionState {
  const updated = { ...state, ...changes, plan: null, error: '', notice: '' };
  // An explicit pick wins; null or absent means the next missing selection.
  const selecting = changes.selecting ?? nextPick(updated);
  return {
    ...updated,
    selecting,
    stage: selecting ? 'marking' : 'ready',
    version: state.version + 1,
  };
}

/** Start re-selecting one point. Re-marking the base also clears the structure. */
export function editPick(state: InspectionState, pick: Pick): InspectionState {
  if (state.stage === 'planning') return state;
  switch (pick) {
    case 'base':
      return invalidate(state, { base: null, target: null, selecting: 'base' });
    case 'roof':
      return invalidate(state, { selecting: 'roof' });
    default:
      return invalidate(state, { [pick]: null, selecting: pick });
  }
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export function selectPoint(state: InspectionState, point: GeoPoint): InspectionState {
  if (!state.selecting || state.stage === 'planning' || !isGeoPoint(point)) return state;
  const at = { ...point };
  switch (state.selecting) {
    case 'base':
      return invalidate(state, { base: at, selecting: state.target ? null : 'roof' });
    case 'roof': {
      const base = state.base;
      if (!base) return state;
      const height = at.height - base.height;
      if (height < LIMITS.height.min) {
        return {
          ...state,
          notice: 'Click the top of the structure. It must be at least 1 m above the ground point.',
        };
      }
      if (height > LIMITS.height.max) {
        return {
          ...state,
          notice:
            'That point is more than 120 m above the ground point. Click the top of the structure.',
        };
      }
      const previous = state.target;
      return invalidate(state, {
        target: {
          center: { longitude: at.longitude, latitude: at.latitude, height: base.height },
          width: previous?.width ?? DEFAULT_FOOTPRINT,
          depth: previous?.depth ?? DEFAULT_FOOTPRINT,
          height,
          rotation: previous?.rotation ?? 0,
        },
        selecting: null,
      });
    }
    case 'takeoff':
      return invalidate(state, { takeoff: at, selecting: null });
    case 'landing':
      return invalidate(state, { landing: at, selecting: null });
  }
}

/** Adjust the marked box. Values are clamped to the supported ranges. */
export function updateTarget(
  state: InspectionState,
  patch: Partial<Omit<TargetBox, 'center'>>,
): InspectionState {
  if (!state.target || state.stage === 'planning') return state;
  const merged = { ...state.target, ...patch };
  const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
  const target: TargetBox = {
    center: state.target.center,
    width: clamp(finite(merged.width, state.target.width), LIMITS.size.min, LIMITS.size.max),
    depth: clamp(finite(merged.depth, state.target.depth), LIMITS.size.min, LIMITS.size.max),
    height: clamp(finite(merged.height, state.target.height), LIMITS.height.min, LIMITS.height.max),
    rotation: clamp(
      finite(merged.rotation, state.target.rotation),
      LIMITS.rotation.min,
      LIMITS.rotation.max,
    ),
  };
  return invalidate(state, { target, selecting: state.selecting });
}

export function updateSettings(
  state: InspectionState,
  patch: Partial<InspectionSettings>,
): InspectionState {
  if (state.stage === 'planning') return state;
  const merged = { ...state.settings, ...patch };
  const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
  const settings: InspectionSettings = {
    standoff: clamp(
      finite(merged.standoff, state.settings.standoff),
      LIMITS.standoff.min,
      LIMITS.standoff.max,
    ),
    overlap: clamp(
      finite(merged.overlap, state.settings.overlap),
      LIMITS.overlap.min,
      LIMITS.overlap.max,
    ),
    sides: merged.sides,
    roof: merged.roof,
    horizontal_fov: clamp(
      finite(merged.horizontal_fov, state.settings.horizontal_fov),
      LIMITS.horizontal_fov.min,
      LIMITS.horizontal_fov.max,
    ),
  };
  return invalidate(state, { settings, selecting: state.selecting });
}

export function faces(settings: InspectionSettings): Face[] {
  return [...(settings.sides ? SIDES : []), ...(settings.roof ? (['roof'] as Face[]) : [])];
}

export function canPlan(state: InspectionState): boolean {
  return (
    (state.stage === 'ready' || state.stage === 'error') &&
    !!state.target &&
    isGeoPoint(state.takeoff) &&
    isGeoPoint(state.landing) &&
    faces(state.settings).length > 0
  );
}

/** The planner request for the current selections. */
export function inspectionRequest(state: InspectionState) {
  if (!state.target || !state.takeoff || !state.landing) return null;
  const { standoff, overlap, horizontal_fov } = state.settings;
  return {
    takeoff: state.takeoff,
    landing: state.landing,
    target: state.target,
    settings: { standoff, overlap, faces: faces(state.settings) },
    camera: { horizontal_fov, aspect: ASPECT },
  };
}

export function beginPlanning(state: InspectionState): InspectionState {
  if (!canPlan(state)) return state;
  return { ...state, stage: 'planning', version: state.version + 1, error: '', notice: '' };
}

export function acceptPlan(
  state: InspectionState,
  version: number,
  value: unknown,
): InspectionState {
  if (state.stage !== 'planning' || state.version !== version) return state;
  if (!isInspectionPlan(value)) {
    return failPlanning(
      state,
      version,
      'The planner returned an unreadable inspection. Try again.',
    );
  }
  return { ...state, stage: 'planned', plan: value };
}

export function failPlanning(
  state: InspectionState,
  version: number,
  message: string,
): InspectionState {
  if (state.version !== version || state.stage !== 'planning') return state;
  return { ...state, stage: 'error', error: message };
}

export function hint(state: InspectionState): string {
  if (state.notice) return state.notice;
  switch (state.stage) {
    case 'marking':
      switch (state.selecting) {
        case 'base':
          return 'Click the ground beside the structure to set its base height.';
        case 'roof':
          return 'Click the top of the structure to set its centre and height.';
        case 'takeoff':
          return 'Click the map to place takeoff.';
        default:
          return 'Click the map to place landing.';
      }
    case 'ready':
      return 'Match the box to the structure, then choose Plan inspection.';
    case 'planning':
      return 'Planning the inspection…';
    case 'planned':
      return 'Inspection planned. Press play to fly it.';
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

const FACES = new Set<unknown>([...SIDES, 'roof']);

function isPoseSample(value: unknown): value is PoseSample {
  return (
    isRecord(value) &&
    isFiniteNumber(value.time) &&
    isVec3(value.position) &&
    isVec3(value.velocity) &&
    isVec3(value.acceleration) &&
    isFiniteNumber(value.heading) &&
    isFiniteNumber(value.pitch)
  );
}

function isViewpoint(value: unknown): value is Viewpoint {
  return (
    isRecord(value) &&
    isVec3(value.position) &&
    isVec3(value.aim) &&
    isFiniteNumber(value.heading) &&
    isFiniteNumber(value.pitch) &&
    FACES.has(value.face) &&
    isFiniteNumber(value.capture_time)
  );
}

function isFaceCoverage(value: unknown): value is FaceCoverage {
  return (
    isRecord(value) &&
    FACES.has(value.face) &&
    isInRange(value.fraction, 0, 1) &&
    isVec3(value.origin) &&
    isVec3(value.u) &&
    isVec3(value.v) &&
    isFiniteNumber(value.cell_width) &&
    isFiniteNumber(value.cell_height) &&
    Number.isInteger(value.columns) &&
    Number.isInteger(value.rows) &&
    Array.isArray(value.views) &&
    value.views.length === (value.columns as number) * (value.rows as number) &&
    value.views.every((count) => Number.isInteger(count) && count >= 0)
  );
}

function isOrdered(times: number[]): boolean {
  return (
    times.length >= 2 && times[0] === 0 && times.every((time, i) => i === 0 || time > times[i - 1])
  );
}

export function isInspectionPlan(value: unknown): value is InspectionPlan {
  if (!isRecord(value)) return false;
  const { camera, settings, coverage } = value;
  return (
    isGeoPoint(value.origin) &&
    (value.geometry === 'free_space' || value.geometry === 'site_model') &&
    typeof value.site_label === 'string' &&
    isRecord(camera) &&
    isInRange(camera.horizontal_fov, 1, 179) &&
    isInRange(camera.vertical_fov, 1, 179) &&
    isFiniteNumber(camera.aspect) &&
    isRecord(settings) &&
    isFiniteNumber(settings.standoff) &&
    isFiniteNumber(settings.dwell) &&
    Array.isArray(value.viewpoints) &&
    value.viewpoints.length > 0 &&
    value.viewpoints.every(isViewpoint) &&
    Number.isInteger(value.skipped_viewpoints) &&
    Array.isArray(value.reference) &&
    value.reference.every(isPoseSample) &&
    isOrdered(value.reference.map((sample: PoseSample) => sample.time)) &&
    Array.isArray(value.waypoints) &&
    value.waypoints.every(isVec3) &&
    isFiniteNumber(value.distance) &&
    isFiniteNumber(value.duration) &&
    value.duration > 0 &&
    isRecord(coverage) &&
    isInRange(coverage.fraction, 0, 1) &&
    Array.isArray(coverage.faces) &&
    coverage.faces.every(isFaceCoverage)
  );
}
