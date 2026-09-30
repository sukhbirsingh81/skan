/**
 * Operator workflow for an inspection mission, as a pure state machine.
 *
 * The control centre walks through it one step at a time: mark the ground, then
 * the top of the structure, shape its footprint, choose the surfaces and camera,
 * place takeoff and landing, then plan and play the flight. Only one map
 * selection is active at a time (`selecting`).
 *
 * Every edit increments `version` and clears the plan, so late planner replies
 * for an older request are ignored.
 */
import { fromLocal, imageFootprint, stationCount, toLocal, traceFootprint } from './geo';
import type { Vec3 } from './types';

export interface GeoPoint {
  longitude: number;
  latitude: number;
  height: number;
}

export type Face = 'front' | 'right' | 'back' | 'left' | 'roof';
export const SIDES: Face[] = ['front', 'right', 'back', 'left'];
export const ALL_FACES: Face[] = [...SIDES, 'roof'];

/** The marked structure: a box standing on `center`, which carries the base height. */
export interface TargetBox {
  center: GeoPoint;
  width: number;
  depth: number;
  height: number;
  rotation: number;
}

export interface InspectionSettings {
  faces: Face[];
  /** Distance from each surface to the camera, in metres. */
  standoff: number;
  /** Fraction shared by neighbouring images. */
  overlap: number;
  horizontal_fov: number;
  /** Image width divided by height. */
  aspect: number;
  /** Hold at each viewpoint, in seconds. */
  dwell: number;
  /** Lowest camera height above the base, in metres. */
  min_height: number;
  /** Image width in pixels; only used to estimate the detail. */
  image_width: number;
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

/** Map selections: ground, top, footprint corners, takeoff and landing. */
export type Pick = 'base' | 'roof' | 'corner' | 'takeoff' | 'landing';
export type Stage = 'editing' | 'planning' | 'planned' | 'error';

export interface InspectionState {
  readonly stage: Stage;
  readonly version: number;
  readonly selecting: Pick | null;
  readonly base: GeoPoint | null;
  readonly target: TargetBox | null;
  /** Corners traced so far while `selecting` is `corner`. */
  readonly corners: GeoPoint[];
  readonly takeoff: GeoPoint | null;
  readonly landing: GeoPoint | null;
  readonly landAtTakeoff: boolean;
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
  aspect: { min: 0.5, max: 2.5 },
  dwell: { min: 0.1, max: 10 },
  min_height: { min: 1, max: 50 },
  image_width: { min: 640, max: 12_000 },
} as const;

export const DEFAULT_SETTINGS: InspectionSettings = {
  faces: [...ALL_FACES],
  standoff: 10,
  overlap: 0.7,
  horizontal_fov: 84,
  aspect: 4 / 3,
  dwell: 1,
  min_height: 2,
  image_width: 5280,
};
export const DEFAULT_FOOTPRINT = 15;

export function createInspection(): InspectionState {
  return {
    stage: 'editing',
    version: 0,
    selecting: 'base',
    base: null,
    target: null,
    corners: [],
    takeoff: null,
    landing: null,
    landAtTakeoff: true,
    settings: { ...DEFAULT_SETTINGS, faces: [...ALL_FACES] },
    plan: null,
    error: '',
    notice: '',
  };
}

export function resetInspection(state: InspectionState): InspectionState {
  return { ...createInspection(), version: state.version + 1 };
}

const busy = (state: InspectionState) => state.stage === 'planning';

/** Apply a change to the mission: clears the plan and any error. */
function invalidate(state: InspectionState, changes: Partial<InspectionState>): InspectionState {
  return {
    ...state,
    selecting: state.selecting,
    ...changes,
    stage: 'editing',
    plan: null,
    error: '',
    notice: '',
    version: state.version + 1,
  };
}

/** Make `pick` the one active map selection. Nothing changes until a point is chosen. */
export function beginPick(state: InspectionState, pick: Pick): InspectionState {
  if (busy(state)) return state;
  if ((pick === 'roof' && !state.base) || (pick === 'corner' && !state.target)) return state;
  return { ...state, selecting: pick, corners: [], notice: '' };
}

export function cancelPick(state: InspectionState): InspectionState {
  if (state.selecting === null && !state.corners.length && !state.notice) return state;
  return { ...state, selecting: null, corners: [], notice: '' };
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);

export function selectPoint(state: InspectionState, point: GeoPoint): InspectionState {
  if (!state.selecting || busy(state) || !isGeoPoint(point)) return state;
  const at = { ...point };
  switch (state.selecting) {
    case 'base': {
      // Moving the ground keeps a marked box's top where it was.
      const old = state.target;
      const target = old && {
        ...old,
        center: { ...old.center, height: at.height },
        height: clamp(
          old.center.height + old.height - at.height,
          LIMITS.height.min,
          LIMITS.height.max,
        ),
      };
      return invalidate(state, { base: at, target, selecting: old ? null : 'roof' });
    }
    case 'roof': {
      const base = state.base;
      if (!base) return state;
      const height = at.height - base.height;
      if (height < LIMITS.height.min)
        return {
          ...state,
          notice: 'Tap the top of the structure. It must be at least 1 m above the ground.',
        };
      if (height > LIMITS.height.max)
        return {
          ...state,
          notice: 'That point is more than 120 m above the ground. Tap the top of the structure.',
        };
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
    case 'corner': {
      const target = state.target;
      if (!target) return state;
      const corners = [...state.corners, at];
      if (corners.length < 3) return { ...state, corners, notice: '' };
      const [a, b, c] = corners;
      const shape = traceFootprint(a, b, c);
      if (shape.width < LIMITS.size.min || shape.depth < LIMITS.size.min)
        return {
          ...state,
          corners: [],
          notice: 'Those corners are too close together. Start again from the first corner.',
        };
      if (shape.width > LIMITS.size.max || shape.depth > LIMITS.size.max)
        return {
          ...state,
          corners: [],
          notice: 'Each wall can be at most 150 m long. Start again from the first corner.',
        };
      return invalidate(state, {
        target: {
          ...target,
          center: { ...shape.center, height: target.center.height },
          width: shape.width,
          depth: shape.depth,
          rotation: shape.rotation,
        },
        corners: [],
        selecting: null,
      });
    }
    case 'takeoff':
      return invalidate(state, {
        takeoff: at,
        landing: state.landAtTakeoff ? at : state.landing,
        selecting: state.landAtTakeoff || state.landing ? null : 'landing',
      });
    case 'landing':
      return invalidate(state, { landing: at, selecting: null });
  }
}

/** Land where the drone took off, or choose a separate landing point. */
export function setLandAtTakeoff(state: InspectionState, enabled: boolean): InspectionState {
  if (busy(state) || enabled === state.landAtTakeoff) return state;
  return invalidate(state, {
    landAtTakeoff: enabled,
    landing: enabled ? state.takeoff : null,
    selecting: enabled ? null : state.takeoff ? 'landing' : state.selecting,
  });
}

/** Adjust the marked box. Values are clamped to the supported ranges. */
export function updateTarget(
  state: InspectionState,
  patch: Partial<Omit<TargetBox, 'center'>>,
): InspectionState {
  const old = state.target;
  if (!old || busy(state)) return state;
  const merged = { ...old, ...patch };
  const rotation = finite(merged.rotation, old.rotation);
  const target: TargetBox = {
    center: old.center,
    width: clamp(finite(merged.width, old.width), LIMITS.size.min, LIMITS.size.max),
    depth: clamp(finite(merged.depth, old.depth), LIMITS.size.min, LIMITS.size.max),
    height: clamp(finite(merged.height, old.height), LIMITS.height.min, LIMITS.height.max),
    // Wrap rather than clamp, so turning past ±180° keeps going.
    rotation: ((((rotation + 180) % 360) + 360) % 360) - 180,
  };
  return invalidate(state, { target });
}

/** Move the box `east` and `north` metres. */
export function nudgeTarget(state: InspectionState, east: number, north: number): InspectionState {
  const old = state.target;
  if (!old || busy(state) || !Number.isFinite(east) || !Number.isFinite(north)) return state;
  const moved = fromLocal(old.center, east, north);
  return invalidate(state, { target: { ...old, center: { ...old.center, ...moved } } });
}

/** How far the box centre has moved from where its top was tapped, in metres east and north. */
export function offsetFrom(origin: GeoPoint, point: GeoPoint): [number, number] {
  return toLocal(origin, point);
}

export function updateSettings(
  state: InspectionState,
  patch: Partial<InspectionSettings>,
): InspectionState {
  if (busy(state)) return state;
  const merged = { ...state.settings, ...patch };
  const bounded = (key: keyof typeof LIMITS & keyof InspectionSettings) =>
    clamp(
      finite(merged[key] as number, state.settings[key] as number),
      LIMITS[key].min,
      LIMITS[key].max,
    );
  const chosen = new Set(merged.faces);
  const settings: InspectionSettings = {
    faces: ALL_FACES.filter((face) => chosen.has(face)),
    standoff: bounded('standoff'),
    overlap: bounded('overlap'),
    horizontal_fov: bounded('horizontal_fov'),
    aspect: bounded('aspect'),
    dwell: bounded('dwell'),
    min_height: bounded('min_height'),
    image_width: Math.round(bounded('image_width')),
  };
  return invalidate(state, { settings });
}

export function toggleFace(state: InspectionState, face: Face): InspectionState {
  const faces = state.settings.faces;
  return updateSettings(state, {
    faces: faces.includes(face) ? faces.filter((f) => f !== face) : [...faces, face],
  });
}

export function canPlan(state: InspectionState): boolean {
  return (
    (state.stage === 'editing' || state.stage === 'error') &&
    !!state.target &&
    isGeoPoint(state.takeoff) &&
    isGeoPoint(state.landing) &&
    state.settings.faces.length > 0
  );
}

/** The planner request for the current selections. */
export function inspectionRequest(state: InspectionState) {
  if (!state.target || !state.takeoff || !state.landing) return null;
  const { standoff, overlap, faces, min_height, dwell, horizontal_fov, aspect } = state.settings;
  return {
    takeoff: state.takeoff,
    landing: state.landing,
    target: state.target,
    settings: { standoff, overlap, faces, min_height, dwell },
    camera: { horizontal_fov, aspect },
  };
}

export interface Estimate {
  /** Approximate number of photos; the planner may merge or skip a few. */
  photos: number;
  /** Image footprint on the surface, metres across and up. */
  footprint: [number, number];
  /** Surface detail in millimetres per pixel. */
  detail: number;
}

/** A quick preview of the inspection before it is planned. */
export function estimate(target: TargetBox | null, settings: InspectionSettings): Estimate {
  const footprint = imageFootprint(settings.standoff, settings.horizontal_fov, settings.aspect);
  const [across, up] = footprint;
  let photos = 0;
  if (target) {
    const spans: Record<Face, [number, number]> = {
      front: [target.width, target.height],
      back: [target.width, target.height],
      right: [target.depth, target.height],
      left: [target.depth, target.height],
      roof: [target.width, target.depth],
    };
    for (const face of settings.faces) {
      const [length, height] = spans[face];
      photos +=
        stationCount(length, across, settings.overlap) * stationCount(height, up, settings.overlap);
    }
  }
  return { photos, footprint, detail: (across / settings.image_width) * 1000 };
}

export function beginPlanning(state: InspectionState): InspectionState {
  if (!canPlan(state)) return state;
  return {
    ...state,
    stage: 'planning',
    selecting: null,
    corners: [],
    version: state.version + 1,
    error: '',
    notice: '',
  };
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

const CORNER_PROMPTS = [
  'Tap one corner of the structure.',
  'Tap the next corner along the same wall.',
  'Tap any point on the opposite wall.',
];

/** What a map tap does right now, or an explanation of the last rejected tap. */
export function instruction(state: InspectionState): string {
  if (state.notice) return state.notice;
  switch (state.selecting) {
    case 'base':
      return 'Tap the ground right next to the structure.';
    case 'roof':
      return 'Tap the highest point of the structure.';
    case 'corner':
      return CORNER_PROMPTS[state.corners.length] ?? CORNER_PROMPTS[0];
    case 'takeoff':
      return 'Tap where the drone takes off.';
    case 'landing':
      return 'Tap where the drone lands.';
    default:
      return '';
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

const FACES = new Set<unknown>(ALL_FACES);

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

/** The control centre's steps, in order. */
export const STEPS = [
  { id: 'ground', title: 'Ground', heading: 'Find the structure' },
  { id: 'top', title: 'Height', heading: 'Mark the top' },
  { id: 'shape', title: 'Shape', heading: 'Fit the footprint' },
  { id: 'surfaces', title: 'Surfaces', heading: 'Choose the surfaces' },
  { id: 'camera', title: 'Camera', heading: 'Camera and detail' },
  { id: 'flight', title: 'Flight', heading: 'Takeoff and landing' },
  { id: 'review', title: 'Review', heading: 'Review and plan' },
] as const;
export type StepId = (typeof STEPS)[number]['id'];

/** Whether a step has what the following steps need. */
export function isStepDone(state: InspectionState, step: StepId): boolean {
  switch (step) {
    case 'ground':
      return !!state.base;
    case 'top':
    case 'shape':
    case 'camera':
      return !!state.target;
    case 'surfaces':
      return !!state.target && state.settings.faces.length > 0;
    case 'flight':
      return !!state.takeoff && !!state.landing;
    case 'review':
      return !!state.plan;
  }
}

/** A step can be opened once every earlier step is done. */
export function canOpenStep(state: InspectionState, index: number): boolean {
  return STEPS.slice(0, Math.max(0, index)).every((step) => isStepDone(state, step.id));
}

/** The map selection a step starts with, if it still needs one. */
export function pickForStep(state: InspectionState, step: StepId): Pick | null {
  switch (step) {
    case 'ground':
      return state.base ? null : 'base';
    case 'top':
      return state.target ? null : 'roof';
    case 'flight':
      return !state.takeoff ? 'takeoff' : !state.landing ? 'landing' : null;
    default:
      return null;
  }
}
