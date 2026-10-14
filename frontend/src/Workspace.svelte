<script lang="ts">
  import { onMount } from 'svelte';
  import AccountMenu from './AccountMenu.svelte';
  import CameraView from './CameraView.svelte';
  import ControlCenter from './ControlCenter.svelte';
  import type { Actions } from './ControlCenter.svelte';
  import Logo from './Logo.svelte';
  import MissionMap from './MissionMap.svelte';
  import PlaybackBar from './PlaybackBar.svelte';
  import type { MapConfig, Marker, MissionMapController } from './cesium';
  import { buildModel, modelSurfaces, setGroundOffset, updatePart } from './building';
  import type { BuildingData, BuildingModel } from './building';
  import { exportName, surfacesGlb, surfacesJson } from './modelExport';
  import {
    DEFAULT_HEIGHT,
    STEPS,
    acceptPlan,
    addModel,
    addRectangles,
    attachModel,
    beginLookup,
    beginPick,
    beginPlanning,
    canOpenStep,
    canPlan,
    cancelPick,
    clearStructure,
    createInspection,
    deleteBlock,
    duplicateBlock,
    editModel,
    failLookup,
    failPlanning,
    finishOutline,
    inspectionRequest,
    instruction,
    isStepDone,
    nudgeBlock,
    pickForStep,
    rebuildFromModel,
    resetInspection,
    rotateStructure,
    selectBlock,
    selectModel,
    selectPoint,
    setLandAtTakeoff,
    setModelDisplay,
    setSurfaces,
    stackBlock,
    toggleSurface,
    updateBlock,
    updateSettings,
  } from './inspection';
  import type { Face, GeoPoint } from './inspection';
  import {
    BLOCK_LIMITS,
    evenHeights,
    fromStructure,
    OUTLINE_BLOCKS,
    median,
    outlineToRectangles,
    rotateFromEnu,
    sliceRectangle,
    splitByHeight,
  } from './shape';
  import { isCapturing, lastCapture, poseAt } from './playback';
  import type { Session } from './session';

  let { session, onSignOut }: { session: Session; onSignOut: () => void } = $props();

  let mission = $state.raw(createInspection());
  let step = $state(0);
  let panelOpen = $state(true);
  let config = $state.raw<MapConfig | null>(null);
  let mapReady = $state(false);
  let mapError = $state('');
  let missed = $state(false);
  let map: MissionMapController | null = null;
  let request: AbortController | null = null;

  const id = $derived(STEPS[step].id);
  const lookup = $derived(!!config?.building_lookup);
  const prompt = $derived(missed ? 'Tap a visible surface on the map.' : instruction(mission));
  const picking = $derived(
    mapReady && mission.selecting !== null && mission.stage !== 'planning' && !mission.lookingUp,
  );
  const view = $derived({
    mode:
      id === 'shape'
        ? ('shape' as const)
        : id === 'surfaces'
          ? ('surfaces' as const)
          : ('plain' as const),
    selected: mission.selected,
    // Blocks can be hidden while shaping, to compare the model with the map alone.
    hidden: id === 'shape' && !!mission.model && !mission.modelDisplay.blocks,
  });
  const surfaces = $derived(mission.model ? modelSurfaces(mission.model) : []);
  const modelView = $derived({
    show: mission.modelDisplay.show && (id === 'ground' || id === 'shape'),
    xray: mission.modelDisplay.xray,
    part: mission.modelPart,
    surface: mission.modelSurface,
  });
  const interaction = $derived({
    select: mapReady && (id === 'shape' || id === 'surfaces'),
    drag: mapReady && id === 'shape' && !mission.selecting && mission.stage !== 'planning',
  });
  const draft = $derived({ points: mission.corners, closed: false });
  const markers = $derived.by(() => {
    const list: Marker[] = [];
    if (mission.base && !mission.structure)
      list.push({ id: 'ground', kind: 'ground', point: mission.base, label: 'Ground' });
    mission.corners.forEach((point, index) =>
      list.push({ id: `corner-${index}`, kind: 'corner', point, label: `${index + 1}` }),
    );
    if (mission.takeoff)
      list.push({
        id: 'takeoff',
        kind: 'takeoff',
        point: mission.takeoff,
        label: mission.landAtTakeoff ? 'Takeoff and landing' : 'Takeoff',
      });
    if (mission.landing && !mission.landAtTakeoff)
      list.push({ id: 'landing', kind: 'landing', point: mission.landing, label: 'Landing' });
    return list;
  });

  // Playback of the planned flight.
  let time = $state(0);
  let playing = $state(false);
  let cameraOpen = $state(true);
  let speed = $state(2);
  let frame = 0;
  let last = 0;
  const pose = $derived(mission.plan ? poseAt(mission.plan.reference, time) : null);
  const capture = $derived(mission.plan ? lastCapture(mission.plan.viewpoints, time) : -1);
  const capturing = $derived(
    mission.plan ? isCapturing(mission.plan.viewpoints, time, mission.plan.settings.dwell) : false,
  );
  const caption = $derived.by(() => {
    const plan = mission.plan;
    if (!plan) return '';
    if (capture < 0) return 'Flying to the first photo';
    const { face, block } = plan.viewpoints[capture];
    const name = `${face[0].toUpperCase()}${face.slice(1)}`;
    const where =
      block !== undefined && (mission.structure?.blocks.length ?? 0) > 1
        ? `Block ${block + 1} · ${face}`
        : name;
    return `Photo ${capture + 1} of ${plan.viewpoints.length} · ${where}`;
  });

  function loop(now: number) {
    const plan = mission.plan;
    if (!playing || !plan) return;
    time = Math.min(plan.duration, time + ((now - last) / 1000) * speed);
    last = now;
    if (time >= plan.duration) {
      playing = false;
      return;
    }
    frame = requestAnimationFrame(loop);
  }
  function stop() {
    playing = false;
    cancelAnimationFrame(frame);
  }
  function toggle() {
    if (!mission.plan) return;
    if (playing) return stop();
    if (time >= mission.plan.duration) time = 0;
    playing = true;
    last = performance.now();
    frame = requestAnimationFrame(loop);
  }
  function seek(value: number) {
    if (mission.plan) time = Math.min(mission.plan.duration, Math.max(0, value));
  }

  /** Every change to the mission ends playback, since the plan it played is gone. */
  function update(next: typeof mission) {
    if (next === mission) return;
    if (next.plan !== mission.plan) {
      stop();
      time = 0;
    }
    missed = false;
    mission = next;
  }

  function goToStep(index: number) {
    if (index < 0 || index >= STEPS.length || !canOpenStep(mission, index)) return;
    if (mission.stage === 'planning') return;
    step = index;
    const pick = pickForStep(mission, STEPS[index].id, lookup);
    update(pick ? beginPick(mission, pick) : cancelPick(mission));
  }

  function choosePoint(point: GeoPoint) {
    if (!picking) return;
    if (mission.selecting === 'building') {
      lookUpBuilding(point);
      return;
    }
    const before = mission;
    update(selectPoint(mission, point));
    if (mission === before || mission.notice) return;
    // Bring a new structure close, so it is easy to refine.
    if (!before.structure && mission.structure) map?.frame(mission.structure);
    // Steps that are only a map selection move on by themselves once it is made.
    if ((id === 'ground' || id === 'flight') && isStepDone(mission, id) && !mission.selecting)
      goToStep(step + 1);
  }

  const isOutline = (value: unknown): value is BuildingData =>
    typeof value === 'object' &&
    value !== null &&
    'outline' in value &&
    'id' in value &&
    typeof value.id === 'string' &&
    Array.isArray(value.outline) &&
    value.outline.length >= 3 &&
    value.outline.every(
      (pair: unknown) =>
        Array.isArray(pair) && pair.length === 2 && pair.every((n) => Number.isFinite(n)),
    ) &&
    (!('parts' in value) || Array.isArray(value.parts));

  /**
   * Looks up the building, rebuilds it from its OpenStreetMap parts and makes
   * blocks from them. When OSM has no height for any part, or the parts could
   * not be loaded, the old way is kept: the outline is split into blocks whose
   * roofs are measured on the 3D map.
   */
  async function lookUpBuilding(point: GeoPoint) {
    const started = beginLookup(mission);
    if (started === mission || !mission.base) return;
    update(started);
    const version = mission.version;
    const stale = () => mission.version !== version || !mission.lookingUp;
    try {
      const query = new URLSearchParams({
        latitude: String(point.latitude),
        longitude: String(point.longitude),
      });
      const response = await fetch(`/api/building-outline?${query}`);
      const data: unknown = await response.json().catch(() => null);
      if (!response.ok || !isOutline(data)) {
        const message =
          typeof data === 'object' &&
          data !== null &&
          'error' in data &&
          typeof data.error === 'string'
            ? data.error
            : 'The building lookup failed. Draw the shape instead.';
        throw new Error(message);
      }
      if (stale() || !mission.base) return;
      const model = buildModel(data, mission.base);
      if (!model)
        throw new Error('The mapped outline is too small to use. Draw the shape instead.');
      const credit = `${data.name ? `${data.name}, ` : ''}© OpenStreetMap contributors`;
      const before = mission;
      // Without its parts, a building's mapped height is its tallest point (a spire,
      // say) and would stand for all of it: measure the roofs on the map instead.
      if (model.partsComplete && model.parts.some((part) => part.sources.height !== 'default'))
        update(addModel(mission, model, credit));
      else await measureOnMap(data, model, credit, stale);
      if (!model.partsComplete && mission.model)
        update({
          ...mission,
          notice: "The building's parts could not be loaded; its heights were measured on the map.",
        });
      if (!before.structure && mission.structure) map?.frame(mission.structure);
    } catch (error) {
      if (!stale())
        update(
          failLookup(
            mission,
            error instanceof Error && error.name !== 'TypeError'
              ? error.message
              : 'The building lookup is unavailable. Draw the shape instead.',
          ),
        );
    }
  }

  /** Blocks from the outline, each as high as the roof measured on the 3D map above it. */
  async function measureOnMap(
    data: BuildingData,
    model: BuildingModel,
    credit: string,
    stale: () => boolean,
  ) {
    if (!mission.base) return;
    const outline = data.outline.map(([longitude, latitude]) => ({ longitude, latitude }));
    const room = BLOCK_LIMITS.count - (mission.structure?.blocks.length ?? 0);
    const shaped = outlineToRectangles(outline, mission.base, mission.structure, room);
    const frame = { center: shaped.center, rotation: shaped.rotation, blocks: [] };
    // Measure the roof along each rectangle, and split it where the height changes.
    const sliced = shaped.rectangles.map((rectangle) => sliceRectangle(rectangle));
    const points = sliced.flatMap((slices) =>
      slices.points.map(([x, y]) => fromStructure(frame, x, y)),
    );
    const sampled = (await map?.sampleHeights(points)) ?? points.map(() => null);
    if (stale()) return;
    let offset = 0;
    const measured = sliced.map((slices) =>
      sampled
        .slice(offset, (offset += slices.points.length))
        .map((h) => (h === null ? null : h - shaped.center.height))
        .map((h) => (h !== null && h >= 2 ? h : null)),
    );
    let parts = sliced.flatMap((slices, i) => splitByHeight(slices, measured[i]));
    // Too many pieces to edit: keep the outline's blocks whole, each at its typical height.
    if (parts.length > Math.min(room, 2 * OUTLINE_BLOCKS))
      parts = sliced.map((slices, i) => ({
        rectangle: slices.rectangle,
        height: median(measured[i].filter((h): h is number => h !== null)),
      }));
    const heights = evenHeights(parts.map((part) => part.height ?? DEFAULT_HEIGHT));
    const rectangles = parts.map((part) => part.rectangle);
    const added = addRectangles(mission, frame, rectangles, heights, credit);
    // The model takes the tallest measured height, marked as measured on the map.
    const tallest = Math.max(...heights);
    const measuredModel: BuildingModel = {
      ...model,
      parts: model.parts.map((part) => ({
        ...part,
        height: Math.max(part.base + 1, tallest),
        sources: { ...part.sources, height: 'map' },
      })),
    };
    update(
      added.nextBlock > mission.nextBlock
        ? attachModel(added, measuredModel, added.nextBlock - mission.nextBlock)
        : added,
    );
  }

  /** Saves a file the browser built, under `name`. */
  function save(name: string, type: string, bytes: BlobPart) {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function download(format: 'glb' | 'json') {
    const model = mission.model;
    if (!model) return;
    if (format === 'glb')
      save(exportName(model, 'glb'), 'model/gltf-binary', surfacesGlb(model, surfaces) as BlobPart);
    else {
      const selected = mission.modelSurface ? [mission.modelSurface] : [];
      const json = JSON.stringify(surfacesJson(model, surfaces, selected), null, 1);
      save(exportName(model, 'json'), 'application/json', json);
    }
  }

  function chooseModel(part: string, surface: string) {
    update(
      mission.modelSurface === surface
        ? selectModel(mission, null)
        : selectModel(mission, part, surface),
    );
  }

  function chooseShape(block: string, face: Face) {
    if (id === 'surfaces') update(toggleSurface(selectBlock(mission, block), block, face));
    else update(selectBlock(mission, block));
  }

  // Where the dragged block was when the drag started, in the structure frame.
  let dragStart: { block: string; x: number; y: number } | null = null;
  function dragBlock(block: string, east: number, north: number, done: boolean) {
    const structure = mission.structure;
    const current = structure?.blocks.find((b) => b.id === block);
    if (!structure || !current) return;
    if (dragStart?.block !== block) {
      dragStart = { block, x: current.x, y: current.y };
      update(selectBlock(mission, block));
    }
    const [dx, dy] = rotateFromEnu(structure.rotation, east, north);
    const snap = (value: number) => Math.round(value * 10) / 10;
    update(updateBlock(mission, block, { x: snap(dragStart.x + dx), y: snap(dragStart.y + dy) }));
    if (done) dragStart = null;
  }

  function cancelRequest() {
    request?.abort();
    request = null;
  }

  async function post(url: string, body: unknown, signal: AbortSignal) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error('The planner returned an unreadable response. Try again.');
    }
    if (!response.ok) {
      const message =
        typeof data === 'object' &&
        data !== null &&
        'error' in data &&
        typeof data.error === 'string'
          ? data.error
          : 'The request could not be completed. Try again.';
      throw new Error(message);
    }
    return data;
  }

  async function planInspection() {
    if (!mapReady || !canPlan(mission)) return;
    cancelRequest();
    const body = inspectionRequest(mission);
    update(beginPlanning(mission));
    const version = mission.version;
    const controller = new AbortController();
    request = controller;
    try {
      const data = await post('/api/inspection/plan', body, controller.signal);
      update(acceptPlan(mission, version, data));
    } catch (error) {
      if (!controller.signal.aborted)
        update(
          failPlanning(
            mission,
            version,
            error instanceof Error && error.name !== 'TypeError'
              ? error.message
              : 'Cannot reach the planner. Check that the local services are running and try again.',
          ),
        );
    } finally {
      if (request === controller) request = null;
    }
  }

  const actions: Actions = {
    pick: (pick) => update(beginPick(mission, pick)),
    cancelPick: () => update(cancelPick(mission)),
    shape: {
      tool: (tool) => update(beginPick(mission, tool)),
      cancelPick: () => update(cancelPick(mission)),
      finishOutline: () => update(finishOutline(mission)),
      select: (block) => update(selectBlock(mission, block)),
      block: (block, patch) => update(updateBlock(mission, block, patch)),
      nudge: (block, east, north) => update(nudgeBlock(mission, block, east, north)),
      stack: (block) => update(stackBlock(mission, block)),
      duplicate: (block) => update(duplicateBlock(mission, block)),
      remove: (block) => update(deleteBlock(mission, block)),
      rotate: (rotation) => update(rotateStructure(mission, rotation)),
      clear: () => update(clearStructure(mission)),
      model: {
        select: (part, surface = null) => update(selectModel(mission, part, surface)),
        part: (part, patch) =>
          mission.model && update(editModel(mission, updatePart(mission.model, part, patch))),
        ground: (offset) =>
          mission.model && update(editModel(mission, setGroundOffset(mission.model, offset))),
        display: (patch) => update(setModelDisplay(mission, patch)),
        rebuild: () => update(rebuildFromModel(mission)),
        download,
      },
    },
    settings: (patch) => update(updateSettings(mission, patch)),
    surface: (block, face) => update(toggleSurface(mission, block, face)),
    surfaces: (set) => update(setSurfaces(mission, set)),
    landAtTakeoff: (enabled) => update(setLandAtTakeoff(mission, enabled)),
    plan: planInspection,
    search: async (query) => (map ? map.search(query) : null),
    startOver: () => {
      cancelRequest();
      update(resetInspection(mission));
      step = 0;
      panelOpen = true;
    },
  };

  onMount(() => {
    const abort = new AbortController();
    fetch('/api/map-config', { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('The map service is unavailable. Reload to try again.');
        const loaded: MapConfig = await response.json();
        if (!loaded.configured)
          throw new Error('Map access has not been configured. Contact your administrator.');
        config = loaded;
      })
      .catch((error) => {
        if (!abort.signal.aborted)
          mapError = error instanceof Error ? error.message : 'The map could not load.';
      });
    return () => {
      abort.abort();
      cancelRequest();
      stop();
    };
  });
</script>

<svelte:head><title>drone-traj · Inspection planner</title></svelte:head>

<main
  class="workspace"
  style={`--panel-space: ${panelOpen ? 408 : 200}px`}
  aria-label="Inspection planner"
>
  {#if config}
    <MissionMap
      {config}
      {markers}
      structure={mission.structure}
      {view}
      {draft}
      model={mission.model}
      {surfaces}
      {modelView}
      plan={mission.plan}
      {pose}
      {picking}
      {interaction}
      onSelect={choosePoint}
      onShape={chooseShape}
      onModel={chooseModel}
      onDrag={dragBlock}
      onReady={() => {
        mapReady = true;
        mapError = '';
      }}
      onError={(message) => {
        mapError = message;
        mapReady = false;
      }}
      onMiss={() => (missed = true)}
      onController={(controller) => (map = controller)}
    />
  {/if}

  <div class="brand glass">
    <Logo size={28} wordmark />
    <span class="product">Inspection planner</span>
  </div>

  <AccountMenu {session} {onSignOut} />

  {#if mapReady && prompt}
    <div class="prompt glass" class:notice={!!mission.notice || missed} role="status">
      {#if picking}<span class="pulse" aria-hidden="true"></span>{/if}
      <span>{prompt}</span>
    </div>
  {/if}

  {#if !mapReady}
    <div class="status glass" role={mapError ? 'alert' : 'status'}>
      {#if mapError}
        <strong>Map unavailable</strong>
        <p>{mapError}</p>
        <button class="button primary" onclick={() => window.location.reload()}>Reload</button>
      {:else}
        <span class="spinner" aria-hidden="true"></span>
        <p>Loading the 3D map…</p>
      {/if}
    </div>
  {/if}

  {#if mission.plan && config}
    {#if cameraOpen}
      {#key mission.plan}
        <CameraView
          {config}
          plan={mission.plan}
          {pose}
          {capturing}
          {caption}
          onClose={() => (cameraOpen = false)}
        />
      {/key}
    {:else}
      <button class="camera-pill glass" onclick={() => (cameraOpen = true)}>
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
          <rect
            x="2"
            y="5"
            width="12"
            height="10"
            rx="2.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
          />
          <path
            d="M14 9l4-2.5v7L14 11"
            fill="none"
            stroke="currentColor"
            stroke-width="1.7"
            stroke-linejoin="round"
          />
        </svg>
        Drone camera
      </button>
    {/if}
    <PlaybackBar
      {time}
      duration={mission.plan.duration}
      {playing}
      {speed}
      {capture}
      captures={mission.plan.viewpoints.length}
      onToggle={toggle}
      onSeek={seek}
      onSpeed={(value) => (speed = value)}
    />
  {/if}

  <ControlCenter
    {mission}
    {step}
    {mapReady}
    {lookup}
    open={panelOpen}
    onStep={goToStep}
    onOpen={(open) => (panelOpen = open)}
    {actions}
  />
</main>

<style>
  .workspace {
    position: relative;
    height: 100%;
    overflow: hidden;
    background: #c9d3de;
  }
  .brand {
    position: absolute;
    top: 16px;
    left: 16px;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 12px;
    height: 44px;
    padding: 0 16px 0 8px;
    border-radius: 22px;
  }
  .camera-pill {
    position: absolute;
    top: 76px;
    left: 16px;
    z-index: 15;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 40px;
    padding: 0 16px 0 12px;
    border-radius: 20px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .product {
    padding-left: 12px;
    border-left: 1px solid var(--separator);
    font-size: 14px;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .prompt {
    position: absolute;
    top: 16px;
    left: 50%;
    z-index: 20;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(520px, calc(100% - 520px));
    min-height: 44px;
    padding: 10px 18px;
    border-radius: 22px;
    transform: translateX(-50%);
    font-size: 15px;
    font-weight: 600;
    animation: appear 0.3s var(--ease);
  }
  @keyframes appear {
    from {
      opacity: 0;
      transform: translate(-50%, -6px);
    }
  }
  .prompt.notice {
    color: var(--warning);
  }
  .pulse {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: var(--accent);
    animation: pulse 1.4s ease-out infinite;
  }
  @keyframes pulse {
    0% {
      box-shadow: 0 0 0 0 rgb(10 108 255 / 0.5);
    }
    100% {
      box-shadow: 0 0 0 12px rgb(10 108 255 / 0);
    }
  }
  .status {
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 10;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    max-width: 360px;
    padding: 24px 28px;
    border-radius: var(--radius-l);
    transform: translate(-50%, -50%);
    text-align: center;
  }
  .status p {
    color: var(--text-secondary);
  }
  .status .spinner {
    width: 26px;
    height: 26px;
    color: var(--accent);
  }
  @media (max-width: 900px) {
    .product {
      display: none;
    }
    .prompt {
      top: 68px;
      max-width: calc(100% - 32px);
    }
  }
  @media (max-width: 640px) {
    .brand {
      top: 8px;
      left: 8px;
    }
  }
</style>
