<script lang="ts">
  import { onMount } from 'svelte';
  import type { BuildingModel, Surface } from './building';
  import type { Face, GeoPoint, InspectionPlan, PoseSample, Structure } from './inspection';
  import { createMissionMap } from './cesium';
  import type { MapConfig, Marker, MissionMapController, ModelView, StructureView } from './cesium';

  let {
    config,
    markers,
    structure,
    view,
    draft,
    model,
    surfaces,
    modelView,
    plan,
    pose,
    picking,
    interaction,
    onSelect,
    onShape,
    onModel,
    onDrag,
    onReady,
    onError,
    onMiss,
    onController,
  }: {
    config: MapConfig;
    markers: Marker[];
    structure: Structure | null;
    view: StructureView;
    draft: { points: GeoPoint[]; closed: boolean };
    model: BuildingModel | null;
    surfaces: Surface[];
    modelView: ModelView;
    plan: InspectionPlan | null;
    pose: PoseSample | null;
    picking: boolean;
    interaction: { select: boolean; drag: boolean };
    onSelect: (point: GeoPoint) => void;
    onShape: (block: string, face: Face) => void;
    onModel: (part: string, surface: string) => void;
    onDrag: (block: string, east: number, north: number, done: boolean) => void;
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
        onShape: (block, face) => onShape(block, face),
        onModel: (part, surface) => onModel(part, surface),
        onDrag: (block, east, north, done) => onDrag(block, east, north, done),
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
  $effect(() => controller?.setStructure(structure, view));
  $effect(() => controller?.setDraft(draft.points, draft.closed));
  $effect(() => controller?.setModel(model, surfaces, modelView));
  $effect(() => controller?.setPlan(plan));
  $effect(() => controller?.setPose(pose));
  $effect(() => controller?.setPicking(picking));
  $effect(() => controller?.setInteraction(interaction));
</script>

<div
  class="mission-map"
  class:picking
  class:movable={interaction.drag && !picking}
  bind:this={element}
  role="region"
  aria-label="Photorealistic 3D map. Tap visible surfaces to shape the structure and place the flight endpoints."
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
  .movable :global(canvas) {
    cursor: grab;
  }
</style>
