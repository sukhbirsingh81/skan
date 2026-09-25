<script lang="ts">
  import { onMount } from 'svelte';
  import type { InspectionState, GeoPoint, PoseSample } from './inspection';
  import { createMissionMap } from './cesium';
  import type { MapConfig, MissionMapController } from './cesium';

  export let config: MapConfig;
  export let state: InspectionState;
  export let pose: PoseSample | null;
  export let onSelect: (point: GeoPoint) => void;
  export let onReady: () => void;
  export let onError: (message: string) => void;
  export let onMiss: () => void;
  let element: HTMLDivElement;
  let controller: MissionMapController | null = null;

  onMount(() => {
    const abort = new AbortController();
    createMissionMap(
      element,
      config,
      { onSelect, onReady, onError, onMiss },
      { signal: abort.signal },
    )
      .then((created) => {
        controller = created;
      })
      .catch((error) => {
        if (!abort.signal.aborted)
          onError(error instanceof Error ? error.message : 'The map could not load.');
      });
    return () => {
      abort.abort();
      controller?.destroy();
    };
  });
  $: if (controller)
    controller.setMarkers({ base: state.base, takeoff: state.takeoff, landing: state.landing });
  $: if (controller) controller.setTarget(state.target);
  $: if (controller) controller.setPlan(state.plan);
  $: if (controller) controller.setPose(pose);
  $: if (controller) controller.setPicking(state.selecting !== null && state.stage !== 'planning');
</script>

<div
  class="mission-map"
  bind:this={element}
  role="region"
  aria-label="Google photorealistic 3D map. Click visible surfaces to mark the structure and the flight endpoints."
></div>
