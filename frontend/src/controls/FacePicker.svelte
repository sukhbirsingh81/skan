<script lang="ts">
  import type { Face } from '../inspection';

  /** The structure unfolded flat: the roof in the middle, each wall beside its edge. */
  let {
    selected,
    inside = [],
    disabled = false,
    onToggle,
  }: {
    selected: Face[];
    /** Faces entirely inside the structure, which cannot be photographed. */
    inside?: Face[];
    disabled?: boolean;
    onToggle: (face: Face) => void;
  } = $props();

  const tiles: { face: Face; label: string; area: string }[] = [
    { face: 'back', label: 'Back', area: 'back' },
    { face: 'left', label: 'Left', area: 'left' },
    { face: 'roof', label: 'Roof', area: 'roof' },
    { face: 'right', label: 'Right', area: 'right' },
    { face: 'front', label: 'Front', area: 'front' },
  ];
</script>

<div class="net" role="group" aria-label="Surfaces to inspect">
  {#each tiles as tile (tile.face)}
    {@const hidden = inside.includes(tile.face)}
    {@const on = selected.includes(tile.face) && !hidden}
    <button
      type="button"
      class="tile"
      class:on
      style={`grid-area: ${tile.area}`}
      class:hidden
      aria-pressed={on}
      title={hidden ? 'Inside the structure' : undefined}
      disabled={disabled || hidden}
      onclick={() => onToggle(tile.face)}
    >
      <span class="check" aria-hidden="true">
        {#if on}<svg viewBox="0 0 16 16" width="12" height="12">
            <path
              d="M3.5 8.5l3 3 6-7"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>{/if}
      </span>
      {hidden ? 'Inside' : tile.label}
    </button>
  {/each}
</div>

<style>
  .net {
    display: grid;
    grid-template-areas:
      '. back .'
      'left roof right'
      '. front .';
    grid-template-columns: 1fr 1.25fr 1fr;
    grid-template-rows: 48px 76px 48px;
    gap: 6px;
  }
  .tile {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    border: 1.5px dashed rgb(60 60 67 / 0.3);
    border-radius: var(--radius-s);
    background: var(--surface-muted);
    color: var(--text-secondary);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition:
      background-color 0.15s,
      border-color 0.15s,
      color 0.15s;
  }
  .tile:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }
  .tile.on {
    border: 1.5px solid var(--accent);
    background: var(--accent);
    color: #fff;
  }
  .check {
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border: 1.5px solid currentColor;
    border-radius: 50%;
  }
  .on .check {
    background: #fff;
    color: var(--accent);
    border-color: #fff;
  }
  .tile.hidden {
    border-style: solid;
    border-color: transparent;
    background: var(--surface-sunken);
  }
  .tile:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
