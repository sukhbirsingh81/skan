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
const { createCameraView, createMissionMap, pickGoogleSurface } = await import(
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
    primitives: new Set(),
    views: [],
    destroyed: 0,
    queries: [],
    places: [],
    flights: [],
  };
  const scene = {
    postRender: event(),
    canvas: { clientWidth: 400, clientHeight: 300 },
    primitives: {
      add(primitive) {
        if (primitive !== tile) calls.primitives.add(primitive);
        return primitive;
      },
      remove(primitive) {
        return calls.primitives.delete(primitive);
      },
    },
    screenSpaceCameraController: { enableInputs: true },
    fog: { enabled: true },
    moon: { show: true },
    sun: { show: true },
    postProcessStages: { fxaa: { enabled: false } },
    requestRender() {},
    async sampleHeightMostDetailed(points) {
      return points.map((point) => ({ ...point, height: 512 }));
    },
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
        this.camera = {
          lookAt() {},
          lookAtTransform() {},
          heading: 0.3,
          flyToBoundingSphere(sphere, options) {
            calls.flights.push({ sphere, options });
          },
          frustum: {},
          setView(view) {
            calls.views.push({ ...view, fov: this.frustum.fov });
          },
        };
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
    Math: {
      toDegrees: (angle) => (angle * 180) / Math.PI,
      toRadians: (angle) => (angle * Math.PI) / 180,
    },
    Cartographic: {
      fromCartesian: ({ x, y, z }) => ({ longitude: x, latitude: y, height: z }),
      toCartesian: ({ longitude, latitude, height }) => ({ x: longitude, y: latitude, z: height }),
    },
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
    BoundingSphere: class {
      constructor(center, radius) {
        Object.assign(this, { center, radius });
      }
      static fromPoints(positions) {
        return { positions };
      }
    },
    Rectangle: class {
      constructor(west, south, east, north) {
        Object.assign(this, { west, south, east, north });
        this.width = east - west;
        this.height = north - south;
      }
      static center(r) {
        return { longitude: (r.west + r.east) / 2, latitude: (r.south + r.north) / 2, height: 0 };
      }
    },
    GoogleGeocoderService: class {
      constructor(options) {
        calls.geocoder = { kind: 'google', options };
      }
      async geocode(query) {
        calls.queries.push(query);
        return calls.places;
      }
    },
    IonGeocoderService: class {
      constructor(options) {
        calls.geocoder = { kind: 'ion', options };
      }
      async geocode(query) {
        calls.queries.push(query);
        return calls.places;
      }
    },
    IonGeocodeProviderType: { GOOGLE: 'GOOGLE' },
    ArcType: { NONE: 0 },
    PolylineOutlineMaterialProperty: class {},
    PolygonHierarchy: class {
      constructor(positions) {
        this.positions = positions;
      }
    },
    Geometry: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    GeometryAttribute: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    GeometryInstance: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    Primitive: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    PerInstanceColorAppearance: class {},
    ColorGeometryInstanceAttribute: { fromColor: (color) => ({ color }) },
    ComponentDatatype: { DOUBLE: 'double' },
    PrimitiveType: { TRIANGLES: 'triangles' },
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
  // Lighter rendering: default tile detail, bounded cache, no unused sky content.
  assert.equal(calls.tileOptions[1].maximumScreenSpaceError, 16);
  assert.equal(calls.tileOptions[1].cacheBytes, 384 * 2 ** 20);
  assert.equal(calls.options.skyBox, false);
  assert.equal(calls.options.msaaSamples, 1);
  assert.equal(calls.options.requestRenderMode, true);
  assert.deepEqual(
    [scene.fog.enabled, scene.moon.show, scene.sun.show, scene.postProcessStages.fxaa.enabled],
    [false, false, false, true],
  );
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

function inspectionPlan(origin) {
  const sample = (time, position, heading) => ({
    time,
    position,
    velocity: [0, 0, 0],
    acceleration: [0, 0, 0],
    heading,
    pitch: -20,
  });
  return {
    origin,
    camera: { horizontal_fov: 84, vertical_fov: 68, aspect: 4 / 3 },
    settings: { standoff: 10, dwell: 1 },
    reference: [sample(0, [1, 2, 3], 90), sample(5, [17, -4, 9], 180)],
    viewpoints: [{ position: [17, -4, 9], heading: 180, pitch: -20, face: 'right' }],
    coverage: {
      faces: [
        {
          face: 'right',
          origin: [10, -5, 0],
          u: [0, 1, 0],
          v: [0, 0, 1],
          cell_width: 5,
          cell_height: 6,
          columns: 2,
          rows: 2,
          views: [0, 1, 2, 3],
        },
      ],
    },
  };
}

test('ion inspection layers use plan ENU coordinates and refresh with the plan', async () => {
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
  const plan = inspectionPlan(origin);
  const pins = [
    { id: 'ground', kind: 'ground', point: initial, label: 'Ground' },
    { id: 'takeoff', kind: 'takeoff', point: initial, label: 'Takeoff' },
  ];
  map.setMarkers(pins);
  assert.equal(calls.entities.size, 2);
  const [ground] = calls.entities;
  map.setMarkers([...pins]);
  assert.ok(calls.entities.has(ground), 'unchanged pins are not redrawn');
  map.setMarkers([pins[0], { ...pins[1], label: 'Takeoff and landing' }]);
  assert.ok(calls.entities.has(ground));
  assert.equal(calls.entities.size, 2);
  assert.equal([...calls.entities][1].label.text, 'Takeoff and landing');
  map.setPlan(plan);
  const path = [...calls.entities].find((entity) => entity.polyline?.width === 3);
  assert.equal(path.polyline.arcType, sdk.ArcType.NONE);
  assert.deepEqual(
    path.polyline.positions,
    plan.reference.map((sample) => ({ origin, offset: new Vector(...sample.position) })),
  );
  const [coverage] = calls.primitives;
  assert.equal(coverage.geometryInstances.length, 4);
  assert.equal(coverage.asynchronous, false);
  const first = coverage.geometryInstances[0].geometry;
  assert.deepEqual(Array.from(first.indices), [0, 1, 2, 0, 2, 3]);
  assert.equal(first.attributes.position.values.length, 12);
  map.setPose({ ...plan.reference[1], position: [5, 5, 5] });
  const drone = [...calls.entities].find((entity) => entity.point?.pixelSize === 16);
  assert.deepEqual(drone.position, { origin, offset: new Vector(5, 5, 5) });
  const frustum = [...calls.entities].find((entity) => entity.polyline?.width === 2);
  assert.equal(frustum.polyline.positions.length, 10);
  assert.deepEqual(frustum.polyline.positions[5], { origin, offset: new Vector(5, 5, 5) });
  map.setPose(null);
  assert.equal(drone.show, false);
  map.setPlan({ ...plan, origin: initial });
  assert.equal(calls.entities.has(path), false);
  assert.equal(calls.primitives.has(coverage), false);
  map.setMarkers([]);
  map.setPlan(null);
  assert.equal(calls.entities.size, 0);
  assert.equal(calls.primitives.size, 0);
  map.destroy();
});

test('the marked box is an extruded polygon with its chosen faces highlighted', async () => {
  const { sdk, calls, callbacks } = fixture();
  const map = await createMissionMap({}, config, callbacks, { cesium: sdk });
  const target = { center: initial, width: 20, depth: 10, height: 15, rotation: 0 };
  map.setTarget(target, ['right', 'roof']);
  const [box, edges, rightWall, rightLabel, roofFill, roofLabel] = calls.entities;
  assert.equal(calls.entities.size, 6);
  assert.equal(edges.polyline.positions.length, 16, 'one path over all twelve edges');
  map.setPlan(inspectionPlan(initial));
  assert.equal(rightWall.show, false, 'highlights give way to coverage');
  map.setPlan(null);
  assert.equal(rightWall.show, true);
  map.frame(target);
  const [framed] = calls.flights.slice(-1);
  assert.deepEqual(framed.sphere.center.offset, new Vector(0, 0, 7.5));
  assert.equal(framed.options.offset.x, 0.3, 'keeps the current heading');
  assert.deepEqual(
    rightWall.wall.positions.map(({ offset }) => [offset.x, offset.y]),
    [
      [10, -5],
      [10, 5],
    ],
  );
  assert.deepEqual(rightWall.wall.maximumHeights, [initial.height + 15, initial.height + 15]);
  assert.equal(rightLabel.label.text, 'Right');
  assert.deepEqual(
    [rightLabel.position.offset.x, rightLabel.position.offset.y, rightLabel.position.offset.z],
    [10, 0, 7.5],
  );
  assert.equal(roofFill.polygon.height, initial.height + 15);
  assert.equal(roofLabel.label.text, 'Roof');
  map.setTarget(target, []);
  assert.equal(calls.entities.size, 2);
  const [plain] = calls.entities;
  assert.notEqual(plain, box, 'a change of faces redraws the box');
  assert.equal(plain.polygon.height, initial.height);
  assert.equal(plain.polygon.extrudedHeight, initial.height + 15);
  assert.deepEqual(
    plain.polygon.hierarchy.positions.map(({ offset }) => [offset.x, offset.y, offset.z]),
    [
      [-10, -5, 0],
      [10, -5, 0],
      [10, 5, 0],
      [-10, 5, 0],
    ],
  );
  map.setTarget({ ...target }, []);
  assert.ok(calls.entities.has(plain), 'an unchanged box is not redrawn');
  map.setTarget(null);
  assert.equal(calls.entities.size, 0);
  map.destroy();
});

test('the camera view follows the pose with Cesium heading and the planned lens', async () => {
  const { sdk, calls, scene } = fixture();
  const view = await createCameraView({}, config, { cesium: sdk });
  const origin = { longitude: 1, latitude: 2, height: 3 };
  const plan = inspectionPlan(origin);
  view.setPose(plan, plan.reference[0]);
  const [first] = calls.views;
  assert.deepEqual(first.destination, { origin, offset: new Vector(1, 2, 3) });
  assert.equal(first.orientation.heading, 0, 'east-relative 90° is north');
  assert.ok(Math.abs(first.orientation.pitch - (-20 * Math.PI) / 180) < 1e-12);
  assert.ok(Math.abs(first.fov - (84 * Math.PI) / 180) < 1e-12);
  assert.equal(calls.tileOptions[1].maximumScreenSpaceError, 24);
  assert.equal(calls.tileOptions[1].cacheBytes, 128 * 2 ** 20);
  assert.equal(calls.tileOptions[1].preloadWhenHidden, false);
  Object.assign(scene.canvas, { clientWidth: 300, clientHeight: 400 });
  view.setPose(plan, plan.reference[0]);
  assert.ok(Math.abs(calls.views.at(-1).fov - (68 * Math.PI) / 180) < 1e-12, 'portrait pane');
  calls.views.pop();
  view.destroy();
  view.setPose(plan, plan.reference[1]);
  assert.equal(calls.views.length, 1);
  assert.equal(calls.destroyed, 1);
  sdk.createGooglePhotorealistic3DTileset = async () => {
    throw new Error('https://tile.googleapis.com/?key=secret');
  };
  await assert.rejects(createCameraView({}, config, { cesium: sdk }), (error) => {
    assert.doesNotMatch(error.message, /secret|key=/);
    return true;
  });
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

test('search uses the Google geocoder and flies over the surface it finds', async () => {
  const { sdk, calls, callbacks } = fixture();
  const map = await createMissionMap({}, config, callbacks, { cesium: sdk });
  assert.equal(calls.geocoder.kind, 'google');
  assert.equal(calls.geocoder.options.key, 'test-key');
  assert.equal(await map.search('   '), null);
  assert.deepEqual(calls.queries, []);
  assert.equal(await map.search('Nowhere'), null);
  calls.places = [
    { displayName: 'Town hall', destination: new sdk.Rectangle(0.2, 0.8, 0.2001, 0.8001) },
  ];
  assert.equal(await map.search(' Town hall '), 'Town hall');
  assert.deepEqual(calls.queries, ['Nowhere', 'Town hall']);
  const [flight] = calls.flights.slice(-1);
  assert.deepEqual(flight.sphere.center, { x: 0.20005, y: 0.80005, z: 512 });
  assert.ok(Math.abs(flight.options.offset.z - 637.8137) < 1e-3, 'the range follows the span');
  map.destroy();

  const ion = fixture();
  await createMissionMap({}, { ...config, provider: 'cesium-ion', ion_token: 't' }, ion.callbacks, {
    cesium: ion.sdk,
  });
  assert.equal(ion.calls.geocoder.kind, 'ion');
  assert.equal(ion.calls.geocoder.options.geocodeProviderType, 'GOOGLE');
});
