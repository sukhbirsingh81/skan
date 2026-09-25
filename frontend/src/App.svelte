<script lang="ts">
  import { onMount } from 'svelte';
  import CameraView from './CameraView.svelte';
  import InspectionPanel from './InspectionPanel.svelte';
  import MissionMap from './MissionMap.svelte';
  import PlaybackBar from './PlaybackBar.svelte';
  import type { MapConfig } from './cesium';
  import { COVERAGE_COLORS } from './cesium';
  import {
    acceptPlan,
    beginPlanning,
    canPlan,
    createInspection,
    editPick,
    failPlanning,
    hint,
    inspectionRequest,
    resetInspection,
    selectPoint,
    updateSettings,
    updateTarget,
  } from './inspection';
  import type { GeoPoint, InspectionPlan, InspectionSettings, Pick, TargetBox } from './inspection';
  import { isCapturing, lastCapture, poseAt } from './playback';

  let state = createInspection();
  let config: MapConfig | null = null;
  let mapReady = false;
  let mapError = '';
  let surfaceMessage = '';
  let request: AbortController | null = null;
  $: locked = state.stage === 'planning';

  // Playback of the planned flight.
  let time = 0;
  let playing = false;
  let speed = 2;
  let frame = 0;
  let last = 0;
  let playedPlan: InspectionPlan | null = null;
  $: if (state.plan !== playedPlan) {
    playedPlan = state.plan;
    stop();
    time = 0;
  }
  $: pose = state.plan ? poseAt(state.plan.reference, time) : null;
  $: capture = state.plan ? lastCapture(state.plan.viewpoints, time) : -1;
  $: capturing = state.plan
    ? isCapturing(state.plan.viewpoints, time, state.plan.settings.dwell)
    : false;

  function loop(now: number) {
    const plan = state.plan;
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
    if (!state.plan) return;
    if (playing) return stop();
    if (time >= state.plan.duration) time = 0;
    playing = true;
    last = performance.now();
    frame = requestAnimationFrame(loop);
  }
  function seek(value: number) {
    if (state.plan) time = Math.min(state.plan.duration, Math.max(0, value));
  }

  function cancelRequest() {
    request?.abort();
    request = null;
  }
  function startOver() {
    cancelRequest();
    state = resetInspection(state);
    surfaceMessage = '';
  }
  function edit(pick: Pick) {
    if (locked) return;
    cancelRequest();
    state = editPick(state, pick);
    surfaceMessage = '';
  }
  function choosePoint(point: GeoPoint) {
    if (!mapReady || locked) return;
    state = selectPoint(state, point);
    surfaceMessage = '';
  }
  function changeTarget(patch: Partial<Omit<TargetBox, 'center'>>) {
    if (locked) return;
    state = updateTarget(state, patch);
  }
  function changeSettings(patch: Partial<InspectionSettings>) {
    if (locked) return;
    state = updateSettings(state, patch);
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
    if (!mapReady || !canPlan(state) || locked) return;
    cancelRequest();
    const body = inspectionRequest(state);
    state = beginPlanning(state);
    surfaceMessage = '';
    const version = state.version;
    const controller = new AbortController();
    request = controller;
    try {
      const data = await post('/api/inspection/plan', body, controller.signal);
      state = acceptPlan(state, version, data);
    } catch (error) {
      if (!controller.signal.aborted)
        state = failPlanning(
          state,
          version,
          error instanceof Error && error.name !== 'TypeError'
            ? error.message
            : 'Cannot reach the planner. Check that the local services are running and try again.',
        );
    } finally {
      if (request === controller) request = null;
    }
  }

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
<header class="app-header">
  <a href="/" class="wordmark">drone-traj</a>
  <span>Inspection planner</span>
  <span class="header-label">4D planning · simulated flight</span>
</header>
<main class="workspace" class:split={!!state.plan}>
  <section
    class="map-shell"
    class:picking={mapReady && state.selecting !== null && !locked}
    aria-label="Scene"
  >
    {#if config}
      <MissionMap
        {config}
        {state}
        {pose}
        onSelect={choosePoint}
        onReady={() => {
          mapReady = true;
          mapError = '';
        }}
        onError={(message) => {
          mapError = message;
          mapReady = false;
        }}
        onMiss={() => {
          surfaceMessage = 'Click a visible surface on the map.';
        }}
      />
    {/if}

    {#if !mapReady}
      <div class="map-status" role={mapError ? 'alert' : 'status'}>
        {#if mapError}<strong>Map unavailable</strong>
          <p>{mapError}</p>
          <button class="reload" onclick={() => window.location.reload()}>Reload map</button>
        {:else}<span class="spinner" aria-hidden="true"></span>
          <p>Loading 3D map…</p>{/if}
      </div>
    {/if}

    <InspectionPanel
      {state}
      {mapReady}
      {startOver}
      editPick={edit}
      onTarget={changeTarget}
      onSettings={changeSettings}
      {planInspection}
    />

    {#if mapReady}<div class="map-hint" role="status">
        {surfaceMessage || hint(state)}
      </div>{/if}

    {#if state.plan}
      <PlaybackBar
        {time}
        duration={state.plan.duration}
        {playing}
        {speed}
        {capture}
        captures={state.plan.viewpoints.length}
        onToggle={toggle}
        onSeek={seek}
        onSpeed={(value) => (speed = value)}
      />
    {/if}
  </section>

  {#if state.plan && config}
    <section class="camera-pane" aria-labelledby="camera-heading">
      <h2 id="camera-heading">Drone camera</h2>
      {#key state.plan}
        <CameraView {config} plan={state.plan} {pose} {capturing} />
      {/key}
      <p class="camera-caption">
        {#if capture >= 0}
          Last capture: {state.plan.viewpoints[capture].face} face, {capture + 1} of {state.plan
            .viewpoints.length}
        {:else}Flying to the first viewpoint{/if}
      </p>
      <div class="legend" aria-label="Coverage legend">
        <span><i style={`background: ${COVERAGE_COLORS.multiple}`}></i>Seen twice or more</span>
        <span><i style={`background: ${COVERAGE_COLORS.single}`}></i>Seen once</span>
        <span><i style={`background: ${COVERAGE_COLORS.missed}`}></i>Missed</span>
      </div>
      <p class="camera-note">
        The view follows the planned pose exactly. It is a rendering of the map tiles, not a sensor
        model.
      </p>
    </section>
  {/if}
</main>
