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
  import {
    STEPS,
    acceptPlan,
    beginPick,
    beginPlanning,
    canOpenStep,
    canPlan,
    cancelPick,
    createInspection,
    failPlanning,
    inspectionRequest,
    instruction,
    isStepDone,
    nudgeTarget,
    pickForStep,
    resetInspection,
    selectPoint,
    setLandAtTakeoff,
    toggleFace,
    updateSettings,
    updateTarget,
  } from './inspection';
  import type { GeoPoint } from './inspection';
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
  const prompt = $derived(missed ? 'Tap a visible surface on the map.' : instruction(mission));
  const picking = $derived(mapReady && mission.selecting !== null && mission.stage !== 'planning');
  const showFaces = $derived(step >= STEPS.findIndex((s) => s.id === 'surfaces'));
  const markers = $derived.by(() => {
    const list: Marker[] = [];
    if (mission.base && !mission.target)
      list.push({ id: 'ground', kind: 'ground', point: mission.base, label: 'Ground' });
    mission.corners.forEach((point, index) =>
      list.push({ id: `corner-${index}`, kind: 'corner', point, label: `Corner ${index + 1}` }),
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
    const face = plan.viewpoints[capture].face;
    return `Photo ${capture + 1} of ${plan.viewpoints.length} · ${face[0].toUpperCase()}${face.slice(1)}`;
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
    const pick = pickForStep(mission, STEPS[index].id);
    update(pick ? beginPick(mission, pick) : cancelPick(mission));
  }

  function choosePoint(point: GeoPoint) {
    if (!picking) return;
    const before = mission;
    update(selectPoint(mission, point));
    if (mission === before || mission.notice) return;
    // Bring a newly marked structure close, so its footprint is easy to fit.
    if (!before.target && mission.target) map?.frame(mission.target);
    // Steps that are only a map selection move on by themselves once it is made.
    const following = STEPS[step + 1]?.id;
    if (
      (id === 'ground' || id === 'top' || id === 'flight') &&
      isStepDone(mission, id) &&
      following &&
      (mission.selecting === null || mission.selecting === pickForStep(mission, following))
    )
      goToStep(step + 1);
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
    target: (patch) => update(updateTarget(mission, patch)),
    nudge: (east, north) => update(nudgeTarget(mission, east, north)),
    settings: (patch) => update(updateSettings(mission, patch)),
    toggleFace: (face) => update(toggleFace(mission, face)),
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
      target={mission.target}
      faces={showFaces ? mission.settings.faces : []}
      plan={mission.plan}
      {pose}
      {picking}
      onSelect={choosePoint}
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
