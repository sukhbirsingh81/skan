import type { GeoPoint, MissionPlan } from './mission';
import type { TracePoint, Vec3 } from './types';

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

export interface MissionMapController {
  setPicking: (enabled: boolean) => void;
  setSelection: (takeoff: GeoPoint | null, landing: GeoPoint | null) => void;
  setPlan: (plan: MissionPlan | null) => void;
  setAircraft: (point: TracePoint | null) => void;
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

const AIRCRAFT_ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><g fill="none" stroke="white" stroke-width="9" stroke-linecap="round"><path d="M17 17l30 30M47 17L17 47"/><circle cx="16" cy="16" r="9"/><circle cx="48" cy="16" r="9"/><circle cx="16" cy="48" r="9"/><circle cx="48" cy="48" r="9"/></g><g fill="none" stroke="#1d4ed8" stroke-width="5" stroke-linecap="round"><path d="M17 17l30 30M47 17L17 47"/><circle cx="16" cy="16" r="9"/><circle cx="48" cy="16" r="9"/><circle cx="16" cy="48" r="9"/><circle cx="48" cy="48" r="9"/></g><circle cx="32" cy="32" r="7" fill="#1d4ed8" stroke="white" stroke-width="2"/></svg>',
  );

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
  let takeoffMarker: any = null,
    landingMarker: any = null,
    path: any = null,
    aircraft: any = null;
  let renderedPlan: MissionPlan | null = null;
  let lastTakeoff = '',
    lastLanding = '';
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
    viewer = new C.Viewer(element, {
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
    });
    if (!viewer.scene.pickPositionSupported) {
      failure =
        'This browser cannot select 3D surfaces. Open the map in a browser with WebGL depth support.';
      throw new Error();
    }
    failure = accessError;
    const load = C.createGooglePhotorealistic3DTileset(
      {
        onlyUsingWithGoogleGeocoder: true,
        ...(config.provider === 'google' ? { key: config.google_api_key } : {}),
      },
      { showCreditsOnScreen: true, maximumScreenSpaceError: 8 },
    ).then((loaded: any) => {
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
  function marker(point: GeoPoint, text: string, color: string) {
    return viewer.entities.add({
      position: C.Cartesian3.fromDegrees(point.longitude, point.latitude, point.height),
      point: {
        pixelSize: 12,
        color: C.Color.fromCssColorString(color),
        outlineColor: C.Color.WHITE,
        outlineWidth: 3,
        disableDepthTestDistance: Infinity,
      },
      label: {
        text,
        font: '14px sans-serif',
        fillColor: C.Color.WHITE,
        showBackground: true,
        backgroundColor: C.Color.fromCssColorString('#172033').withAlpha(0.9),
        pixelOffset: new C.Cartesian2(0, -30),
        disableDepthTestDistance: Infinity,
      },
    });
  }
  return {
    setPicking(enabled) {
      picking = enabled;
    },
    setSelection(takeoff, landing) {
      if (disposed) return;
      const first = JSON.stringify(takeoff),
        second = JSON.stringify(landing);
      if (first !== lastTakeoff) {
        if (takeoffMarker) viewer.entities.remove(takeoffMarker);
        takeoffMarker = takeoff ? marker(takeoff, 'Takeoff', '#168760') : null;
        lastTakeoff = first;
      }
      if (second !== lastLanding) {
        if (landingMarker) viewer.entities.remove(landingMarker);
        landingMarker = landing ? marker(landing, 'Landing', '#1d4ed8') : null;
        lastLanding = second;
      }
      viewer.scene.requestRender();
    },
    setPlan(plan) {
      if (disposed || plan === renderedPlan) return;
      if (path) viewer.entities.remove(path);
      if (aircraft) viewer.entities.remove(aircraft);
      path = null;
      aircraft = null;
      renderedPlan = plan;
      if (plan) {
        const positions = plan.reference.map((sample) =>
          localToWorld(C, plan.origin, sample.state.position),
        );
        path = viewer.entities.add({
          polyline: {
            positions,
            width: 4,
            arcType: C.ArcType.NONE,
            material: new C.PolylineOutlineMaterialProperty({
              color: C.Color.fromCssColorString('#2463eb'),
              outlineColor: C.Color.WHITE,
              outlineWidth: 1,
            }),
          },
        });
        viewer.camera.flyToBoundingSphere(C.BoundingSphere.fromPoints(positions), {
          duration: 1,
          offset: new C.HeadingPitchRange(0.2, -0.8, Math.max(70, plan.distance * 1.7)),
        });
      }
      viewer.scene.requestRender();
    },
    setAircraft(point) {
      if (disposed) return;
      if (!point || !renderedPlan) {
        if (aircraft) viewer.entities.remove(aircraft);
        aircraft = null;
      } else {
        const position = localToWorld(C, renderedPlan.origin, point.position);
        if (!aircraft)
          aircraft = viewer.entities.add({
            position,
            billboard: {
              image: AIRCRAFT_ICON,
              width: 38,
              height: 38,
              disableDepthTestDistance: Infinity,
            },
          });
        else aircraft.position = position;
      }
      viewer.scene.requestRender();
    },
    destroy,
  };
}
