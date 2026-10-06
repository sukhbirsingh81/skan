<script lang="ts">
  import { onMount } from 'svelte';
  import { createCameraView } from './cesium';
  import type { CameraViewController, MapConfig } from './cesium';
  import type { InspectionPlan, PoseSample } from './inspection';

  /**
   * The simulated drone camera, as a picture-in-picture window over the map.
   * It runs a second viewer that streams its own tiles; closing it releases them.
   */
  let {
    config,
    plan,
    pose,
    capturing,
    caption,
    onClose,
  }: {
    config: MapConfig;
    plan: InspectionPlan;
    pose: PoseSample | null;
    capturing: boolean;
    caption: string;
    onClose: () => void;
  } = $props();
  let element: HTMLDivElement;
  let controller = $state<CameraViewController | null>(null);
  let error = $state('');
  let expanded = $state(false);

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
  $effect(() => {
    if (controller && pose) controller.setPose(plan, pose);
  });
</script>

<section class="camera glass" class:expanded aria-label="Drone camera">
  <header>
    <span class="live" class:on={capturing} aria-hidden="true"></span>
    <h2>Drone camera</h2>
    <button
      class="icon-button"
      aria-label={expanded ? 'Make smaller' : 'Make larger'}
      onclick={() => (expanded = !expanded)}
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path
          d={expanded
            ? 'M6.5 2v4.5H2M9.5 14V9.5H14M6.5 6.5L2 2M9.5 9.5L14 14'
            : 'M10 2h4v4M6 14H2v-4M14 2L9 7M2 14l5-5'}
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>
    <button class="icon-button" aria-label="Close the drone camera" onclick={onClose}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path
          d="M3.5 3.5l9 9M12.5 3.5l-9 9"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
        />
      </svg>
    </button>
  </header>
  <div class="frame" style={`aspect-ratio: ${plan.camera.aspect}`}>
    <div
      class="view"
      bind:this={element}
      role="img"
      aria-label="Simulated view from the drone camera"
    ></div>
    {#if capturing}<div class="flash" aria-hidden="true"></div>{/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if pose}
      <div class="hud numeric">
        <span>{Math.round((90 - pose.heading + 360) % 360)}°</span>
        <span>Gimbal {Math.round(pose.pitch)}°</span>
        <span>{pose.position[2].toFixed(1)} m</span>
      </div>
    {/if}
  </div>
  <p class="caption">{caption}</p>
</section>

<style>
  .camera {
    position: absolute;
    top: 76px;
    left: 16px;
    z-index: 15;
    width: 320px;
    padding: 6px;
    border-radius: var(--radius-l);
    transition: width 0.35s var(--ease);
  }
  .camera.expanded {
    width: min(620px, calc(100vw - 32px));
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 4px 8px 10px;
  }
  h2 {
    flex: 1;
    font-size: 14px;
    font-weight: 600;
  }
  header .icon-button {
    width: 30px;
    height: 30px;
  }
  .live {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #30d158;
  }
  .live.on {
    background: #ff9f0a;
  }
  .frame {
    position: relative;
    overflow: hidden;
    border-radius: 12px;
    background: #0b1220;
  }
  .view {
    position: absolute;
    inset: 0;
  }
  .view :global(.cesium-viewer-bottom) {
    left: 6px !important;
    bottom: 4px !important;
    max-width: 120% !important;
    transform: scale(0.8);
    transform-origin: bottom left;
  }
  .flash {
    position: absolute;
    inset: 0;
    border: 3px solid #ff9f0a;
    border-radius: 12px;
    pointer-events: none;
  }
  .hud {
    position: absolute;
    top: 8px;
    left: 8px;
    right: 8px;
    display: flex;
    justify-content: space-between;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #fff;
    text-shadow: 0 1px 3px rgb(0 0 0 / 0.6);
  }
  .error {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    padding: 16px;
    color: #fff;
    font-size: 13px;
    text-align: center;
  }
  .caption {
    padding: 8px 10px 4px;
    font-size: 13px;
    color: var(--text-secondary);
  }
  @media (max-width: 640px) {
    .camera {
      top: 60px;
      left: 8px;
      width: 200px;
    }
  }
</style>
