<script lang="ts">
  import { onMount } from 'svelte';
  import MissionMap from './MissionMap.svelte';
  import MissionPanel from './MissionPanel.svelte';
  import {
    acceptPlan,
    beginPlanning,
    canPlan,
    createMission,
    editPoint,
    failMission,
    missionHint,
    resetMission,
    selectPoint,
  } from './mission';
  import type { GeoPoint, MissionPoint } from './mission';

  let mission = createMission();
  let mapReady = false;
  let mapError = '';
  let surfaceMessage = '';
  let request: AbortController | null = null;
  $: locked = mission.stage === 'planning';

  function cancelRequest() {
    request?.abort();
    request = null;
  }
  function startOver() {
    cancelRequest();
    mission = resetMission(mission);
    surfaceMessage = '';
  }
  function changePoint(which: MissionPoint) {
    if (locked) return;
    cancelRequest();
    mission = editPoint(mission, which);
    surfaceMessage = '';
  }
  function choosePoint(point: GeoPoint) {
    if (!mapReady || locked) return;
    mission = selectPoint(mission, point);
    surfaceMessage = '';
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
      throw {
        status: response.status,
        message: 'The planner returned an unreadable response. Try again.',
      };
    }
    if (!response.ok) {
      const message =
        typeof data === 'object' &&
        data !== null &&
        'error' in data &&
        typeof data.error === 'string'
          ? data.error
          : 'The request could not be completed. Try again.';
      throw { status: response.status, message };
    }
    return data;
  }
  function requestFailure(error: unknown): { status: number; message: string } {
    if (
      typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof error.message === 'string' &&
      'status' in error &&
      typeof error.status === 'number'
    )
      return { status: error.status, message: error.message };
    return {
      status: 0,
      message: 'Cannot reach the planner. Check that the local service is running and try again.',
    };
  }
  async function planRoute() {
    if (!mapReady || !canPlan(mission) || locked) return;
    cancelRequest();
    mission = beginPlanning(mission);
    surfaceMessage = '';
    const version = mission.version;
    const controller = new AbortController();
    request = controller;
    try {
      const data = await post(
        '/api/mission/plan',
        { takeoff: mission.takeoff, landing: mission.landing },
        controller.signal,
      );
      mission = acceptPlan(mission, version, data);
    } catch (error) {
      if (!controller.signal.aborted)
        mission = failMission(mission, version, requestFailure(error).message);
    } finally {
      if (request === controller) request = null;
    }
  }
  onMount(() => cancelRequest);
</script>

<svelte:head><title>drone-traj · Flight planner</title></svelte:head>
<header class="app-header">
  <a href="/" class="wordmark">drone-traj</a>
  <span>Flight planner</span>
  <span class="header-label">4D planning</span>
</header>
<main class="map-shell" class:picking={mapReady && mission.selecting !== null && !locked}>
  <MissionMap
    {mission}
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

  {#if !mapReady}
    <div class="map-status" role={mapError ? 'alert' : 'status'}>
      {#if mapError}<strong>Map unavailable</strong>
        <p>{mapError}</p>
        <button class="reload" onclick={() => window.location.reload()}>Reload map</button>
      {:else}<span class="spinner" aria-hidden="true"></span>
        <p>Loading 3D map…</p>{/if}
    </div>
  {/if}

  <MissionPanel {mission} {mapReady} {startOver} {changePoint} {planRoute} />

  {#if mapReady}<div class="map-hint" role="status">
      {surfaceMessage || missionHint(mission)}
    </div>{/if}
</main>
