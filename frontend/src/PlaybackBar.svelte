<script lang="ts">
  import { clock } from './playback';

  let {
    time,
    duration,
    playing,
    speed,
    capture,
    captures,
    onToggle,
    onSeek,
    onSpeed,
  }: {
    time: number;
    duration: number;
    playing: boolean;
    speed: number;
    capture: number;
    captures: number;
    onToggle: () => void;
    onSeek: (time: number) => void;
    onSpeed: (speed: number) => void;
  } = $props();
  const SPEEDS = [1, 2, 5, 10];
  const next = $derived(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]);
  const progress = $derived(duration > 0 ? (time / duration) * 100 : 0);
</script>

<div class="playback glass" role="group" aria-label="Flight playback">
  <button class="play" onclick={onToggle} aria-label={playing ? 'Pause' : 'Play'}>
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      {#if playing}
        <rect x="5" y="4" width="3.5" height="12" rx="1" fill="currentColor" />
        <rect x="11.5" y="4" width="3.5" height="12" rx="1" fill="currentColor" />
      {:else}
        <path
          d="M6.5 4.2v11.6a.8.8 0 0 0 1.2.7l9-5.8a.8.8 0 0 0 0-1.4l-9-5.8a.8.8 0 0 0-1.2.7z"
          fill="currentColor"
        />
      {/if}
    </svg>
  </button>
  <div class="track">
    <div class="times numeric">
      <span>{clock(time)}</span>
      <span class="photo">Photo {Math.max(0, capture + 1)} of {captures}</span>
      <span>{clock(duration)}</span>
    </div>
    <input
      type="range"
      min="0"
      max={duration}
      step="0.05"
      value={time}
      style={`--progress: ${progress}%`}
      aria-label="Flight time"
      oninput={(event) => onSeek(Number(event.currentTarget.value))}
    />
  </div>
  <button
    class="speed numeric"
    onclick={() => onSpeed(next)}
    aria-label={`Playback speed ${speed} times. Change to ${next} times.`}
  >
    {speed}×
  </button>
</div>

<style>
  .playback {
    position: absolute;
    left: 16px;
    bottom: 40px;
    z-index: 15;
    display: flex;
    align-items: center;
    gap: 14px;
    width: min(560px, calc(100% - 32px - var(--panel-space, 0px)));
    padding: 10px 14px 10px 10px;
    border-radius: 22px;
  }
  .play {
    display: grid;
    place-items: center;
    flex: none;
    width: 44px;
    height: 44px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--accent);
    color: #fff;
    cursor: pointer;
  }
  .play:hover {
    background: var(--accent-hover);
  }
  .track {
    flex: 1;
    min-width: 0;
  }
  .times {
    display: flex;
    justify-content: space-between;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .photo {
    color: var(--text);
    font-weight: 600;
  }
  input[type='range'] {
    width: 100%;
    height: 20px;
    margin: 2px 0 0;
    appearance: none;
    background: transparent;
    cursor: pointer;
  }
  input[type='range']::-webkit-slider-runnable-track {
    height: 5px;
    border-radius: 3px;
    background: linear-gradient(
      to right,
      var(--accent) var(--progress),
      var(--surface-sunken) var(--progress)
    );
  }
  input[type='range']::-moz-range-track {
    height: 5px;
    border-radius: 3px;
    background: var(--surface-sunken);
  }
  input[type='range']::-moz-range-progress {
    height: 5px;
    border-radius: 3px;
    background: var(--accent);
  }
  input[type='range']::-webkit-slider-thumb {
    appearance: none;
    width: 18px;
    height: 18px;
    margin-top: -6.5px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.3);
  }
  input[type='range']::-moz-range-thumb {
    width: 18px;
    height: 18px;
    border: 0;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 4px rgb(0 0 0 / 0.3);
  }
  .speed {
    flex: none;
    min-width: 48px;
    height: 36px;
    border: 0;
    border-radius: 18px;
    background: var(--surface-sunken);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  @media (max-width: 640px) {
    .playback {
      left: 8px;
      right: 8px;
      bottom: 72px;
      width: auto;
    }
  }
</style>
