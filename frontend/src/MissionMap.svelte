<script lang="ts">
  import { onMount } from 'svelte';
  import type { Face, GeoPoint, InspectionPlan, PoseSample, TargetBox } from './inspection';
  import { createMissionMap } from './cesium';
  import type { MapConfig, Marker, MissionMapController } from './cesium';

  let {
    config,
    markers,
    target,
    faces,
    plan,
    pose,
    picking,
    onSelect,
    onReady,
    onError,
    onMiss,
    onController,
  }: {
    config: MapConfig;
    markers: Marker[];
    target: TargetBox | null;
    faces: Face[];
    plan: InspectionPlan | null;
    pose: PoseSample | null;
    picking: boolean;
    onSelect: (point: GeoPoint) => void;
    onReady: () => void;
    onError: (message: string) => void;
    onMiss: () => void;
    onController?: (controller: MissionMapController | null) => void;
  } = $props();
  let element: HTMLDivElement;
  let controller = $state<MissionMapController | null>(null);

  onMount(() => {
    const abort = new AbortController();
    createMissionMap(
      element,
      config,
      {
        onSelect: (point) => onSelect(point),
        onReady: () => onReady(),
        onError: (message) => onError(message),
        onMiss: () => onMiss(),
      },
      { signal: abort.signal },
    )
      .then((created) => {
        controller = created;
        onController?.(created);
      })
      .catch((error) => {
        if (!abort.signal.aborted)
          onError(error instanceof Error ? error.message : 'The map could not load.');
      });
    return () => {
      abort.abort();
      onController?.(null);
      controller?.destroy();
    };
  });
  $effect(() => controller?.setMarkers(markers));
  $effect(() => controller?.setTarget(target, faces));
  $effect(() => controller?.setPlan(plan));
  $effect(() => controller?.setPose(pose));
  $effect(() => controller?.setPicking(picking));
</script>

<div
  class="mission-map"
  class:picking
  bind:this={element}
  role="region"
  aria-label="Photorealistic 3D map. Tap visible surfaces to mark the structure and the flight endpoints."
></div>

<style>
  .mission-map {
    position: absolute;
    inset: 0;
    background: #c9d3de;
  }
  .picking :global(canvas) {
    cursor: crosshair;
  }
</style>
