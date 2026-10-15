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
const near = (a, b, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≉ ${b}`);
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
    handlers: {},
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
    drillPick(pixel) {
      return pixel.below ?? [];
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
          getPickRay: (position) => position.ray,
          flyToBoundingSphere(sphere, options) {
            calls.flights.push({ sphere, options });
          },
          frustum: {},
          setView(view) {
            calls.views.push({ ...view, fov: this.frustum.fov });
          },
        };
        this.entities = {
          get values() {
            return [...calls.entities];
          },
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
        calls.handlers[eventType] = fn;
        if (eventType === 'click') calls.click = fn;
      }
      destroy() {
        calls.handlerDestroyed = true;
      }
    },
    ScreenSpaceEventType: {
      LEFT_CLICK: 'click',
      LEFT_DOWN: 'down',
      MOUSE_MOVE: 'move',
      LEFT_UP: 'up',
    },
    Ellipsoid: { WGS84: { geodeticSurfaceNormal: () => ({}) } },
    Plane: { fromPointNormal: () => ({}) },
    // Pick rays are given as the ground point they hit, in radians.
    IntersectionTests: { rayPlane: (ray) => ray },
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
      fromDegrees: (longitude, latitude, height) => ({ longitude, latitude, height }),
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
    PerInstanceColorAppearance: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    SimplePolylineGeometry: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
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
  // A tap on a marker picks the marker's own point: the map has no depth beneath it.
  sdk.SceneTransforms = {
    worldToWindowCoordinates: (scene, at) => new Vector(at.longitude * 10, at.latitude * 10, 0),
  };
  map.setMarkers([{ id: 'corner-0', kind: 'corner', point: initial, label: '1' }]);
  calls.click({ position: new Vector(initial.longitude * 10 + 5, initial.latitude * 10 - 5, 0) });
  assert.deepEqual(calls.selected.at(-1), initial);
  map.setMarkers([]);
  calls.selected.pop();
  // A marker on the surface, such as an outline's first corner tapped again, is looked through.
  const marker = { id: { point: {} }, primitive: {} };
  calls.click({ position: { ...pixel, hit: marker, below: [marker, { primitive: tile }] } });
  assert.equal(calls.selected.length, 2);
  map.destroy();
  click();
  assert.equal(calls.selected.length, 2);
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

test('a structure is drawn as the outside of its blocks and can be clicked and dragged', async () => {
  const { sdk, calls, callbacks, tile, scene } = fixture();
  const shapes = [];
  const drags = [];
  const map = await createMissionMap(
    {},
    config,
    {
      ...callbacks,
      onShape: (block, face) => shapes.push([block, face]),
      onDrag: (...args) => drags.push(args),
    },
    { cesium: sdk },
  );
  tile.tileVisible.fire();
  scene.postRender.fire();
  const block = (id, x, width, height) => ({
    id,
    x,
    y: 0,
    width,
    depth: 10,
    base: 0,
    height,
    faces: ['front', 'right', 'back', 'left', 'roof'],
  });
  // A 20 m block with a taller 10 m block against its right wall.
  const structure = {
    center: initial,
    rotation: 0,
    blocks: [block('a', 0, 20, 15), block('b', 15, 10, 25)],
  };
  map.setStructure(structure, { mode: 'shape', selected: 'b' });
  const drawn = [...calls.entities];
  const faces = drawn.filter((entity) => typeof entity.id === 'string');
  // a: front, back, left, roof (its right wall is inside b); b: all five, its left only above a.
  assert.deepEqual(
    faces.map((entity) => entity.id),
    [
      'shape|a|front|0',
      'shape|a|back|0',
      'shape|a|left|0',
      'shape|a|roof|0',
      'shape|b|front|0',
      'shape|b|right|0',
      'shape|b|back|0',
      'shape|b|left|0',
      'shape|b|roof|0',
    ],
  );
  assert.equal(drawn.filter((entity) => entity.polyline?.positions.length === 16).length, 2);
  assert.equal(drawn.filter((entity) => entity.label).length, 2, 'blocks are numbered');
  const right = faces.find((entity) => entity.id === 'shape|b|right|0');
  assert.deepEqual(
    right.wall.positions.map(({ offset }) => [offset.x, offset.y]),
    [
      [20, -5],
      [20, 5],
    ],
  );
  assert.deepEqual(right.wall.maximumHeights, [initial.height + 25, initial.height + 25]);
  const left = faces.find((entity) => entity.id === 'shape|b|left|0');
  assert.deepEqual(left.wall.minimumHeights, [initial.height + 15, initial.height + 15]);
  const roof = faces.find((entity) => entity.id === 'shape|a|roof|0');
  assert.equal(roof.polygon.height, initial.height + 15);

  map.setStructure({ ...structure }, { mode: 'shape', selected: 'b' });
  assert.ok(calls.entities.has(right), 'an unchanged structure is not redrawn');
  map.setPlan(inspectionPlan(initial));
  assert.equal(calls.entities.has(right), false, 'a plan redraws it faded');
  assert.equal([...calls.entities].filter((entity) => entity.label).length, 0);
  map.setPlan(null);

  map.frame(structure);
  const [framed] = calls.flights.slice(-1);
  assert.deepEqual(framed.sphere.center.offset, new Vector(5, 0, 12.5));
  assert.equal(framed.options.offset.x, 0.3, 'keeps the current heading');

  // Clicks select faces only when allowed and no map selection is active.
  const wall = [...calls.entities].find((entity) => entity.id === 'shape|b|right|0');
  const onWall = { hit: { id: wall, primitive: {} } };
  calls.click({ position: onWall });
  assert.deepEqual(shapes, []);
  map.setInteraction({ select: true, drag: false });
  calls.click({ position: onWall });
  assert.deepEqual(shapes, [['b', 'right']]);
  // A face behind the photorealistic mesh is found by looking through it.
  calls.click({ position: { hit: { primitive: tile }, below: [{ primitive: tile }, onWall.hit] } });
  assert.deepEqual(shapes.at(-1), ['b', 'right']);
  assert.equal(shapes.length, 2);
  map.setStructure(structure, { mode: 'surfaces', selected: null });
  const outlines = [...calls.entities].filter((entity) => entity.polyline?.positions.length === 5);
  assert.equal(outlines.length, 9, 'every chosen surface is outlined');
  map.setStructure(structure, { mode: 'shape', selected: 'b' });
  // While picking, a tap through the translucent structure reaches the mesh behind it.
  map.setPicking(true);
  calls.click({
    position: {
      ...onWall,
      below: [onWall.hit, { primitive: tile }],
      world: new Vector(0.2, 0.8, 530),
    },
  });
  assert.equal(calls.selected.length, 1);
  calls.click({ position: { ...onWall, below: [onWall.hit] } });
  assert.equal(calls.selected.length, 1, 'nothing behind the structure is not a surface');
  map.setPicking(false);

  // Dragging moves a block across the ground plane and pauses the camera controls.
  const radians = (deg) => (deg * Math.PI) / 180;
  const ray = (east) => ({
    x: radians(initial.longitude + east / (111_319.49 * Math.cos(radians(initial.latitude)))),
    y: radians(initial.latitude),
    z: 0,
  });
  const onRoof = {
    hit: { id: [...calls.entities].find((e) => e.id === 'shape|b|roof|0'), primitive: {} },
  };
  calls.handlers.down({ position: { ...onRoof, ray: ray(0) } });
  assert.deepEqual(drags, [], 'dragging is off');
  map.setInteraction({ select: true, drag: true });
  calls.handlers.down({ position: { ...onRoof, ray: ray(0) } });
  assert.equal(scene.screenSpaceCameraController.enableInputs, false);
  calls.handlers.move({ endPosition: { ray: ray(4) } });
  calls.handlers.up({});
  assert.equal(scene.screenSpaceCameraController.enableInputs, true);
  assert.equal(drags.length, 2);
  assert.equal(drags[0][0], 'b');
  near(drags[0][1], 4, 0.01);
  near(drags[0][2], 0, 1e-6);
  assert.equal(drags[1][3], true);

  assert.deepEqual(await map.sampleHeights([initial, initial]), [512, 512]);
  map.setDraft([initial, initial, initial], false);
  assert.equal([...calls.entities].at(-1).polyline.positions.length, 3);
  map.setDraft([], false);
  map.setStructure(null, { mode: 'plain', selected: null });
  assert.equal(calls.entities.size, 0);
  map.destroy();
});

test('the building model is drawn per surface, through the map in x-ray, and clickable', async () => {
  const { sdk, calls, callbacks, tile, scene } = fixture();
  const chosen = [];
  const map = await createMissionMap(
    {},
    config,
    { ...callbacks, onModel: (part, surface) => chosen.push([part, surface]) },
    { cesium: sdk },
  );
  tile.tileVisible.fire();
  scene.postRender.fire();
  const square = (id) => ({
    id,
    part: 'way/7',
    kind: 'wall',
    vertices: [
      [0, 0, 0],
      [4, 0, 0],
      [4, 0, 3],
      [0, 0, 3],
    ],
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
    outline: [[0, 1, 2, 3]],
    normal: [0, -1, 0],
    center: [2, 0, 1.5],
    area: 12,
    planar: true,
    parts: ['way/7'],
  });
  const model = { id: 'way/1', origin: initial, parts: [] };
  const surfaces = [square('way/7|wall|0-0'), square('way/7|wall|0-1')];
  const view = { show: true, xray: false, part: null, surface: null };
  map.setModel(model, surfaces, view);
  const drawn = () => [...calls.primitives].filter((p) => p.geometryInstances);
  const [faces, edges] = drawn();
  assert.deepEqual(
    faces.geometryInstances.map((instance) => instance.id),
    ['model|way/7|wall|0-0', 'model|way/7|wall|0-1'],
  );
  const corners = faces.geometryInstances[0].geometry.boundingSphere.positions;
  assert.deepEqual(corners[2].offset, new Vector(4, 0, 3), 'vertices are ENU from the origin');
  assert.equal(corners[2].origin.height, initial.height);
  assert.equal(edges.geometryInstances.length, 2);
  assert.equal(edges.geometryInstances[0].geometry.positions.length, 5, 'each loop is closed');
  assert.equal(faces.appearance.renderState, undefined, 'the map hides what lies inside it');

  map.setModel(model, surfaces, view);
  assert.ok(calls.primitives.has(faces), 'unchanged input is not redrawn');
  map.setModel(model, surfaces, { ...view, xray: true });
  assert.equal(calls.primitives.has(faces), false);
  const [xray] = drawn();
  assert.equal(xray.appearance.renderState.depthTest.enabled, false, 'x-ray draws over the map');

  // A surface is clicked through the mesh; block faces in front take precedence.
  map.setInteraction({ select: true, drag: false });
  const hit = { id: 'model|way/7|wall|0-1', primitive: xray };
  calls.click({ position: { hit: { primitive: tile }, below: [{ primitive: tile }, hit] } });
  assert.deepEqual(chosen, [['way/7', 'way/7|wall|0-1']]);
  // Picking an endpoint looks through the model to the mesh behind it.
  map.setPicking(true);
  calls.click({
    position: { hit, below: [hit, { primitive: tile }], world: new Vector(0.2, 0.8, 530) },
  });
  assert.equal(calls.selected.length, 1);
  map.setPicking(false);

  map.setModel(model, surfaces, { ...view, show: false });
  assert.equal(drawn().length, 0);
  map.setModel(model, surfaces, view);
  map.setPlan(inspectionPlan(initial));
  assert.equal(
    drawn().filter((p) => p.geometryInstances[0]?.id?.startsWith('model|')).length,
    0,
    'a plan hides the model',
  );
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
