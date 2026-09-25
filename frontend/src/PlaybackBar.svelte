<script lang="ts">
  import { clock } from './playback';

  export let time: number;
  export let duration: number;
  export let playing: boolean;
  export let speed: number;
  export let capture: number;
  export let captures: number;
  export let onToggle: () => void;
  export let onSeek: (time: number) => void;
  export let onSpeed: (speed: number) => void;
  const speeds = [1, 2, 5, 10];
</script>

<div class="playback" role="group" aria-label="Flight playback">
  <button class="play-button" onclick={onToggle} aria-label={playing ? 'Pause' : 'Play'}>
    {playing ? '❚❚' : '▶'}
  </button>
  <input
    class="scrubber"
    type="range"
    min="0"
    max={duration}
    step="0.05"
    value={time}
    aria-label="Flight time"
    oninput={(event) => onSeek(Number(event.currentTarget.value))}
  />
  <span class="playback-time">{clock(time)} / {clock(duration)}</span>
  <span class="playback-capture">Capture {Math.max(0, capture + 1)} of {captures}</span>
  <div class="speed" role="group" aria-label="Playback speed">
    {#each speeds as value (value)}
      <button class:selected={speed === value} onclick={() => onSpeed(value)}>{value}×</button>
    {/each}
  </div>
</div>
