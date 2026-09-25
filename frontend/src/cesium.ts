import {
  boxCorners,
  cellCorners,
  cesiumHeading,
  coverageLevel,
  frustumCorners,
  frustumPath,
} from './geo';
import type { CoverageLevel } from './geo';
import type { GeoPoint, InspectionPlan, PoseSample, TargetBox } from './inspection';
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

export interface Markers {
  base: GeoPoint | null;
  takeoff: GeoPoint | null;
  landing: GeoPoint | null;
}

export interface MissionMapController {
  setPicking: (enabled: boolean) => void;
  setMarkers: (markers: Markers) => void;
  /** Draws the marked box; it fades once coverage is drawn on its faces. */
  setTarget: (target: TargetBox | null) => void;
  setPlan: (plan: InspectionPlan | null) => void;
  /** Moves the drone and its camera frustum; null hides them. */
  setPose: (pose: PoseSample | null) => void;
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

const VIEWER_OPTIONS = {
  globe: false,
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

function googleTileset(C: any, config: MapConfig, maximumScreenSpaceError: number) {
  return C.createGooglePhotorealistic3DTileset(
    {
      onlyUsingWithGoogleGeocoder: true,
      ...(config.provider === 'google' ? { key: config.google_api_key } : {}),
    },
    { showCreditsOnScreen: true, maximumScreenSpaceError },
  );
}

export const COVERAGE_COLORS: Record<CoverageLevel, string> = {
  missed: '#dc2626',
  single: '#f59e0b',
  multiple: '#16a34a',
};
const TARGET_COLOR = '#f59e0b';
const ROUTE_COLOR = '#2463eb';
const VIEWPOINT_COLOR = '#7c3aed';
const DRONE_COLOR = '#0f172a';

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
    if (!viewer.scene.pickPositionSupported) {
      failure =
        'This browser cannot select 3D surfaces. Open the map in a browser with WebGL depth support.';
      throw new Error();
    }
    failure = accessError;
    const load = googleTileset(C, config, 8).then((loaded: any) => {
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
  function marker(point: GeoPoint, text: string, css: string) {
    return viewer.entities.add({
      position: C.Cartesian3.fromDegrees(point.longitude, point.latitude, point.height),
      point: {
        pixelSize: 12,
        color: color(css),
        outlineColor: C.Color.WHITE,
        outlineWidth: 3,
        disableDepthTestDistance: Infinity,
      },
      label: {
        text,
        font: '14px sans-serif',
        fillColor: C.Color.WHITE,
        showBackground: true,
        backgroundColor: color('#172033', 0.9),
        pixelOffset: new C.Cartesian2(0, -30),
        disableDepthTestDistance: Infinity,
      },
    });
  }
  const markerStyles: Record<keyof Markers, [string, string]> = {
    base: ['Ground', '#64748b'],
    takeoff: ['Takeoff', '#168760'],
    landing: ['Landing', '#1d4ed8'],
  };
  const markerEntities: Partial<Record<keyof Markers, { key: string; entity: any }>> = {};
  let targetEntity: any = null,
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
    setPicking(enabled) {
      picking = enabled;
    },
    setMarkers(markers) {
      if (disposed) return;
      for (const name of Object.keys(markerStyles) as (keyof Markers)[]) {
        const point = markers[name];
        const key = JSON.stringify(point);
        if (markerEntities[name]?.key === key) continue;
        if (markerEntities[name]) viewer.entities.remove(markerEntities[name].entity);
        delete markerEntities[name];
        if (point) {
          const [text, css] = markerStyles[name];
          markerEntities[name] = { key, entity: marker(point, text, css) };
        }
      }
      render();
    },
    setTarget(target) {
      if (disposed) return;
      const key = JSON.stringify(target);
      if (key === targetKey) return;
      targetKey = key;
      if (targetEntity) viewer.entities.remove(targetEntity);
      targetEntity = null;
      if (target) {
        const corners = boxCorners(target.width, target.depth, target.rotation).map((corner) =>
          localToWorld(C, target.center, corner),
        );
        targetEntity = viewer.entities.add({
          polygon: {
            hierarchy: new C.PolygonHierarchy(corners),
            height: target.center.height,
            extrudedHeight: target.center.height + target.height,
            material: color(TARGET_COLOR, planned ? 0.08 : 0.3),
            outline: true,
            outlineColor: color(TARGET_COLOR),
          },
        });
      }
      render();
    },
    setPlan(plan) {
      if (disposed || plan === planned) return;
      clearPlan();
      planned = plan;
      if (targetEntity) targetEntity.polygon.material = color(TARGET_COLOR, plan ? 0.08 : 0.3);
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
            pixelSize: 14,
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
    viewer.scene.screenSpaceCameraController.enableInputs = false;
    const tileset = await googleTileset(C, config, 8);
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
