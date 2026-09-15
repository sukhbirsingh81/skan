import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/cesium.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const { createMissionMap, pickGoogleSurface } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

const initial = { longitude: 12, latitude: 48, height: 527 };
const config = {
  configured: true,
  provider: 'google',
  google_api_key: 'test-key',
  initial_view: initial,
};

function event() {
  const listeners = new Set();
  return {
    addEventListener(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fire() {
      for (const listener of listeners) listener();
    },
  };
}

class Vector {
  constructor(x, y, z) {
    Object.assign(this, { x, y, z });
  }
  static fromDegrees(longitude, latitude, height) {
    return { longitude, latitude, height };
  }
}

// Each world point records both inputs so assertions catch swapped axes, double
// height offsets and use of the camera target instead of the accepted plan origin.
function fixture() {
  const tile = {
    tileVisible: event(),
    tileFailed: event(),
    destroy() {
      this.destroyed = true;
    },
  };
  const calls = {
    ready: 0,
    selected: [],
    misses: 0,
    errors: [],
    entities: new Set(),
    destroyed: 0,
  };
  const scene = {
    postRender: event(),
    canvas: {},
    primitives: {
      add(primitive) {
        assert.equal(primitive, tile);
      },
    },
    requestRender() {},
    pickPositionSupported: true,
    pick(pixel, width, height) {
      assert.deepEqual([width, height], [1, 1]);
      return pixel.hit;
    },
    pickPosition(pixel) {
      return pixel.world;
    },
  };
  const sdk = {
    Viewer: class {
      constructor(element, options) {
        calls.options = options;
        this.scene = scene;
        this.camera = { lookAt() {}, lookAtTransform() {}, flyToBoundingSphere() {} };
        this.entities = {
          add(entity) {
            calls.entities.add(entity);
            return entity;
          },
          remove(entity) {
            return calls.entities.delete(entity);
          },
        };
      }
      destroy() {
        calls.destroyed++;
      }
    },
    ScreenSpaceEventHandler: class {
      setInputAction(fn, eventType) {
        assert.equal(eventType, 'click');
        calls.click = fn;
      }
      destroy() {
        calls.handlerDestroyed = true;
      }
    },
    ScreenSpaceEventType: { LEFT_CLICK: 'click' },
    Ion: {},
    async createGooglePhotorealistic3DTileset(...args) {
      calls.tileOptions = args;
      return tile;
    },
    Math: { toDegrees: (angle) => (angle * 180) / Math.PI },
    Cartographic: { fromCartesian: ({ x, y, z }) => ({ longitude: x, latitude: y, height: z }) },
    Cartesian3: Vector,
    Cartesian2: Vector,
    HeadingPitchRange: Vector,
    Transforms: { eastNorthUpToFixedFrame: (origin) => ({ origin }) },
    Matrix4: { IDENTITY: {}, multiplyByPoint: ({ origin }, offset) => ({ origin, offset }) },
    Color: {
      WHITE: {},
      fromCssColorString() {
        return {
          withAlpha() {
            return {};
          },
        };
      },
    },
    BoundingSphere: { fromPoints: (positions) => ({ positions }) },
    ArcType: { NONE: 0 },
    PolylineOutlineMaterialProperty: class {},
  };
  const callbacks = {
    onReady() {
      calls.ready++;
    },
    onSelect(point) {
      calls.selected.push(point);
    },
    onMiss() {
      calls.misses++;
    },
    onError(message) {
      calls.errors.push(message);
    },
  };
  return { sdk, tile, calls, scene, callbacks };
}

test('only a rendered Google surface accepts endpoint selections', async () => {
  const { sdk, tile, calls, scene, callbacks } = fixture();
  const map = await createMissionMap({}, config, callbacks, { cesium: sdk });
  assert.equal(calls.options.globe, false);
  assert.equal(calls.options.geocoder, false);
  assert.equal(calls.tileOptions[0].key, config.google_api_key);
  assert.equal(calls.tileOptions[1].showCreditsOnScreen, true);
  const pixel = { hit: { primitive: tile }, world: new Vector(Math.PI / 4, -Math.PI / 6, 555) };
  const click = () => calls.click({ position: pixel });
  map.setPicking(true);
  scene.postRender.fire();
  click();
  assert.deepEqual(calls.selected, []);
  tile.tileVisible.fire();
  scene.postRender.fire();
  scene.postRender.fire();
  assert.equal(calls.ready, 1);
  click();
  assert.equal(calls.selected.length, 1);
  assert.equal(calls.selected[0].longitude, 45);
  assert.ok(Math.abs(calls.selected[0].latitude + 30) < 1e-12);
  assert.equal(calls.selected[0].height, 555);
  map.setPicking(false);
  click();
  assert.equal(calls.selected.length, 1);
  map.setPicking(true);
  for (const hit of [undefined, { primitive: {} }]) {
    calls.click({ position: { ...pixel, hit } });
  }
  assert.equal(calls.misses, 2);
  map.destroy();
  click();
  assert.equal(calls.selected.length, 1);
  assert.equal(calls.handlerDestroyed, true);
});

test('missing depth, invalid coordinates and unsupported picking are rejected', () => {
  const { sdk, tile, scene } = fixture();
  const hit = { primitive: tile };
  for (const world of [
    undefined,
    new Vector(NaN, 0, 0),
    new Vector(0, Math.PI / 2, 3),
    new Vector(0, 0, -501),
  ]) {
    assert.equal(pickGoogleSurface(scene, tile, { hit, world }, sdk), null);
  }
  scene.pickPositionSupported = false;
  scene.pick = () => assert.fail('unsupported picking must not query the scene');
  assert.equal(pickGoogleSurface(scene, tile, {}, sdk), null);
});

test('ion path and aircraft use plan ENU coordinates and refresh together', async () => {
  const { sdk, calls, callbacks } = fixture();
  const map = await createMissionMap(
    {},
    { ...config, provider: 'cesium-ion', ion_token: 'test-token' },
    callbacks,
    { cesium: sdk },
  );
  assert.equal(sdk.Ion.defaultAccessToken, 'test-token');
  assert.equal('key' in calls.tileOptions[0], false);
  const origin = { longitude: -70, latitude: -21, height: 35 };
  const start = [1, 2, 3],
    end = [17, -4, 9];
  const plan = {
    origin,
    reference: [start, end].map((position) => ({ state: { position } })),
    distance: 19,
  };
  map.setSelection(initial, null);
  map.setPlan(plan);
  const path = [...calls.entities].find((entity) => entity.polyline);
  assert.equal(path.polyline.arcType, sdk.ArcType.NONE);
  assert.deepEqual(
    path.polyline.positions,
    [start, end].map((xyz) => ({ origin, offset: new Vector(...xyz) })),
  );
  map.setAircraft({ position: start });
  const aircraft = [...calls.entities].find((entity) => entity.billboard);
  map.setAircraft({ position: end });
  assert.deepEqual(aircraft.position, path.polyline.positions[1]);
  map.setPlan({ ...plan, origin: initial });
  assert.equal(calls.entities.has(path), false);
  assert.equal(calls.entities.has(aircraft), false);
  assert.equal(calls.entities.size, 2);
  map.setSelection(null, null);
  map.setPlan(null);
  assert.equal(calls.entities.size, 0);
  map.destroy();
});

test('cancelling a pending tileset releases both the viewer and late result once', async () => {
  const { sdk, tile, calls, callbacks } = fixture();
  const signal = new AbortController();
  const pending = Promise.withResolvers();
  sdk.createGooglePhotorealistic3DTileset = () => pending.promise;
  const map = createMissionMap({}, config, callbacks, { cesium: sdk, signal: signal.signal });
  signal.abort();
  assert.equal(calls.destroyed, 1);
  await assert.rejects(map, /cancelled/);
  assert.equal(tile.destroyed, undefined);
  pending.resolve(tile);
  await pending.promise;
  assert.equal(tile.destroyed, true);
  assert.equal(calls.destroyed, 1);
  assert.equal(calls.ready, 0);
});

test('provider failures do not disclose credentials in map status', async () => {
  const { sdk, calls, callbacks } = fixture();
  sdk.createGooglePhotorealistic3DTileset = async () => {
    throw new Error('https://tile.googleapis.com/root.json?key=example-credential');
  };
  await assert.rejects(createMissionMap({}, config, callbacks, { cesium: sdk }), (error) => {
    assert.match(error.message, /map/i);
    assert.doesNotMatch(error.message, /credential|http|key=/i);
    return true;
  });
  assert.equal(calls.destroyed, 1);
});

test('unsupported depth and failed WebGL construction report actionable safe errors', async () => {
  const { sdk, calls, scene, callbacks } = fixture();
  scene.pickPositionSupported = false;
  await assert.rejects(createMissionMap({}, config, callbacks, { cesium: sdk }), /WebGL depth/);
  assert.equal(calls.destroyed, 1);
  assert.equal(calls.tileOptions, undefined);
  sdk.Viewer = class {
    constructor() {
      throw new Error('WebGL failed for URL ?key=sensitive');
    }
  };
  await assert.rejects(createMissionMap({}, config, callbacks, { cesium: sdk }), (error) => {
    assert.match(error.message, /WebGL/);
    assert.doesNotMatch(error.message, /sensitive|key=/);
    return true;
  });
});

test('the startup deadline covers unresolved metadata and cleans up late arrivals', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sdk, calls, tile, callbacks } = fixture();
  const pending = Promise.withResolvers();
  sdk.createGooglePhotorealistic3DTileset = () => pending.promise;
  const map = createMissionMap({}, config, callbacks, { cesium: sdk });
  t.mock.timers.tick(30_000);
  await assert.rejects(map, /timed out/);
  assert.equal(calls.destroyed, 1);
  pending.resolve(tile);
  await pending.promise;
  assert.equal(tile.destroyed, true);
});

test('a missing first frame or initial child tile failure disables selection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cause of ['deadline', 'failed tile']) {
    const { sdk, callbacks, tile, scene, calls } = fixture();
    const map = await createMissionMap({}, config, callbacks, { cesium: sdk });
    map.setPicking(true);
    if (cause === 'deadline') t.mock.timers.tick(30_000);
    else tile.tileFailed.fire();
    tile.tileVisible.fire();
    scene.postRender.fire();
    calls.click({ position: { hit: { primitive: tile }, world: new Vector(0, 0, 20) } });
    assert.equal(calls.ready, 0);
    assert.deepEqual(calls.selected, []);
    assert.equal(calls.errors.length, 1);
    assert.equal(calls.destroyed, 1);
    map.destroy();
    assert.equal(calls.destroyed, 1);
  }
});
