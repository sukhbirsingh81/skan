import {
  cellCorners,
  cesiumHeading,
  coverageLevel,
  frustumCorners,
  frustumPath,
  toLocal,
} from './geo';
import type { CoverageLevel } from './geo';
import type { LatLon } from './geo';
import type { BuildingModel, Surface } from './building';
import type { Face, GeoPoint, InspectionPlan, PoseSample, Structure } from './inspection';
import { ALL_FACES, exposedRegions, extent, footprint, regionCorners, rotateToEnu } from './shape';
import type { Vec3 } from './types';

export interface MapConfig {
  configured: boolean;
  provider: 'cesium-ion' | 'google' | null;
  ion_token?: string;
  google_api_key?: string;
  initial_view: GeoPoint;
  /** Whether the BFF can look up building outlines. */
  building_lookup?: boolean;
  /** Sources the BFF can find the buildings of a drawn area in: `lod2`, `osm`, `microsoft`. */
  building_sources?: string[];
}

export interface MapCallbacks {
  onSelect: (point: GeoPoint) => void;
  onReady: () => void;
  onMiss: () => void;
  onError: (message: string) => void;
  /** A click on a drawn block, and on which of its faces, while no map selection is active. */
  onShape?: (block: string, face: Face) => void;
  /**
   * A block dragged on the map: metres east and north from where the drag
   * started, reported while moving and once more with `done` when released.
   */
  onDrag?: (block: string, east: number, north: number, done: boolean) => void;
  /** A click on a surface of the reconstructed building, while blocks can be selected. */
  onModel?: (part: string, surface: string) => void;
}

/**
 * How the structure is drawn: shaping highlights a block, surfaces shows the
 * chosen faces. `hidden` leaves the blocks out, to compare the model alone.
 */
export interface StructureView {
  mode: 'shape' | 'surfaces' | 'plain';
  selected: string | null;
  hidden?: boolean;
}

/**
 * How the reconstructed building is drawn. `xray` draws it over the 3D map, so
 * all of it shows; otherwise the map hides the parts of it that lie inside the
 * real building, and what shows is where the model is too big.
 */
export interface ModelView {
  show: boolean;
  xray: boolean;
  part: string | null;
  surface: string | null;
}

export type MarkerKind = 'ground' | 'corner' | 'takeoff' | 'landing';

/** A labelled pin on the map; `id` keeps it in place while it is unchanged. */
export interface Marker {
  id: string;
  kind: MarkerKind;
  point: GeoPoint;
  label: string;
}

export interface MissionMapController {
  setPicking: (enabled: boolean) => void;
  setMarkers: (markers: Marker[]) => void;
  /**
   * Draws the structure: the outside of every block, with the selected block or
   * the chosen surfaces highlighted. It fades once a plan is shown.
   */
  setStructure: (structure: Structure | null, view: StructureView) => void;
  /** Draws the reconstructed building's surfaces, with the chosen part and surface highlighted. */
  setModel: (model: BuildingModel | null, surfaces: Surface[], view: ModelView) => void;
  /** Lets clicks select blocks and faces, and drags move blocks. */
  setInteraction: (options: { select: boolean; drag: boolean }) => void;
  /** Draws the outline being tapped; `closed` joins its ends. */
  setDraft: (points: GeoPoint[], closed: boolean) => void;
  setPlan: (plan: InspectionPlan | null) => void;
  /** Flies the camera to look at the structure from a little above and in front. */
  frame: (structure: Structure) => void;
  /**
   * Heights of the visible 3D surface straight below high above each point, in
   * ellipsoid metres; null where nothing was hit.
   */
  sampleHeights: (points: LatLon[]) => Promise<(number | null)[]>;
  /** Moves the drone and its camera frustum; null hides them. */
  setPose: (pose: PoseSample | null) => void;
  /**
   * Finds a place with Google's geocoder, as the photorealistic tiles require, and
   * flies to it. Resolves to the place's name, or null when nothing matches.
   */
  search: (query: string) => Promise<string | null>;
  destroy: () => void;
}

export interface CameraViewController {
  setPose: (plan: InspectionPlan, pose: PoseSample) => void;
  destroy: () => void;
}

/** The renderer ships with the app (see `build.mjs`) and is served from this versioned path. */
export const CESIUM_VERSION = '1.147.0';
const BASE = `/cesium/${CESIUM_VERSION}/`;
let loading: Promise<any> | null = null;

/** Load the pinned renderer once; a failed load can be retried after reloading the page. */
export function loadCesium(): Promise<any> {
  const win = window as any;
  if (win.Cesium) return Promise.resolve(win.Cesium);
  if (loading) return loading;
  win.CESIUM_BASE_URL = BASE;
  loading = new Promise((resolve, reject) => {
    if (!document.getElementById('cesium-widgets')) {
      const css = document.createElement('link');
      css.id = 'cesium-widgets';
      css.rel = 'stylesheet';
      css.href = BASE + 'Widgets/widgets.css';
      document.head.appendChild(css);
    }
    const script = document.createElement('script');
    const timer = window.setTimeout(() => fail(), 20_000);
    const fail = () => {
      window.clearTimeout(timer);
      script.remove();
      loading = null;
      reject(new Error('The map renderer could not load. Reload to try again.'));
    };
    script.src = BASE + 'Cesium.js';
    script.onload = () => {
      window.clearTimeout(timer);
      if (win.Cesium) resolve(win.Cesium);
      else fail();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * Pick an actual visible Google tile pixel. The sky is not a surface; whatever
 * is drawn over the map is looked through, since tapping roof edges through the
 * structure, and closing an outline on its first marker, is how shapes are traced.
 */
export function pickGoogleSurface(scene: any, tileset: any, pixel: any, C: any): GeoPoint | null {
  if (!scene.pickPositionSupported) return null;
  const hit = scene.pick(pixel, 1, 1);
  if (!hit) return null;
  if (hit.primitive !== tileset) {
    // Markers, the draft outline, blocks and the model are drawn over the map;
    // a tap on them reaches the map surface behind, such as the first corner
    // of an outline tapped again to close it.
    if (!scene.drillPick) return null;
    const below = scene.drillPick(pixel, 8, 1, 1);
    if (!below.some((item: any) => item?.primitive === tileset)) return null;
  }
  const world = scene.pickPosition(pixel);
  if (!world || ![world.x, world.y, world.z].every(Number.isFinite)) return null;
  const cartographic = C.Cartographic.fromCartesian(world);
  if (!cartographic) return null;
  const point = {
    longitude: C.Math.toDegrees(cartographic.longitude),
    latitude: C.Math.toDegrees(cartographic.latitude),
    height: cartographic.height,
  };
  if (
    !Object.values(point).every(Number.isFinite) ||
    Math.abs(point.longitude) > 180 ||
    Math.abs(point.latitude) > 85 ||
    point.height < -500 ||
    point.height > 10_000
  )
    return null;
  return point;
}

function isShape(hit: any): boolean {
  return typeof hit?.id?.id === 'string' && hit.id.id.startsWith(SHAPE_ID);
}

/** The part and surface of a picked model surface, if it is one. */
export function modelOf(hit: any): { part: string; surface: string } | null {
  if (typeof hit?.id !== 'string' || !hit.id.startsWith(MODEL_ID)) return null;
  const surface = hit.id.slice(MODEL_ID.length);
  return { part: surface.split('|')[0], surface };
}

/** The block and face of a picked structure entity, if it is one. */
export function shapeOf(hit: any): { block: string; face: Face } | null {
  if (!isShape(hit)) return null;
  const [, block, face] = hit.id.id.split('|');
  return ALL_FACES.includes(face) ? { block, face } : null;
}

/** Transform Rust local ENU positions using the exact origin returned by the planner. */
export function localToWorld(C: any, origin: GeoPoint, value: Vec3): any {
  const frame = C.Transforms.eastNorthUpToFixedFrame(
    C.Cartesian3.fromDegrees(origin.longitude, origin.latitude, origin.height),
  );
  return C.Matrix4.multiplyByPoint(frame, new C.Cartesian3(...value), new C.Cartesian3());
}

/*
 * Lightness. The photorealistic tiles are the only scene content, so there is no
 * globe, base imagery, star box or moon, and frames are drawn only when something
 * changes (request render mode). Tiles are refined to Cesium's default screen-space
 * error, not a sharper one, and FXAA replaces 4x MSAA. Each viewer keeps a bounded
 * tile cache.
 */
const VIEWER_OPTIONS = {
  globe: false,
  skyBox: false,
  msaaSamples: 1,
  baseLayer: false,
  geocoder: false,
  animation: false,
  timeline: false,
  baseLayerPicker: false,
  homeButton: false,
  sceneModePicker: false,
  navigationHelpButton: false,
  fullscreenButton: false,
  infoBox: false,
  selectionIndicator: false,
  scene3DOnly: true,
  requestRenderMode: true,
  maximumRenderTimeChange: Infinity,
};

/**
 * The opening camera: looking north-north-east and down at the initial site from
 * close by, so few tiles are needed before the first frame.
 */
export const INITIAL_CAMERA = { heading: 30, pitch: -30, range: 260 } as const;

/** Tile detail and memory for the main map and for the small camera view. */
export const TILE_BUDGETS = {
  map: { maximumScreenSpaceError: 16, cacheBytes: 384 * 2 ** 20 },
  camera: { maximumScreenSpaceError: 24, cacheBytes: 128 * 2 ** 20 },
} as const;

function googleTileset(C: any, config: MapConfig, budget: keyof typeof TILE_BUDGETS) {
  const { maximumScreenSpaceError, cacheBytes } = TILE_BUDGETS[budget];
  return C.createGooglePhotorealistic3DTileset(
    {
      onlyUsingWithGoogleGeocoder: true,
      ...(config.provider === 'google' ? { key: config.google_api_key } : {}),
    },
    {
      showCreditsOnScreen: true,
      maximumScreenSpaceError,
      cacheBytes,
      maximumCacheOverflowBytes: cacheBytes / 4,
      // Coarser tiles at the edges of the view and in the distance, none while hidden.
      foveatedScreenSpaceError: true,
      dynamicScreenSpaceError: true,
      preloadWhenHidden: false,
    },
  );
}

/** Turns off scene features the map does not use. */
function lighten(scene: any) {
  if (scene.fog) scene.fog.enabled = false;
  if (scene.moon) scene.moon.show = false;
  if (scene.sun) scene.sun.show = false;
  if (scene.postProcessStages?.fxaa) scene.postProcessStages.fxaa.enabled = true;
}

export const COVERAGE_COLORS: Record<CoverageLevel, string> = {
  missed: '#ff3b30',
  single: '#ff9f0a',
  multiple: '#30d158',
};
const TARGET_COLOR = '#ffffff';
const FACE_COLOR = '#0a84ff';
const SELECTED_COLOR = '#0a84ff';
const EDGE_COLOR = '#ffd60a';
/** A tap this close to a marker, in pixels, picks the marker's point. */
const MARKER_REACH = 12;
/** Entity ids of drawn faces: `shape|<block>|<face>|<n>`. */
const SHAPE_ID = 'shape|';
/** Instance ids of model surfaces: `model|<surface id>`. */
const MODEL_ID = 'model|';
export const MODEL_COLORS = {
  wall: '#e8e4da',
  roof: '#c8553d',
  floor: '#8e8e93',
  part: '#5ac8fa',
  surface: '#0a84ff',
  edge: '#1d1d1f',
};
const ROUTE_COLOR = '#0a84ff';
const VIEWPOINT_COLOR = '#5e5ce6';
const DRONE_COLOR = '#1d1d1f';
const MARKER_COLORS: Record<MarkerKind, string> = {
  ground: '#8e8e93',
  corner: '#0a84ff',
  takeoff: '#30a14e',
  landing: '#0a84ff',
};
// Cesium rasterises labels glyph by glyph; a system face avoids clipped web-font capitals.
const LABEL_FONT = '600 14px system-ui, -apple-system, "Segoe UI", sans-serif';

/** One flat-shaded instance per coverage cell, in a single primitive. */
export function coveragePrimitive(C: any, plan: InspectionPlan): any {
  const colors = Object.fromEntries(
    Object.entries(COVERAGE_COLORS).map(([level, css]) => [
      level,
      C.ColorGeometryInstanceAttribute.fromColor(C.Color.fromCssColorString(css).withAlpha(0.6)),
    ]),
  );
  const instances: any[] = [];
  for (const face of plan.coverage.faces) {
    for (let row = 0; row < face.rows; row++) {
      for (let column = 0; column < face.columns; column++) {
        const corners = cellCorners(face, column, row).map((corner) =>
          localToWorld(C, plan.origin, corner),
        );
        const values = new Float64Array(corners.flatMap((p: any) => [p.x, p.y, p.z]));
        const index = row * face.columns + column;
        if (face.hidden?.[index]) continue;
        const geometry = new C.Geometry({
          attributes: {
            position: new C.GeometryAttribute({
              componentDatatype: C.ComponentDatatype.DOUBLE,
              componentsPerAttribute: 3,
              values,
            }),
          },
          indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
          primitiveType: C.PrimitiveType.TRIANGLES,
          boundingSphere: C.BoundingSphere.fromPoints(corners),
        });
        instances.push(
          new C.GeometryInstance({
            geometry,
            attributes: { color: colors[coverageLevel(face.views[index])] },
          }),
        );
      }
    }
  }
  return new C.Primitive({
    geometryInstances: instances,
    appearance: new C.PerInstanceColorAppearance({ flat: true, translucent: true, closed: false }),
    asynchronous: false,
  });
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Google tiles are rendered in place; no tile geometry is extracted for planning. */
export async function createMissionMap(
  element: HTMLElement,
  config: MapConfig,
  callbacks: MapCallbacks,
  options: { cesium?: any; signal?: AbortSignal } = {},
): Promise<MissionMapController> {
  if (!config.configured || !config.provider)
    throw new Error('Map access has not been configured.');
  const accessError = 'The 3D map could not load. Check map access and reload.';
  const cancelled = 'Map loading was cancelled.';
  if (options.signal?.aborted) throw new Error(cancelled);
  let C: any,
    viewer: any,
    geocoder: any,
    tileset: any = null,
    handler: any = null;
  let disposed = false,
    attached = false,
    initialized = false;
  let ready = false,
    sawContent = false,
    picking = false;
  let interaction = { select: false, drag: false };
  // The structure origin, for turning drags into metres on the ground.
  let shapeOrigin: GeoPoint | null = null;
  let dragging: { block: string; start: [number, number]; moved: [number, number] } | null = null;
  const cleanup: (() => void)[] = [];
  let rejectLoading!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    rejectLoading = () => reject(new Error());
  });
  let failure = accessError;
  const destroy = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(deadline);
    cleanup.forEach((remove) => remove());
    handler?.destroy();
    if (tileset && !attached) tileset.destroy();
    viewer?.destroy();
  };
  const interrupt = (message: string, report: boolean) => {
    if (disposed) return;
    failure = message;
    destroy();
    if (!initialized) rejectLoading();
    else if (report) callbacks.onError(message);
  };
  // Covers the SDK, tileset metadata and the first frame with visible geometry.
  const deadline = setTimeout(
    () => interrupt('The 3D map timed out. Reload to try again.', true),
    30_000,
  );
  const abort = () => interrupt(cancelled, false);
  options.signal?.addEventListener('abort', abort, { once: true });
  cleanup.push(() => options.signal?.removeEventListener('abort', abort));
  try {
    C = options.cesium ?? (await Promise.race([loadCesium(), interrupted]));
    if (disposed) throw new Error();
    if (config.provider === 'cesium-ion') C.Ion.defaultAccessToken = config.ion_token;
    failure = 'The 3D map renderer could not start. Check WebGL support and reload.';
    viewer = new C.Viewer(element, VIEWER_OPTIONS);
    lighten(viewer.scene);
    if (!viewer.scene.pickPositionSupported) {
      failure =
        'This browser cannot select 3D surfaces. Open the map in a browser with WebGL depth support.';
      throw new Error();
    }
    geocoder =
      config.provider === 'google'
        ? new C.GoogleGeocoderService({ key: config.google_api_key })
        : new C.IonGeocoderService({
            scene: viewer.scene,
            geocodeProviderType: C.IonGeocodeProviderType.GOOGLE,
          });
    failure = accessError;
    const load = googleTileset(C, config, 'map').then((loaded: any) => {
      if (disposed) {
        loaded.destroy();
        return;
      }
      tileset = loaded;
      viewer.scene.primitives.add(tileset);
      attached = true;
    });
    await Promise.race([load, interrupted]);
    if (disposed) throw new Error();
    const center = config.initial_view;
    viewer.camera.lookAt(
      C.Cartesian3.fromDegrees(center.longitude, center.latitude, center.height),
      new C.HeadingPitchRange(
        C.Math.toRadians(INITIAL_CAMERA.heading),
        C.Math.toRadians(INITIAL_CAMERA.pitch),
        INITIAL_CAMERA.range,
      ),
    );
    viewer.camera.lookAtTransform(C.Matrix4.IDENTITY);
    cleanup.push(
      tileset.tileVisible.addEventListener(() => {
        sawContent = true;
      }),
    );
    cleanup.push(
      viewer.scene.postRender.addEventListener(() => {
        if (!ready && sawContent && !disposed) {
          ready = true;
          clearTimeout(deadline);
          callbacks.onReady();
        }
      }),
    );
    cleanup.push(
      tileset.tileFailed.addEventListener(() => {
        if (!ready) interrupt(accessError, true);
      }),
    );
    handler = new C.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction((click: any) => {
      if (disposed || !ready) return;
      if (picking) {
        // A tap on a marker means its point: markers are drawn over everything,
        // so the map has no depth to read beneath them.
        const point =
          markerAt(click.position) ?? pickGoogleSurface(viewer.scene, tileset, click.position, C);
        if (point) callbacks.onSelect(point);
        else callbacks.onMiss();
      } else if (interaction.select) {
        const hit = pickOverlay(click.position);
        if (hit && 'block' in hit) callbacks.onShape?.(hit.block, hit.face);
        else if (hit) callbacks.onModel?.(hit.part, hit.surface);
      }
    }, C.ScreenSpaceEventType.LEFT_CLICK);
    // The nearest block face or model surface under the pointer. Faces lie on or
    // just inside the photorealistic mesh, so look through it.
    const pickOverlay = (position: any) => {
      const hits = [
        viewer.scene.pick(position, 1, 1),
        ...(viewer.scene.drillPick?.(position, 12) ?? []),
      ];
      for (const hit of hits) {
        const found = shapeOf(hit) ?? modelOf(hit);
        if (found) return found;
      }
      return null;
    };
    // Dragging a block moves it across a level plane through the structure's base.
    const ground = (position: any): [number, number] | null => {
      if (!shapeOrigin) return null;
      const origin = C.Cartesian3.fromDegrees(
        shapeOrigin.longitude,
        shapeOrigin.latitude,
        shapeOrigin.height,
      );
      const normal = C.Ellipsoid.WGS84.geodeticSurfaceNormal(origin, new C.Cartesian3());
      const hit = C.IntersectionTests.rayPlane(
        viewer.camera.getPickRay(position),
        C.Plane.fromPointNormal(origin, normal),
      );
      if (!hit) return null;
      const at = C.Cartographic.fromCartesian(hit);
      return toLocal(shapeOrigin, {
        longitude: C.Math.toDegrees(at.longitude),
        latitude: C.Math.toDegrees(at.latitude),
      });
    };
    const camera = viewer.scene.screenSpaceCameraController;
    handler.setInputAction((down: any) => {
      if (disposed || !ready || picking || !interaction.drag) return;
      // A model surface in front of a block is selected on click, not dragged.
      const hit = pickOverlay(down.position);
      const shape = hit && 'block' in hit ? hit : null;
      const start = shape && ground(down.position);
      if (!shape || !start) return;
      dragging = { block: shape.block, start, moved: [0, 0] };
      camera.enableInputs = false;
    }, C.ScreenSpaceEventType.LEFT_DOWN);
    handler.setInputAction((move: any) => {
      if (!dragging) return;
      const at = ground(move.endPosition);
      if (!at) return;
      dragging.moved = [at[0] - dragging.start[0], at[1] - dragging.start[1]];
      callbacks.onDrag?.(dragging.block, ...dragging.moved, false);
    }, C.ScreenSpaceEventType.MOUSE_MOVE);
    handler.setInputAction(() => {
      if (!dragging) return;
      const { block, moved } = dragging;
      dragging = null;
      camera.enableInputs = true;
      callbacks.onDrag?.(block, ...moved, true);
    }, C.ScreenSpaceEventType.LEFT_UP);
    viewer.scene.requestRender();
    if (disposed) throw new Error();
    initialized = true;
  } catch {
    destroy();
    // Provider exceptions can contain credential-bearing URLs. Never display them.
    throw new Error(failure);
  }

  const color = (css: string, alpha = 1) => C.Color.fromCssColorString(css).withAlpha(alpha);
  const label = (text: string, offset: number) => ({
    text,
    font: LABEL_FONT,
    fillColor: color('#1d1d1f'),
    showBackground: true,
    backgroundColor: color('#ffffff', 0.92),
    backgroundPadding: new C.Cartesian2(8, 5),
    pixelOffset: new C.Cartesian2(0, offset),
    disableDepthTestDistance: Infinity,
  });
  function marker(point: GeoPoint, text: string, css: string) {
    return viewer.entities.add({
      position: C.Cartesian3.fromDegrees(point.longitude, point.latitude, point.height),
      point: {
        pixelSize: 14,
        color: color(css),
        outlineColor: C.Color.WHITE,
        outlineWidth: 3,
        disableDepthTestDistance: Infinity,
      },
      label: label(text, -28),
    });
  }
  const markerEntities = new Map<string, { key: string; entity: any; point: GeoPoint }>();
  /** The marker drawn within `MARKER_REACH` pixels of a window position, if any. */
  function markerAt(position: any): GeoPoint | null {
    const toWindow = C.SceneTransforms?.worldToWindowCoordinates;
    if (!toWindow) return null;
    for (const { point } of markerEntities.values()) {
      const at = toWindow(
        viewer.scene,
        C.Cartesian3.fromDegrees(point.longitude, point.latitude, point.height),
      );
      if (at && Math.hypot(at.x - position.x, at.y - position.y) <= MARKER_REACH)
        return { ...point };
    }
    return null;
  }
  let shapeEntities: any[] = [],
    shapeKey = '',
    drawn: [Structure | null, StructureView] = [null, { mode: 'plain', selected: null }],
    draft: any = null;
  let planned: InspectionPlan | null = null;
  let planEntities: any[] = [];
  let modelPrimitives: any[] = [],
    modelKey = '',
    modelDrawn: [BuildingModel | null, Surface[], ModelView] = [
      null,
      [],
      { show: false, xray: false, part: null, surface: null },
    ];
  let coverage: any = null;
  let drone: any = null,
    frustum: any = null;
  const render = () => viewer.scene.requestRender();

  /** Redraws the structure when it, the view or the planned state changed. */
  function drawStructure() {
    const [structure, view] = drawn;
    const key = JSON.stringify([structure, view, !!planned]);
    if (key === shapeKey) return;
    shapeKey = key;
    for (const entity of shapeEntities) viewer.entities.remove(entity);
    shapeEntities = [];
    shapeOrigin = structure?.center ?? null;
    if (structure && !view.hidden) {
      const ground = structure.center.height;
      const world = (x: number, y: number, z: number) => {
        const [east, north] = rotateToEnu(structure.rotation, x, y);
        return localToWorld(C, structure.center, [east, north, z]);
      };
      const labelled = view.mode === 'shape' && structure.blocks.length > 1 && !planned;
      structure.blocks.forEach((block, index) => {
        const selected = view.mode === 'shape' && block.id === view.selected;
        for (const face of ALL_FACES) {
          const chosen = block.faces.includes(face);
          const fill = planned
            ? color(TARGET_COLOR, 0.06)
            : view.mode === 'surfaces'
              ? chosen
                ? color(FACE_COLOR, 0.5)
                : color(TARGET_COLOR, 0.16)
              : selected
                ? color(SELECTED_COLOR, 0.35)
                : color(TARGET_COLOR, 0.3);
          exposedRegions(structure.blocks, index, face).forEach((region, n) => {
            const corners = regionCorners(block, face, region);
            const id = `${SHAPE_ID}${block.id}|${face}|${n}`;
            const graphics =
              face === 'roof'
                ? {
                    polygon: {
                      hierarchy: new C.PolygonHierarchy(corners.map(([x, y, z]) => world(x, y, z))),
                      height: ground + corners[0][2],
                      material: fill,
                    },
                  }
                : {
                    wall: {
                      positions: [corners[0], corners[1]].map(([x, y, z]) => world(x, y, z)),
                      minimumHeights: [ground + corners[0][2], ground + corners[1][2]],
                      maximumHeights: [ground + corners[3][2], ground + corners[2][2]],
                      material: fill,
                    },
                  };
            shapeEntities.push(viewer.entities.add({ id, ...graphics }));
            // Chosen surfaces are also outlined, so they show through the mesh around them.
            if (view.mode === 'surfaces' && chosen && !planned) {
              const loop = corners.map(([x, y, z]) => world(x, y, z));
              shapeEntities.push(
                viewer.entities.add({
                  polyline: {
                    positions: [...loop, loop[0]],
                    width: 3,
                    arcType: C.ArcType.NONE,
                    material: color(FACE_COLOR),
                    depthFailMaterial: color(FACE_COLOR, 0.6),
                  },
                }),
              );
            }
          });
        }
        // Every edge in one path (some retraced), drawn through the photorealistic mesh.
        const bottom = footprint(block).map(([x, y]) => world(x, y, block.base));
        const top = footprint(block).map(([x, y]) => world(x, y, block.base + block.height));
        const [b0, b1, b2, b3] = bottom,
          [t0, t1, t2, t3] = top;
        const edge = selected ? '#ffffff' : EDGE_COLOR;
        shapeEntities.push(
          viewer.entities.add({
            polyline: {
              positions: [b0, b1, b2, b3, b0, t0, t1, b1, t1, t2, b2, t2, t3, b3, t3, t0],
              width: selected ? 4 : 2.5,
              arcType: C.ArcType.NONE,
              material: color(edge, planned ? 0.4 : 1),
              depthFailMaterial: color(edge, planned ? 0.15 : 0.45),
            },
          }),
        );
        if (labelled)
          shapeEntities.push(
            viewer.entities.add({
              position: world(block.x, block.y, block.base + block.height),
              label: label(`Block ${index + 1}`, -18),
            }),
          );
      });
    }
    render();
  }

  /** Redraws the model when it, its surfaces, the view or the planned state changed. */
  function drawModel() {
    const [model, surfaces, view] = modelDrawn;
    const key = JSON.stringify([model?.id, model?.origin, view, !!planned]);
    if (key === modelKey && modelPrimitives.length && modelPrimitives[0].__surfaces === surfaces)
      return;
    modelKey = key;
    for (const primitive of modelPrimitives) viewer.scene.primitives.remove(primitive);
    modelPrimitives = [];
    if (!model || !view.show || !surfaces.length || planned) return render();
    const world = (v: Vec3) => localToWorld(C, model.origin, v);
    // Drawn over the map in x-ray; otherwise hidden where it lies inside the map's buildings.
    const renderState = view.xray ? { depthTest: { enabled: false }, depthMask: false } : undefined;
    const faces: any[] = [];
    const edges: any[] = [];
    for (const surface of surfaces) {
      const chosen = surface.id === view.surface;
      const inPart = view.part !== null && surface.parts.includes(view.part);
      const base = chosen
        ? MODEL_COLORS.surface
        : inPart
          ? MODEL_COLORS.part
          : MODEL_COLORS[surface.kind];
      const alpha = chosen ? 0.75 : view.xray ? 0.45 : 0.85;
      const corners = surface.vertices.map(world);
      faces.push(
        new C.GeometryInstance({
          id: `${MODEL_ID}${surface.id}`,
          geometry: new C.Geometry({
            attributes: {
              position: new C.GeometryAttribute({
                componentDatatype: C.ComponentDatatype.DOUBLE,
                componentsPerAttribute: 3,
                values: new Float64Array(corners.flatMap((p: any) => [p.x, p.y, p.z])),
              }),
            },
            indices: new Uint32Array(surface.triangles.flat()),
            primitiveType: C.PrimitiveType.TRIANGLES,
            boundingSphere: C.BoundingSphere.fromPoints(corners),
          }),
          attributes: {
            color: C.ColorGeometryInstanceAttribute.fromColor(color(base, alpha)),
          },
        }),
      );
      const line = chosen || inPart ? '#ffffff' : MODEL_COLORS.edge;
      for (const loop of surface.outline) {
        const positions = [...loop, loop[0]].map((i) => corners[i]);
        edges.push(
          new C.GeometryInstance({
            geometry: new C.SimplePolylineGeometry({ positions, arcType: C.ArcType.NONE }),
            attributes: {
              color: C.ColorGeometryInstanceAttribute.fromColor(color(line, 0.9)),
            },
          }),
        );
      }
    }
    const filled = new C.Primitive({
      geometryInstances: faces,
      appearance: new C.PerInstanceColorAppearance({
        flat: true,
        translucent: true,
        closed: false,
        ...(renderState ? { renderState } : {}),
      }),
      asynchronous: false,
    });
    const lined = new C.Primitive({
      geometryInstances: edges,
      appearance: new C.PerInstanceColorAppearance({
        flat: true,
        translucent: true,
        ...(renderState ? { renderState } : {}),
      }),
      asynchronous: false,
    });
    filled.__surfaces = surfaces;
    modelPrimitives = [viewer.scene.primitives.add(filled), viewer.scene.primitives.add(lined)];
    render();
  }

  function clearPlan() {
    planEntities.forEach((entity) => viewer.entities.remove(entity));
    planEntities = [];
    if (coverage) viewer.scene.primitives.remove(coverage);
    coverage = null;
    for (const entity of [drone, frustum]) if (entity) viewer.entities.remove(entity);
    drone = frustum = null;
  }

  return {
    frame(structure) {
      if (disposed) return;
      const box = extent(structure);
      if (!box) return;
      const [x, y, z] = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2);
      const [east, north] = rotateToEnu(structure.rotation, x, y);
      const centre = localToWorld(C, structure.center, [east, north, z]);
      const size = Math.hypot(...[0, 1, 2].map((i) => box.max[i] - box.min[i]));
      viewer.camera.flyToBoundingSphere(new C.BoundingSphere(centre, size / 2), {
        duration: 1.2,
        offset: new C.HeadingPitchRange(
          viewer.camera.heading,
          C.Math.toRadians(-35),
          Math.max(70, 2.6 * size),
        ),
      });
    },
    async sampleHeights(points) {
      if (disposed || !points.length) return points.map(() => null);
      const cartographics = points.map((point) =>
        C.Cartographic.fromDegrees(point.longitude, point.latitude, 0),
      );
      try {
        const sampled = await viewer.scene.sampleHeightMostDetailed(
          cartographics,
          viewer.entities.values,
        );
        return sampled.map((point: any) =>
          Number.isFinite(point?.height) ? (point.height as number) : null,
        );
      } catch {
        return points.map(() => null);
      }
    },
    setModel(model, surfaces, view) {
      if (disposed) return;
      modelDrawn = [model, surfaces, view];
      drawModel();
    },
    setInteraction(options) {
      interaction = { ...options };
      if (!options.drag && dragging) {
        dragging = null;
        viewer.scene.screenSpaceCameraController.enableInputs = true;
      }
    },
    setDraft(points, closed) {
      if (disposed) return;
      if (draft) viewer.entities.remove(draft);
      draft = null;
      if (points.length >= 2) {
        const positions = points.map((p) =>
          C.Cartesian3.fromDegrees(p.longitude, p.latitude, p.height),
        );
        if (closed) positions.push(positions[0]);
        draft = viewer.entities.add({
          polyline: {
            positions,
            width: 3,
            arcType: C.ArcType.NONE,
            material: color(SELECTED_COLOR),
            depthFailMaterial: color(SELECTED_COLOR, 0.5),
          },
        });
      }
      render();
    },
    async search(query) {
      const text = query.trim();
      if (disposed || !text) return null;
      let results: any[];
      try {
        results = await geocoder.geocode(text);
      } catch {
        throw new Error('Search is unavailable right now. Move the map by hand instead.');
      }
      const found = results?.[0];
      if (disposed || !found?.destination) return null;
      const destination = found.destination;
      const isRectangle = destination instanceof C.Rectangle;
      const centre = C.Cartographic.fromCartesian(
        isRectangle ? C.Cartographic.toCartesian(C.Rectangle.center(destination)) : destination,
      );
      // Geocoder results sit on the ellipsoid; find the real surface height first.
      centre.height = 0;
      try {
        const [sampled] = await viewer.scene.sampleHeightMostDetailed([centre]);
        if (Number.isFinite(sampled?.height)) centre.height = sampled.height;
      } catch {
        // Keep the ellipsoid height; the view is still roughly right.
      }
      if (disposed) return null;
      const span = isRectangle ? Math.max(destination.width, destination.height) * 6_378_137 : 0;
      viewer.camera.flyToBoundingSphere(
        new C.BoundingSphere(C.Cartographic.toCartesian(centre), 1),
        {
          duration: 1.5,
          offset: new C.HeadingPitchRange(0, C.Math.toRadians(-40), clamp(span, 250, 3000)),
        },
      );
      return String(found.displayName ?? text);
    },
    setPicking(enabled) {
      picking = enabled;
    },
    setMarkers(markers) {
      if (disposed) return;
      const wanted = new Map(markers.map((m) => [m.id, m]));
      for (const [id, drawn] of markerEntities) {
        const next = wanted.get(id);
        if (next && drawn.key === JSON.stringify(next)) continue;
        viewer.entities.remove(drawn.entity);
        markerEntities.delete(id);
      }
      for (const [id, m] of wanted) {
        if (markerEntities.has(id)) continue;
        markerEntities.set(id, {
          key: JSON.stringify(m),
          point: m.point,
          entity: marker(m.point, m.label, MARKER_COLORS[m.kind]),
        });
      }
      render();
    },
    setStructure(structure, view) {
      if (disposed) return;
      drawn = [structure, view];
      drawStructure();
    },
    setPlan(plan) {
      if (disposed || plan === planned) return;
      clearPlan();
      planned = plan;
      drawStructure();
      drawModel();
      if (plan) {
        const world = (local: Vec3) => localToWorld(C, plan.origin, local);
        const positions = plan.reference.map((sample) => world(sample.position));
        planEntities.push(
          viewer.entities.add({
            polyline: {
              positions,
              width: 3,
              arcType: C.ArcType.NONE,
              material: new C.PolylineOutlineMaterialProperty({
                color: color(ROUTE_COLOR),
                outlineColor: C.Color.WHITE,
                outlineWidth: 1,
              }),
            },
          }),
        );
        for (const viewpoint of plan.viewpoints) {
          planEntities.push(
            viewer.entities.add({
              position: world(viewpoint.position),
              point: {
                pixelSize: 7,
                color: color(VIEWPOINT_COLOR),
                outlineColor: C.Color.WHITE,
                outlineWidth: 1,
              },
            }),
          );
        }
        coverage = viewer.scene.primitives.add(coveragePrimitive(C, plan));
        drone = viewer.entities.add({
          position: positions[0],
          point: {
            pixelSize: 16,
            color: color(DRONE_COLOR),
            outlineColor: C.Color.WHITE,
            outlineWidth: 3,
            disableDepthTestDistance: Infinity,
          },
        });
        frustum = viewer.entities.add({
          polyline: {
            positions: [],
            width: 2,
            arcType: C.ArcType.NONE,
            material: color('#ffffff'),
          },
        });
        // Frame the structure and its viewpoints rather than the whole route.
        const sphere = C.BoundingSphere.fromPoints(
          plan.viewpoints.map((viewpoint) => world(viewpoint.position)),
        );
        viewer.camera.flyToBoundingSphere(sphere, {
          duration: 1,
          offset: new C.HeadingPitchRange(0.2, -0.6, Math.max(60, 3 * (sphere.radius || 0))),
        });
      }
      render();
    },
    setPose(pose) {
      if (disposed || !planned || !drone || !frustum) return;
      drone.show = frustum.show = !!pose;
      if (pose) {
        const plan = planned;
        drone.position = localToWorld(C, plan.origin, pose.position);
        const corners = frustumCorners(
          pose.position,
          pose.heading,
          pose.pitch,
          plan.camera.horizontal_fov,
          plan.camera.vertical_fov,
          plan.settings.standoff,
        );
        frustum.polyline.positions = frustumPath(pose.position, corners).map((corner) =>
          localToWorld(C, plan.origin, corner),
        );
      }
      render();
    },
    destroy,
  };
}

/**
 * A second, input-free viewer that renders what the drone's camera sees.
 * It streams the same tiles as the main map, so it roughly doubles tile requests while open.
 */
export async function createCameraView(
  element: HTMLElement,
  config: MapConfig,
  options: { cesium?: any; signal?: AbortSignal } = {},
): Promise<CameraViewController> {
  if (!config.configured || !config.provider)
    throw new Error('Map access has not been configured.');
  let viewer: any = null,
    disposed = false;
  const destroy = () => {
    if (disposed) return;
    disposed = true;
    viewer?.destroy();
  };
  options.signal?.addEventListener('abort', destroy, { once: true });
  let C: any;
  try {
    C = options.cesium ?? (await loadCesium());
    if (disposed || options.signal?.aborted) throw new Error();
    if (config.provider === 'cesium-ion') C.Ion.defaultAccessToken = config.ion_token;
    viewer = new C.Viewer(element, VIEWER_OPTIONS);
    lighten(viewer.scene);
    viewer.scene.screenSpaceCameraController.enableInputs = false;
    const tileset = await googleTileset(C, config, 'camera');
    if (disposed) {
      tileset.destroy();
      throw new Error();
    }
    viewer.scene.primitives.add(tileset);
  } catch {
    destroy();
    throw new Error('The camera view could not load. The flight can still be played on the map.');
  }
  return {
    setPose(plan, pose) {
      if (disposed) return;
      // Cesium applies the field of view to the canvas's larger dimension.
      const canvas = viewer.scene.canvas;
      const fov =
        canvas.clientWidth >= canvas.clientHeight
          ? plan.camera.horizontal_fov
          : plan.camera.vertical_fov;
      viewer.camera.frustum.fov = C.Math.toRadians(fov);
      viewer.camera.setView({
        destination: localToWorld(C, plan.origin, pose.position),
        orientation: {
          heading: C.Math.toRadians(cesiumHeading(pose.heading)),
          pitch: C.Math.toRadians(pose.pitch),
          roll: 0,
        },
      });
      viewer.scene.requestRender();
    },
    destroy,
  };
}
