/**
 * Planner input built from a reconstructed building and its surroundings: what
 * to inspect, what to avoid and what flies. Everything shares the target's
 * local frame (metres east, north and up of its ground point), so the planner
 * needs no geodesy.
 *
 * - The target is the building model's outer shell (`surfacesJson`), with the
 *   surfaces to scan listed by id.
 * - The surroundings are the buildings around it, rebuilt with the same
 *   reconstruction, as closed shells the planner can treat as obstacles and
 *   use for sight-line checks. The ground is the plane z = 0.
 * - The drone is a sphere with speed, acceleration and turn-rate limits and a
 *   pinhole camera on a pitching gimbal.
 */
import { buildModel, drawnParts, levels, modelSurfaces, updatePart } from './building';
import type { BuildingData, BuildingModel, Surface } from './building';
import { frame } from './modelExport';
import { covers, ringDistance } from './polygon';
import type { P2 } from './polygon';
import type { GeoPoint } from './shape';
import type { Vec3 } from './types';

export const INPUT_FORMAT = 'drone-traj.inspection-input';
export const SURROUNDINGS_FORMAT = 'drone-traj.surroundings';
export const INPUT_VERSION = 1;

/**
 * Height given to a surrounding part with no height or levels mapped. The
 * reconstruction's 10 m default suits a model to look at; an obstacle should
 * err high. 25 m is above the eaves and most ridges of a European old town.
 */
export const CONSERVATIVE_HEIGHT = 25;

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const roundVec = (v: Vec3, digits = 3) => v.map((x) => round(x, digits)) as Vec3;

/**
 * A camera from its datasheet: sensor, lens and image size. The planner uses
 * the pinhole model these give: field of view, and the size of one pixel on a
 * surface (ground sample distance, GSD) at any range and incidence.
 */
export interface CameraSpec {
  model: string;
  /** Active sensor area, in millimetres. */
  sensor_width: number;
  sensor_height: number;
  /** True focal length, in millimetres. */
  focal_length: number;
  /** Image size, in pixels. */
  image_width: number;
  image_height: number;
  /** Shortest exposure with the mechanical shutter, in seconds. */
  min_exposure: number;
  /** Closest focus distance, in metres. */
  min_focus: number;
  /** Gimbal pitch range in degrees, negative looking down. */
  pitch_range: [number, number];
  /** Degrees per second. */
  max_pitch_rate: number;
  /** Whether the gimbal can pan; when not, the aircraft yaws to aim the camera. */
  pan: boolean;
}

/** A camera as the planner reads it: its datasheet values and what follows from them. */
export interface Camera extends CameraSpec {
  horizontal_fov: number;
  vertical_fov: number;
  diagonal_fov: number;
  aspect: number;
  /** Millimetres per pixel on a surface one metre away, seen head-on. */
  gsd_at_1m: number;
}

const degrees = (radians: number) => (radians * 180) / Math.PI;
const fov = (size: number, focal: number) => round(degrees(2 * Math.atan(size / 2 / focal)), 2);

/** Adds the fields of view and the GSD per metre to a camera's datasheet values. */
export function camera(spec: CameraSpec): Camera {
  const { sensor_width: w, sensor_height: h, focal_length: f } = spec;
  return {
    ...spec,
    horizontal_fov: fov(w, f),
    vertical_fov: fov(h, f),
    diagonal_fov: fov(Math.hypot(w, h), f),
    aspect: round(spec.image_width / spec.image_height, 4),
    gsd_at_1m: round((w / spec.image_width / f) * 1000, 4),
  };
}

/**
 * Millimetres per pixel on a surface `range` metres away whose normal makes
 * `incidence` degrees with the view ray. Along the tilt the pixel stretches by
 * 1 / cos(incidence).
 */
export function gsd(cam: Camera, range: number, incidence = 0): number {
  return (cam.gsd_at_1m * range) / Math.cos((incidence * Math.PI) / 180);
}

/** Stand-off that gives `target` millimetres per pixel on a surface seen head-on. */
export const standoffFor = (cam: Camera, target: number) => target / cam.gsd_at_1m;

/**
 * The wide camera of the DJI Matrice 4E, DJI's current enterprise mapping and
 * inspection drone and the successor of the Mavic 3 Enterprise, which has the
 * same camera. Datasheet: 4/3-inch CMOS, 20 MP, 5280 × 3956, 24 mm equivalent,
 * 84° field of view (the diagonal), mechanical shutter 2–1/2000 s, focus from
 * 1 m, gimbal tilt −90° to +35° at up to 100°/s, pan not controllable
 * (enterprise.dji.com/matrice-4-series/specs). A 4/3-inch sensor is 17.3 ×
 * 13.0 mm, and 84° across its diagonal gives a 12.0 mm lens: 24 mm divided by
 * the crop factor of 2.
 */
export const MATRICE_4E_WIDE: Camera = camera({
  model: 'DJI Matrice 4E wide camera',
  sensor_width: 17.3,
  sensor_height: 13.0,
  focal_length: 12.0,
  image_width: 5280,
  image_height: 3956,
  min_exposure: 1 / 2000,
  min_focus: 1,
  pitch_range: [-90, 35],
  max_pitch_rate: 100,
  pan: false,
});

/** A multirotor for the planner: a sphere with motion limits and one camera. */
export interface Drone {
  name: string;
  /** Radius of the sphere that encloses the airframe and propellers, in metres. */
  radius: number;
  /** Extra distance kept from every obstacle surface beyond the radius, in metres. */
  clearance: number;
  /** Planning limits, in m/s and m/s²; well below what the aircraft can do. */
  max_speed: number;
  max_acceleration: number;
  /** Degrees per second. */
  max_yaw_rate: number;
  /** Flight time the plan may use, in seconds. */
  endurance: number;
  camera: Camera;
}

/**
 * A Matrice 4E as the test drone. Its 438.8 mm wheelbase plus propellers fits
 * in a 0.5 m sphere. GNSS holds it to ±0.5 m, so 2.5 m clearance keeps 2 m
 * after the worst drift. It hovers 42 minutes; the plan may use 30, keeping
 * the rest in reserve. It flies at 21 m/s, but inspection is planned at 3 m/s
 * and 2 m/s². DJI publishes no yaw rate; 45°/s is a conservative assumption.
 */
export const TEST_DRONE: Drone = {
  name: 'DJI Matrice 4E (test model)',
  radius: 0.5,
  clearance: 2.5,
  max_speed: 3,
  max_acceleration: 2,
  max_yaw_rate: 45,
  endurance: 30 * 60,
  camera: MATRICE_4E_WIDE,
};

export interface InspectionSettings {
  /** Distance from the scanned surface to the camera, in metres. */
  standoff: number;
  /** Share of each image that overlaps its neighbours. */
  overlap: number;
  /** Largest angle between the view ray and the surface normal, in degrees. */
  max_incidence: number;
  /** Lowest flight height above the ground, in metres. */
  min_height: number;
  /** Hold at each viewpoint, in seconds. */
  dwell: number;
  /**
   * Coarsest detail accepted anywhere on a scanned surface, in millimetres per
   * pixel. Head-on at the stand-off the camera gives `gsd(camera, standoff)`;
   * an oblique view counts only while it stays within this.
   */
  max_gsd: number;
  /**
   * Several shots from one position by yawing (and pitching) on the spot. Only
   * where the stand-off cannot be flown safely, such as a narrow gap between
   * buildings, as a trade of image quality for safety; never in general.
   */
  stations: 'where-constrained' | 'off';
}

export const DEFAULT_SETTINGS: InspectionSettings = {
  standoff: 10,
  overlap: 0.7,
  max_incidence: 60,
  min_height: 2,
  dwell: 1,
  max_gsd: 4,
  stations: 'where-constrained',
};

/** A surrounding building as an obstacle. */
export interface Neighbour {
  model: BuildingModel;
  surfaces: Surface[];
  /** Whether any part's height had to be assumed. */
  assumed: boolean;
}

/**
 * The surrounding buildings rebuilt in the target's frame. Parts with no
 * mapped height or levels get `assumed` metres; records too small to rebuild
 * are left out.
 */
export function neighbours(
  records: BuildingData[],
  origin: GeoPoint,
  assumed = CONSERVATIVE_HEIGHT,
): Neighbour[] {
  const found: Neighbour[] = [];
  for (const record of records) {
    let model = buildModel(record, origin);
    if (!model) continue;
    let guessed = false;
    for (const part of model.parts)
      if (part.sources.height === 'default') {
        model = updatePart(model, part.id, { height: Math.max(assumed, part.base + 1) });
        guessed = true;
      }
    const surfaces = modelSurfaces(model);
    if (surfaces.length) found.push({ model, surfaces, assumed: guessed });
  }
  return found;
}

/** Highest point of a model above the ground, in metres. */
export function modelTop(model: BuildingModel): number {
  return Math.max(...drawnParts(model).map((part) => levels(part).top)) + model.groundOffset;
}

/** The surroundings document: every neighbour's shell, in the target's frame. */
export function surroundingsJson(
  target: BuildingModel,
  around: Neighbour[],
  radius: number,
  assumed = CONSERVATIVE_HEIGHT,
): object {
  return {
    format: SURROUNDINGS_FORMAT,
    version: INPUT_VERSION,
    frame: frame(target),
    attribution: target.attribution,
    radius,
    ground: { type: 'plane', z: 0, note: 'Flat ground at the target’s ground point.' },
    assumed_height: assumed,
    buildings: around.map(({ model, surfaces, assumed: guessed }) => ({
      id: model.id,
      name: model.name,
      top: round(modelTop(model)),
      height_assumed: guessed,
      footprint: model.outline.map(([x, y]) => [round(x), round(y)]),
      surfaces: surfaces.map((surface) => ({
        id: surface.id,
        kind: surface.kind,
        normal: roundVec(surface.normal, 5),
        vertices: surface.vertices.map((v) => roundVec(v)),
        triangles: surface.triangles,
      })),
    })),
  };
}

/** Whether a footprint point lies inside, or within `margin` metres of, a model. */
function near(model: BuildingModel, point: P2, margin: number): boolean {
  return (
    drawnParts(model).some(
      (part) =>
        covers(part.footprint, part.holes, point) || ringDistance(part.footprint, point) < margin,
    ) ||
    covers(model.outline, [], point) ||
    ringDistance(model.outline, point) < margin
  );
}

/**
 * An open ground spot for takeoff and landing: the grid point nearest the
 * target's outline that keeps `margin` metres from every building.
 */
export function openSpot(
  target: BuildingModel,
  around: BuildingModel[],
  margin = 6,
  reach = 120,
  step = 1,
): Vec3 | null {
  let best: { point: P2; distance: number } | null = null;
  for (let x = -reach; x <= reach; x += step)
    for (let y = -reach; y <= reach; y += step) {
      const point: P2 = [x, y];
      const distance = ringDistance(target.outline, point);
      if (best && distance >= best.distance) continue;
      if (near(target, point, margin) || around.some((model) => near(model, point, margin)))
        continue;
      best = { point, distance };
    }
  return best ? [best.point[0], best.point[1], 0] : null;
}

/**
 * The planner's input: files for the target and the surroundings, the surface
 * ids to scan, takeoff and landing, the airspace, the drone and the settings.
 */
export function inspectionInput(options: {
  name: string;
  target: BuildingModel;
  scan: Surface[];
  around: Neighbour[];
  takeoff: Vec3;
  landing: Vec3;
  radius: number;
  files: { target: string; surroundings: string };
  drone?: Drone;
  settings?: InspectionSettings;
  ceiling?: number;
}): object {
  const { target, around, radius } = options;
  const top = Math.max(modelTop(target), ...around.map((n) => modelTop(n.model)));
  return {
    format: INPUT_FORMAT,
    version: INPUT_VERSION,
    name: options.name,
    frame: frame(target),
    attribution: target.attribution,
    target: {
      file: options.files.target,
      building: target.id,
      scan: options.scan.map((s) => s.id),
    },
    surroundings: { file: options.files.surroundings, radius },
    takeoff: roundVec(options.takeoff),
    landing: roundVec(options.landing),
    airspace: {
      min: [-radius, -radius, 0],
      max: [radius, radius, round(options.ceiling ?? Math.ceil(top + 20))],
    },
    drone: options.drone ?? TEST_DRONE,
    settings: options.settings ?? DEFAULT_SETTINGS,
  };
}
