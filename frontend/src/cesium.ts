import {
  boxCorners,
  cellCorners,
  cesiumHeading,
  coverageLevel,
  frustumCorners,
  frustumPath,
} from './geo';
import type { CoverageLevel } from './geo';
import type { Face, GeoPoint, InspectionPlan, PoseSample, TargetBox } from './inspection';
import type { Vec3 } from './types';

export interface MapConfig {
  configured: boolean;
  provider: 'cesium-ion' | 'google' | null;
  ion_token?: string;
  google_api_key?: string;
  initial_view: GeoPoint;
}

export interface MapCallbacks {
  onSelect: (point: GeoPoint) => void;
  onReady: () => void;
  onMiss: () => void;
  onError: (message: string) => void;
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
   * Draws the marked box with the chosen faces highlighted and labelled. The
   * highlights give way to the coverage once a plan is shown.
   */
  setTarget: (target: TargetBox | null, faces?: Face[]) => void;
  setPlan: (plan: InspectionPlan | null) => void;
  /** Flies the camera to look at the box from a little above and in front. */
  frame: (target: TargetBox) => void;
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

const BASE = 'https://cdn.jsdelivr.net/npm/cesium@1.147.0/Build/Cesium/';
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

/** Pick an actual visible Google tile pixel. Sky and overlay entities are not surfaces. */
export function pickGoogleSurface(scene: any, tileset: any, pixel: any, C: any): GeoPoint | null {
  if (!scene.pickPositionSupported) return null;
  const hit = scene.pick(pixel, 1, 1);
  if (!hit || hit.primitive !== tileset) return null;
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
const EDGE_COLOR = '#ffd60a';
const ROUTE_COLOR = '#0a84ff';
const VIEWPOINT_COLOR = '#5e5ce6';
const DRONE_COLOR = '#1d1d1f';
const MARKER_COLORS: Record<MarkerKind, string> = {
  ground: '#8e8e93',
  corner: '#0a84ff',
  takeoff: '#30a14e',
  landing: '#0a84ff',
};
const FACE_NAMES: Record<Face, string> = {
  front: 'Front',
  right: 'Right',
  back: 'Back',
  left: 'Left',
  roof: 'Roof',
};
// Cesium rasterises labels glyph by glyph; a system face avoids clipped web-font capitals.
const LABEL_FONT = '600 14px system-ui, -apple-system, "Segoe UI", sans-serif';

/** Base corner indices (see `boxCorners`) spanned by each side. */
const SIDE_CORNERS: Partial<Record<Face, [number, number]>> = {
  front: [0, 1],
  right: [1, 2],
  back: [2, 3],
  left: [3, 0],
};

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
            attributes: { color: colors[coverageLevel(face.views[row * face.columns + column])] },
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
      new C.HeadingPitchRange(0.2, -0.9, 750),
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
      if (disposed || !ready || !picking) return;
      const point = pickGoogleSurface(viewer.scene, tileset, click.position, C);
      if (point) callbacks.onSelect(point);
      else callbacks.onMiss();
    }, C.ScreenSpaceEventType.LEFT_CLICK);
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
  const markerEntities = new Map<string, { key: string; entity: any }>();
  let targetEntities: any[] = [],
    faceEntities: any[] = [],
    targetKey = '';
  let planned: InspectionPlan | null = null;
  let planEntities: any[] = [];
  let coverage: any = null;
  let drone: any = null,
    frustum: any = null;
  const render = () => viewer.scene.requestRender();

  function clearPlan() {
    planEntities.forEach((entity) => viewer.entities.remove(entity));
    planEntities = [];
    if (coverage) viewer.scene.primitives.remove(coverage);
    coverage = null;
    for (const entity of [drone, frustum]) if (entity) viewer.entities.remove(entity);
    drone = frustum = null;
  }

  return {
    frame(target) {
      if (disposed) return;
      const centre = localToWorld(C, target.center, [0, 0, target.height / 2]);
      const size = Math.hypot(target.width, target.depth, target.height);
      viewer.camera.flyToBoundingSphere(new C.BoundingSphere(centre, size / 2), {
        duration: 1.2,
        offset: new C.HeadingPitchRange(
          viewer.camera.heading,
          C.Math.toRadians(-35),
          Math.max(70, 2.6 * size),
        ),
      });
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
          entity: marker(m.point, m.label, MARKER_COLORS[m.kind]),
        });
      }
      render();
    },
    setTarget(target, faces = []) {
      if (disposed) return;
      const key = JSON.stringify([target, faces]);
      if (key === targetKey) return;
      targetKey = key;
      for (const entity of [...targetEntities, ...faceEntities]) viewer.entities.remove(entity);
      targetEntities = [];
      faceEntities = [];
      if (target) {
        const base = target.center.height,
          top = base + target.height;
        const corners = boxCorners(target.width, target.depth, target.rotation).map((corner) =>
          localToWorld(C, target.center, corner),
        );
        targetEntities.push(
          viewer.entities.add({
            polygon: {
              hierarchy: new C.PolygonHierarchy(corners),
              height: base,
              extrudedHeight: top,
              material: color(TARGET_COLOR, planned ? 0.06 : 0.3),
              outline: false,
            },
          }),
        );
        // Every edge in one path (some retraced), drawn through the photorealistic mesh.
        const tops = boxCorners(target.width, target.depth, target.rotation).map(([x, y]) =>
          localToWorld(C, target.center, [x, y, target.height]),
        );
        const [b0, b1, b2, b3] = corners,
          [t0, t1, t2, t3] = tops;
        targetEntities.push(
          viewer.entities.add({
            polyline: {
              positions: [b0, b1, b2, b3, b0, t0, t1, b1, t1, t2, b2, t2, t3, b3, t3, t0],
              width: 2.5,
              arcType: C.ArcType.NONE,
              material: color(EDGE_COLOR),
              depthFailMaterial: color(EDGE_COLOR, 0.45),
            },
          }),
        );
        const local = boxCorners(target.width, target.depth, target.rotation);
        for (const face of faces) {
          const pair = SIDE_CORNERS[face];
          const graphics = pair
            ? {
                wall: {
                  positions: pair.map((i) => corners[i]),
                  minimumHeights: [base, base],
                  maximumHeights: [top, top],
                  material: color(FACE_COLOR, 0.45),
                },
              }
            : {
                polygon: {
                  hierarchy: new C.PolygonHierarchy(corners),
                  height: top,
                  material: color(FACE_COLOR, 0.45),
                },
              };
          const [x, y] = pair
            ? [0, 1].map((k) => (local[pair[0]][k] + local[pair[1]][k]) / 2)
            : [0, 0];
          const anchor = localToWorld(C, target.center, [
            x,
            y,
            pair ? target.height / 2 : target.height,
          ]);
          faceEntities.push(viewer.entities.add({ ...graphics, show: !planned }));
          faceEntities.push(
            viewer.entities.add({
              position: anchor,
              label: label(FACE_NAMES[face], 0),
              show: !planned,
            }),
          );
        }
      }
      render();
    },
    setPlan(plan) {
      if (disposed || plan === planned) return;
      clearPlan();
      planned = plan;
      // The first target entity is the box; the second is its edge outline.
      if (targetEntities[0])
        targetEntities[0].polygon.material = color(TARGET_COLOR, plan ? 0.06 : 0.3);
      for (const entity of faceEntities) entity.show = !plan;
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
