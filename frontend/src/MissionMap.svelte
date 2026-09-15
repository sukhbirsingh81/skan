<script lang="ts">
  import { onMount } from 'svelte';
  import type { MissionState, GeoPoint } from './mission';
  import type { TracePoint } from './types';
  import { createMissionMap } from './cesium';
  import type { MapConfig, MissionMapController } from './cesium';

  export let mission: MissionState;
  export let point: TracePoint | null;
  export let onSelect: (point: GeoPoint) => void;
  export let onReady: () => void;
  export let onError: (message: string) => void;
  export let onMiss: () => void;
  let element: HTMLDivElement;
  let controller: MissionMapController | null = null;

  onMount(() => {
    const abort = new AbortController();
    (async () => {
      try {
        const response = await fetch('/api/map-config', { signal: abort.signal });
        if (!response.ok) throw new Error('The map service is unavailable. Reload to try again.');
        const config: MapConfig = await response.json();
        if (!config.configured)
          throw new Error('Map access has not been configured. Contact your administrator.');
        controller = await createMissionMap(
          element,
          config,
          { onSelect, onReady, onError, onMiss },
          { signal: abort.signal },
        );
      } catch (error) {
        if (!abort.signal.aborted)
          onError(error instanceof Error ? error.message : 'The map could not load.');
      }
    })();
    return () => {
      abort.abort();
      controller?.destroy();
    };
  });
  $: if (controller) controller.setSelection(mission.takeoff, mission.landing);
  $: if (controller) controller.setPlan(mission.plan);
  $: if (controller) controller.setAircraft(point);
  $: if (controller)
    controller.setPicking(
      mission.selecting !== null && !['planning', 'simulating', 'playing'].includes(mission.stage),
    );
</script>

<div
  class="mission-map"
  bind:this={element}
  role="region"
  aria-label="Google photorealistic 3D map. Click a visible surface to select a mission point."
></div>
