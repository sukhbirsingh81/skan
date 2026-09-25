<script lang="ts">
  import { onMount } from 'svelte';
  import { createCameraView } from './cesium';
  import type { CameraViewController, MapConfig } from './cesium';
  import type { InspectionPlan, PoseSample } from './inspection';

  export let config: MapConfig;
  export let plan: InspectionPlan;
  export let pose: PoseSample | null;
  export let capturing: boolean;
  let element: HTMLDivElement;
  let controller: CameraViewController | null = null;
  let error = '';

  onMount(() => {
    const abort = new AbortController();
    createCameraView(element, config, { signal: abort.signal })
      .then((created) => {
        controller = created;
      })
      .catch((failure) => {
        if (!abort.signal.aborted)
          error = failure instanceof Error ? failure.message : 'The camera view could not load.';
      });
    return () => {
      abort.abort();
      controller?.destroy();
    };
  });
  $: if (controller && pose) controller.setPose(plan, pose);
</script>

<div class="camera-frame" style={`aspect-ratio: ${plan.camera.aspect}`}>
  <div
    class="camera-view"
    bind:this={element}
    role="img"
    aria-label="Simulated view from the drone camera"
  ></div>
  {#if capturing}<div class="capture-flash" aria-hidden="true"></div>{/if}
  {#if error}<p class="camera-error" role="alert">{error}</p>{/if}
  {#if pose}<div class="camera-hud">
      <span>Heading {Math.round((90 - pose.heading + 360) % 360)}°</span>
      <span>Gimbal {Math.round(pose.pitch)}°</span>
      <span>Altitude {pose.position[2].toFixed(1)} m</span>
    </div>{/if}
</div>
