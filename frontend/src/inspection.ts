/**
 * Operator workflow for an inspection mission, as a pure state machine.
 *
 * The control centre walks through it one step at a time: mark the ground, shape
 * the structure from blocks, choose the surfaces and camera, place takeoff and
 * landing, then plan and play the flight. Only one map selection is active at a
 * time (`selecting`).
 *
 * Every edit increments `version` and clears the plan, so late planner replies
 * for an older request are ignored.
 */
import { modelBlocks } from './building';
import type { BuildingModel } from './building';
import { imageFootprint, stationCount, toLocal, traceFootprint } from './geo';
import {
  ALL_FACES,
  BLOCK_LIMITS,
  SIDES,
  alignRectangle,
  blockBounds,
  clampBlock,
  exposedRegions,
  isExposed,
  outlineToRectangles,
  rotateFromEnu,
  subtract,
  wrapDegrees,
} from './shape';
import type { Block, Face, GeoPoint, Rectangle, Structure } from './shape';
import type { Vec3 } from './types';

export { ALL_FACES, SIDES };
export type { Block, Face, GeoPoint, Structure };

export interface InspectionSettings {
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
  /** Index of the block in the request. */
  block?: number;
  capture_time: number;
}

export interface FaceCoverage {
  face: Face;
  block?: number;
  fraction: number;
  origin: Vec3;
  u: Vec3;
  v: Vec3;
  cell_width: number;
  cell_height: number;
  columns: number;
  rows: number;
  views: number[];
  /** Cells inside another block, which are not counted. */
  hidden?: boolean[];
}

export interface InspectionPlan {
  origin: GeoPoint;
  geometry: 'free_space' | 'site_model';
  site_label: string;
  camera: { horizontal_fov: number; vertical_fov: number; aspect: number };
  settings: { standoff: number; overlap: number; dwell: number };
  viewpoints: Viewpoint[];
  skipped_viewpoints: number;
  reference: PoseSample[];
  waypoints: Vec3[];
  distance: number;
  duration: number;
  coverage: { fraction: number; faces: FaceCoverage[] };
}

/**
 * Map selections. `building` looks up the tapped building's outline; `box` and
 * `cut` take three taps (two ends of one wall, then the opposite wall);
 * `outline` takes corners until the first one is tapped again.
 */
export type Pick = 'base' | 'building' | 'box' | 'outline' | 'cut' | 'takeoff' | 'landing';
export type Tool = 'building' | 'box' | 'outline' | 'cut';
export type Stage = 'editing' | 'planning' | 'planned' | 'error';

export interface ModelDisplay {
  show: boolean;
  blocks: boolean;
  xray: boolean;
}

export interface InspectionState {
  readonly stage: Stage;
  readonly version: number;
  readonly selecting: Pick | null;
  readonly base: GeoPoint | null;
  readonly structure: Structure | null;
  /** The block being edited; selecting one does not change the plan. */
  readonly selected: string | null;
  readonly nextBlock: number;
  /** Points tapped so far for a box, an outline or a cut. */
  readonly corners: GeoPoint[];
  /** Whether the buildings of the drawn area are being looked up. */
  readonly lookingUp: boolean;
  /** The area drawn around the buildings to inspect, once it is closed. */
  readonly area: GeoPoint[] | null;
  /** Data source credit for the current shape, when it came from a lookup. */
  readonly credit: string;
  /** The building reconstructed from OpenStreetMap, when one was looked up. */
  readonly model: BuildingModel | null;
  /** The blocks made from the model, which follow it when it is rebuilt. */
  readonly modelBlocks: readonly string[];
  /** Whether the model was edited since its blocks were made. */
  readonly modelChanged: boolean;
  /** The part and surface of the model being inspected. */
  readonly modelPart: string | null;
  readonly modelSurface: string | null;
  /** What the map shows while shaping: the model, the blocks, and the model over the 3D map. */
  readonly modelDisplay: ModelDisplay;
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
  size: BLOCK_LIMITS.size,
  height: BLOCK_LIMITS.height,
  base: BLOCK_LIMITS.base,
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
  standoff: 10,
  overlap: 0.7,
  horizontal_fov: 84,
  aspect: 4 / 3,
  dwell: 1,
  min_height: 2,
  image_width: 5280,
};
/** Most photos the planner accepts in one inspection. */
export const MAX_PHOTOS = 400;
/** Height given to a shape whose taps were not on its roof. */
export const DEFAULT_HEIGHT = 10;
/** Tapping within this distance of the first outline corner closes the outline, in metres. */
export const CLOSE_DISTANCE = 2;

export function createInspection(): InspectionState {
  return {
    stage: 'editing',
    version: 0,
    selecting: 'base',
    base: null,
    structure: null,
    selected: null,
    nextBlock: 1,
    corners: [],
    lookingUp: false,
    area: null,
    credit: '',
    model: null,
    modelBlocks: [],
    modelChanged: false,
    modelPart: null,
    modelSurface: null,
    modelDisplay: { show: true, blocks: false, xray: false },
    takeoff: null,
    landing: null,
    landAtTakeoff: true,
    settings: { ...DEFAULT_SETTINGS },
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
    ...changes,
    stage: 'editing',
    plan: null,
    error: '',
    notice: '',
    version: state.version + 1,
  };
}

const notice = (state: InspectionState, text: string, changes: Partial<InspectionState> = {}) => ({
  ...state,
  ...changes,
  notice: text,
});

/** Make `pick` the one active map selection. Nothing changes until a point is chosen. */
export function beginPick(state: InspectionState, pick: Pick): InspectionState {
  if (busy(state) || state.lookingUp) return state;
  const needsGround = pick === 'building' || pick === 'box' || pick === 'outline';
  if ((needsGround && !state.base) || (pick === 'cut' && !state.structure?.blocks.length))
    return state;
  return { ...state, selecting: pick, corners: [], notice: '' };
}

export function cancelPick(state: InspectionState): InspectionState {
  if (state.selecting === null && !state.corners.length && !state.notice) return state;
  return { ...state, selecting: null, corners: [], notice: '' };
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const finite = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);

/** Height of a shape from its taps: the highest tap, when it is clearly above the ground. */
function tappedHeight(state: InspectionState, corners: GeoPoint[], ground: number): number {
  const top = Math.max(...corners.map((point) => point.height)) - ground;
  if (top >= 2) return clamp(top, LIMITS.height.min, LIMITS.height.max);
  const current = state.structure?.blocks.find((block) => block.id === state.selected);
  return current ? current.base + current.height : DEFAULT_HEIGHT;
}

/**
 * Adds footprint rectangles to the structure, standing on the ground or raised
 * by `bases`, with the given heights. Starts a structure in the given frame when
 * there is none.
 */
export function addRectangles(
  state: InspectionState,
  frame: { center: GeoPoint; rotation: number },
  rectangles: Rectangle[],
  heights: number[],
  credit = '',
  bases: number[] = [],
): InspectionState {
  if (busy(state)) return state;
  const existing = state.structure?.blocks ?? [];
  if (!rectangles.length || existing.length + rectangles.length > BLOCK_LIMITS.count)
    return notice(state, `A structure can have at most ${BLOCK_LIMITS.count} blocks.`, {
      corners: [],
      lookingUp: false,
    });
  let next = state.nextBlock;
  const blocks = rectangles.map((rectangle, i) =>
    clampBlock({
      id: `b${next++}`,
      ...rectangle,
      base: bases[i] ?? 0,
      height: heights[i] ?? DEFAULT_HEIGHT,
      faces: [...ALL_FACES],
    }),
  );
  const structure: Structure = state.structure
    ? { ...state.structure, blocks: [...existing, ...blocks] }
    : { center: frame.center, rotation: wrapDegrees(frame.rotation), blocks };
  return invalidate(state, {
    structure,
    selected: blocks[0].id,
    nextBlock: next,
    corners: [],
    selecting: null,
    lookingUp: false,
    credit: credit || state.credit,
  });
}

function traced(state: InspectionState, corners: GeoPoint[]): Rectangle | string {
  const [a, b, c] = corners;
  const shape = traceFootprint(a, b, c);
  if (shape.width < LIMITS.size.min || shape.depth < LIMITS.size.min)
    return 'Those points are too close together. Start again from the first corner.';
  if (shape.width > LIMITS.size.max || shape.depth > LIMITS.size.max)
    return 'Each wall can be at most 150 m long. Start again from the first corner.';
  if (!state.structure) return { x: 0, y: 0, width: shape.width, depth: shape.depth };
  return alignRectangle(state.structure, shape.center, shape.width, shape.depth, shape.rotation);
}

/** Finishes the outline being tapped and turns it into blocks. */
export function finishOutline(state: InspectionState): InspectionState {
  if (state.selecting === 'building') return finishArea(state);
  if (state.selecting !== 'outline' || !state.base) return state;
  if (state.corners.length < 3) return notice(state, 'Tap at least three corners.');
  const room = BLOCK_LIMITS.count - (state.structure?.blocks.length ?? 0);
  const { center, rotation, rectangles } = outlineToRectangles(
    state.corners,
    state.base,
    state.structure,
    room,
  );
  const height = tappedHeight(state, state.corners, state.base.height);
  return addRectangles(
    state,
    { center, rotation },
    rectangles,
    rectangles.map(() => height),
  );
}

export function selectPoint(state: InspectionState, point: GeoPoint): InspectionState {
  if (!state.selecting || busy(state) || !isGeoPoint(point)) return state;
  const at = { ...point };
  switch (state.selecting) {
    case 'base': {
      // Moving the ground keeps the structure's tops where they were.
      const old = state.structure;
      const delta = old ? old.center.height - at.height : 0;
      const structure = old && {
        ...old,
        center: { ...old.center, height: at.height },
        blocks: old.blocks.map((block) =>
          clampBlock(
            block.base === 0
              ? { ...block, height: block.height + delta }
              : { ...block, base: block.base + delta },
          ),
        ),
      };
      return invalidate(state, { base: at, structure, selecting: null });
    }
    case 'building': {
      // Corners of the area around the buildings; the first one again closes it.
      const first = state.corners[0];
      if (state.corners.length >= 3 && first) {
        const [east, north] = toLocal(first, at);
        if (Math.hypot(east, north) <= CLOSE_DISTANCE) return finishArea(state);
      }
      if (state.corners.length >= MAX_AREA_CORNERS) return finishArea(state);
      return { ...state, corners: [...state.corners, at], notice: '' };
    }
    case 'box':
    case 'cut': {
      const corners = [...state.corners, at];
      if (corners.length < 3) return { ...state, corners, notice: '' };
      const rectangle = traced(state, corners);
      if (typeof rectangle === 'string') return notice(state, rectangle, { corners: [] });
      if (state.selecting === 'box') {
        const height = tappedHeight(state, corners, state.base?.height ?? at.height);
        const frame = {
          center: {
            ...traceFootprint(corners[0], corners[1], corners[2]).center,
            height: state.base?.height ?? at.height,
          },
          rotation: traceFootprint(corners[0], corners[1], corners[2]).rotation,
        };
        return addRectangles(state, frame, [rectangle], [height]);
      }
      return cutStructure(state, rectangle);
    }
    case 'outline': {
      const first = state.corners[0];
      if (state.corners.length >= 3 && first) {
        const [east, north] = toLocal(first, at);
        if (Math.hypot(east, north) <= CLOSE_DISTANCE) return finishOutline(state);
      }
      if (state.corners.length >= 64) return finishOutline(state);
      return { ...state, corners: [...state.corners, at], notice: '' };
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

/** Removes a footprint rectangle, through the full height, from every block. */
function cutStructure(state: InspectionState, rectangle: Rectangle): InspectionState {
  const structure = state.structure;
  if (!structure) return state;
  const cutter = {
    min: [rectangle.x - rectangle.width / 2, rectangle.y - rectangle.depth / 2, -1] as Vec3,
    max: [rectangle.x + rectangle.width / 2, rectangle.y + rectangle.depth / 2, 1000] as Vec3,
  };
  let next = state.nextBlock;
  let changed = false;
  const blocks: Block[] = [];
  for (const block of structure.blocks) {
    const pieces = subtract(block, cutter);
    if (pieces.length === 1 && pieces[0] === block) {
      blocks.push(block);
      continue;
    }
    changed = true;
    for (const piece of pieces) blocks.push(clampBlock({ ...piece, id: `b${next++}` }));
  }
  if (!changed) return notice(state, 'That cut misses the structure. Try again.', { corners: [] });
  if (blocks.length > BLOCK_LIMITS.count)
    return notice(state, `The cut would need more than ${BLOCK_LIMITS.count} blocks.`, {
      corners: [],
    });
  if (!blocks.length)
    return notice(state, 'That cut would remove the whole structure. Delete it instead.', {
      corners: [],
    });
  return invalidate(state, {
    structure: { ...structure, blocks },
    selected: blocks.some((block) => block.id === state.selected) ? state.selected : blocks[0].id,
    nextBlock: next,
    corners: [],
    selecting: null,
  });
}

/** Most corners of a drawn area. */
export const MAX_AREA_CORNERS = 64;

/** Closes the drawn area and starts looking up its buildings. */
export function finishArea(state: InspectionState): InspectionState {
  if (state.selecting !== 'building' || busy(state) || !state.base) return state;
  if (state.corners.length < 3)
    return notice(state, 'Tap at least three corners around the building.');
  return {
    ...state,
    area: state.corners,
    corners: [],
    selecting: null,
    lookingUp: true,
    notice: '',
  };
}

/** Looks up the same area again, from another source. */
export function beginLookup(state: InspectionState): InspectionState {
  if (!state.area || busy(state) || state.lookingUp) return state;
  return { ...state, lookingUp: true, notice: '' };
}

/** Ends a lookup that found nothing usable, with an explanation. */
export function failLookup(state: InspectionState, message: string): InspectionState {
  if (!state.lookingUp) return state;
  return { ...state, lookingUp: false, notice: message };
}

/** Make a block the one being edited. Does not affect the plan. */
export function selectBlock(state: InspectionState, id: string | null): InspectionState {
  if (id === state.selected) return state;
  if (id !== null && !state.structure?.blocks.some((block) => block.id === id)) return state;
  return { ...state, selected: id };
}

function changeBlocks(
  state: InspectionState,
  change: (blocks: Block[]) => Block[],
  extra: Partial<InspectionState> = {},
): InspectionState {
  const structure = state.structure;
  if (!structure || busy(state)) return state;
  const blocks = change(structure.blocks);
  if (!blocks.length)
    return invalidate(state, {
      structure: null,
      selected: null,
      credit: '',
      ...NO_MODEL,
      ...extra,
    });
  return invalidate(state, { structure: { ...structure, blocks }, ...extra });
}

type Measure = 'x' | 'y' | 'width' | 'depth' | 'base' | 'height';
export type BlockPatch = Partial<Record<Measure, number>>;

/** Adjust one block. Values are clamped to the supported ranges. */
export function updateBlock(
  state: InspectionState,
  id: string,
  patch: BlockPatch,
): InspectionState {
  return changeBlocks(state, (blocks) =>
    blocks.map((block) => {
      if (block.id !== id) return block;
      const merged = { ...block };
      for (const [key, value] of Object.entries(patch) as [Measure, number][])
        merged[key] = finite(value, block[key]);
      // A taller block grows up to the ceiling rather than sinking.
      if (patch.height !== undefined)
        merged.height = Math.min(merged.height, BLOCK_LIMITS.top - merged.base);
      return clampBlock(merged);
    }),
  );
}

/** Move one block `east` and `north` metres on the map. */
export function nudgeBlock(
  state: InspectionState,
  id: string,
  east: number,
  north: number,
): InspectionState {
  const block = state.structure?.blocks.find((b) => b.id === id);
  if (!block || !state.structure || !Number.isFinite(east) || !Number.isFinite(north)) return state;
  const [dx, dy] = rotateFromEnu(state.structure.rotation, east, north);
  return updateBlock(state, id, { x: block.x + dx, y: block.y + dy });
}

/** Turn the whole structure about its origin. */
export function rotateStructure(state: InspectionState, rotation: number): InspectionState {
  const structure = state.structure;
  if (!structure || busy(state) || !Number.isFinite(rotation)) return state;
  return invalidate(state, { structure: { ...structure, rotation: wrapDegrees(rotation) } });
}

/** Adds a block on top of one, smaller, so a setback or a roof structure can be shaped. */
export function stackBlock(state: InspectionState, id: string): InspectionState {
  const below = state.structure?.blocks.find((block) => block.id === id);
  if (!below) return state;
  const base = below.base + below.height;
  if (base > LIMITS.base.max)
    return notice(state, 'There is no room above this block below 120 m.');
  if ((state.structure?.blocks.length ?? 0) >= BLOCK_LIMITS.count)
    return notice(state, `A structure can have at most ${BLOCK_LIMITS.count} blocks.`);
  const block = clampBlock({
    ...below,
    id: `b${state.nextBlock}`,
    width: Math.max(LIMITS.size.min, below.width * 0.6),
    depth: Math.max(LIMITS.size.min, below.depth * 0.6),
    base,
    height: Math.min(DEFAULT_HEIGHT / 2, BLOCK_LIMITS.top - base),
  });
  return changeBlocks(state, (blocks) => [...blocks, block], {
    selected: block.id,
    nextBlock: state.nextBlock + 1,
  });
}

/** Copies a block and places the copy right beside it. */
export function duplicateBlock(state: InspectionState, id: string): InspectionState {
  const source = state.structure?.blocks.find((block) => block.id === id);
  if (!source) return state;
  if ((state.structure?.blocks.length ?? 0) >= BLOCK_LIMITS.count)
    return notice(state, `A structure can have at most ${BLOCK_LIMITS.count} blocks.`);
  const block = clampBlock({ ...source, id: `b${state.nextBlock}`, x: source.x + source.width });
  return changeBlocks(state, (blocks) => [...blocks, block], {
    selected: block.id,
    nextBlock: state.nextBlock + 1,
  });
}

export function deleteBlock(state: InspectionState, id: string): InspectionState {
  const blocks = state.structure?.blocks ?? [];
  const index = blocks.findIndex((block) => block.id === id);
  if (index < 0) return state;
  const rest = blocks.filter((block) => block.id !== id);
  return changeBlocks(state, () => rest, {
    selected: rest[Math.min(index, rest.length - 1)]?.id ?? null,
  });
}

/** Removes every block, and the model, to start the shape again. */
export function clearStructure(state: InspectionState): InspectionState {
  if (!state.structure || busy(state)) return state;
  return invalidate(state, { structure: null, selected: null, credit: '', ...NO_MODEL });
}

const NO_MODEL = {
  area: null,
  model: null,
  modelBlocks: [],
  modelChanged: false,
  modelPart: null,
  modelSurface: null,
} as const;

/**
 * Adds a reconstructed building: its blocks join the structure (in its frame,
 * when there is one) and the model replaces any earlier one. Blocks made from an
 * earlier model stay, as ordinary blocks.
 */
export function addModel(
  state: InspectionState,
  model: BuildingModel,
  credit: string,
): InspectionState {
  if (busy(state)) return state;
  const room = BLOCK_LIMITS.count - (state.structure?.blocks.length ?? 0);
  const made = modelBlocks(model, room, state.structure ?? undefined);
  if (!made)
    return notice(state, `A structure can have at most ${BLOCK_LIMITS.count} blocks.`, {
      corners: [],
      lookingUp: false,
    });
  return withModel(state, model, made, credit);
}

/** Adds the model's blocks with `addRectangles` and remembers which they are. */
function withModel(
  state: InspectionState,
  model: BuildingModel,
  made: NonNullable<ReturnType<typeof modelBlocks>>,
  credit: string,
): InspectionState {
  const first = state.nextBlock;
  const next = addRectangles(state, made, made.rectangles, made.heights, credit, made.bases);
  if (next.nextBlock === first) return next;
  const ids = Array.from({ length: next.nextBlock - first }, (_, i) => `b${first + i}`);
  return {
    ...next,
    model,
    modelBlocks: ids,
    modelChanged: false,
    modelPart: null,
    modelSurface: null,
  };
}

/**
 * Keeps a model whose blocks were made another way (from heights measured on the
 * 3D map): the newest `count` blocks are its blocks.
 */
export function attachModel(
  state: InspectionState,
  model: BuildingModel,
  count: number,
): InspectionState {
  const blocks = state.structure?.blocks ?? [];
  return {
    ...state,
    model,
    modelBlocks: blocks.slice(Math.max(0, blocks.length - count)).map((block) => block.id),
    modelChanged: false,
    modelPart: null,
    modelSurface: null,
  };
}

/** Replaces the model after an edit. The blocks keep their shape until rebuilt. */
export function editModel(state: InspectionState, model: BuildingModel): InspectionState {
  if (!state.model || busy(state)) return state;
  return { ...state, model, modelChanged: true };
}

/** Chooses the part, and optionally the surface, to inspect in the model panel. */
export function selectModel(
  state: InspectionState,
  part: string | null,
  surface: string | null = null,
): InspectionState {
  if (!state.model) return state;
  if (part !== null && !state.model.parts.some((p) => p.id === part)) return state;
  return { ...state, modelPart: part, modelSurface: part === null ? null : surface };
}

/** Changes what the map shows. Blocks are always shown when there is no model to see. */
export function setModelDisplay(
  state: InspectionState,
  patch: Partial<ModelDisplay>,
): InspectionState {
  const display = { ...state.modelDisplay, ...patch };
  return { ...state, modelDisplay: display };
}

/** Replaces the model, and the blocks made from it, with one from another source. */
export function replaceModel(
  state: InspectionState,
  model: BuildingModel,
  credit: string,
): InspectionState {
  if (!state.model) return addModel(state, model, credit);
  return rebuildFromModel({ ...state, model, credit });
}

/** Rebuilds the blocks made from the model so they follow its edits. */
export function rebuildFromModel(state: InspectionState): InspectionState {
  const model = state.model;
  if (!model || busy(state)) return state;
  const own = new Set(state.modelBlocks);
  const rest = (state.structure?.blocks ?? []).filter((block) => !own.has(block.id));
  const base: InspectionState = {
    ...state,
    structure: rest.length && state.structure ? { ...state.structure, blocks: rest } : null,
  };
  const made = modelBlocks(model, BLOCK_LIMITS.count - rest.length, base.structure ?? undefined);
  if (!made) return notice(state, `A structure can have at most ${BLOCK_LIMITS.count} blocks.`);
  const rebuilt = withModel(base, model, made, state.credit);
  return {
    ...rebuilt,
    modelPart: state.modelPart,
    modelSurface: state.modelSurface,
  };
}

/** Include or skip one face of one block. */
export function toggleSurface(state: InspectionState, id: string, face: Face): InspectionState {
  return changeBlocks(state, (blocks) =>
    blocks.map((block) =>
      block.id !== id
        ? block
        : {
            ...block,
            faces: block.faces.includes(face)
              ? block.faces.filter((f) => f !== face)
              : ALL_FACES.filter((f) => f === face || block.faces.includes(f)),
          },
    ),
  );
}

export type SurfaceSet = 'all' | 'walls' | 'roofs' | 'none';

/** Sets the surfaces of every block at once. */
export function setSurfaces(state: InspectionState, set: SurfaceSet): InspectionState {
  const faces: Record<SurfaceSet, Face[]> = {
    all: [...ALL_FACES],
    walls: [...SIDES],
    roofs: ['roof'],
    none: [],
  };
  return changeBlocks(state, (blocks) => blocks.map((block) => ({ ...block, faces: faces[set] })));
}

/** Every selected surface that is at least partly outside the structure. */
export function selectedSurfaces(
  structure: Structure | null,
): { block: Block; index: number; face: Face }[] {
  if (!structure) return [];
  return structure.blocks.flatMap((block, index) =>
    block.faces
      .filter((face) => isExposed(structure.blocks, index, face))
      .map((face) => ({ block, index, face })),
  );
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
  const settings: InspectionSettings = {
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

export function canPlan(state: InspectionState): boolean {
  return (
    (state.stage === 'editing' || state.stage === 'error') &&
    selectedSurfaces(state.structure).length > 0 &&
    isGeoPoint(state.takeoff) &&
    isGeoPoint(state.landing)
  );
}

/** The planner request for the current selections. */
export function inspectionRequest(state: InspectionState) {
  const structure = state.structure;
  if (!structure || !state.takeoff || !state.landing) return null;
  const { standoff, overlap, min_height, dwell, horizontal_fov, aspect } = state.settings;
  return {
    takeoff: state.takeoff,
    landing: state.landing,
    structure: {
      center: structure.center,
      rotation: structure.rotation,
      blocks: structure.blocks.map(({ x, y, width, depth, base, height, faces }) => ({
        x,
        y,
        width,
        depth,
        base,
        height,
        faces,
      })),
    },
    settings: { standoff, overlap, min_height, dwell },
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

/** A quick preview of the inspection before it is planned, counted as the planner places photos. */
export function estimate(structure: Structure | null, settings: InspectionSettings): Estimate {
  const footprint = imageFootprint(settings.standoff, settings.horizontal_fov, settings.aspect);
  const [across, up] = footprint;
  let photos = 0;
  for (const { index, face } of selectedSurfaces(structure)) {
    for (const region of exposedRegions(structure!.blocks, index, face))
      photos +=
        stationCount(region.s1 - region.s0, across, settings.overlap) *
        stationCount(region.t1 - region.t0, up, settings.overlap);
  }
  return { photos, footprint, detail: (across / settings.image_width) * 1000 };
}

export { blockBounds };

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

const TRACE_PROMPTS = [
  'Tap one corner of the roof edge.',
  'Tap the next corner along the same wall.',
  'Tap any point on the opposite wall.',
];
const CUT_PROMPTS = [
  'Tap one corner of the part to remove.',
  'Tap the next corner along the same edge.',
  'Tap any point on the opposite edge.',
];

/** What a map tap does right now, or an explanation of the last rejected tap. */
export function instruction(state: InspectionState): string {
  if (state.notice) return state.notice;
  if (state.lookingUp) return 'Finding the buildings in the area…';
  switch (state.selecting) {
    case 'base':
      return 'Tap the ground right next to the structure.';
    case 'building':
      return state.corners.length < 3
        ? `Tap corner ${state.corners.length + 1} of the area around the building, seen from above.`
        : 'Tap the next corner, or the first one to finish the area.';
    case 'box':
      return TRACE_PROMPTS[state.corners.length] ?? TRACE_PROMPTS[0];
    case 'cut':
      return CUT_PROMPTS[state.corners.length] ?? CUT_PROMPTS[0];
    case 'outline':
      return state.corners.length < 3
        ? `Tap corner ${state.corners.length + 1} of the roof edge.`
        : 'Tap the next corner, or the first one to finish.';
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
    (value.block === undefined || Number.isInteger(value.block)) &&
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
    value.views.every((count) => Number.isInteger(count) && count >= 0) &&
    (value.block === undefined || Number.isInteger(value.block)) &&
    (value.hidden === undefined ||
      (Array.isArray(value.hidden) &&
        value.hidden.length === value.views.length &&
        value.hidden.every((cell) => typeof cell === 'boolean')))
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
  { id: 'shape', title: 'Shape', heading: 'Shape the structure' },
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
    case 'shape':
    case 'camera':
      return !!state.structure?.blocks.length;
    case 'surfaces':
      return selectedSurfaces(state.structure).length > 0;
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

/**
 * The map selection a step starts with, if it still needs one. The shape step
 * starts with the building lookup when it is available, otherwise with a box.
 */
export function pickForStep(state: InspectionState, step: StepId, lookup = false): Pick | null {
  switch (step) {
    case 'ground':
      return state.base ? null : 'base';
    case 'shape':
      return state.structure ? null : lookup ? 'building' : 'box';
    case 'flight':
      return !state.takeoff ? 'takeoff' : !state.landing ? 'landing' : null;
    default:
      return null;
  }
}
