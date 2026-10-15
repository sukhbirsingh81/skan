<script lang="ts" module>
  import type { BlockPatch, Tool } from './inspection';
  import type { ModelActions } from './ModelPanel.svelte';

  export interface ShapeActions {
    tool: (tool: Tool) => void;
    cancelPick: () => void;
    finishOutline: () => void;
    select: (id: string) => void;
    block: (id: string, patch: BlockPatch) => void;
    nudge: (id: string, east: number, north: number) => void;
    stack: (id: string) => void;
    duplicate: (id: string) => void;
    remove: (id: string) => void;
    rotate: (rotation: number) => void;
    clear: () => void;
    model: ModelActions;
  }
</script>

<script lang="ts">
  import ModelPanel from './ModelPanel.svelte';
  import NumberField from './controls/NumberField.svelte';
  import { LIMITS } from './inspection';
  import type { InspectionState } from './inspection';

  /**
   * The Shape module: simple solid-modelling tools for the structure. A shape is
   * made of blocks; a building can be looked up, boxes traced, outlines drawn
   * and parts cut away, then each block is sized, raised, stacked or moved.
   */
  let {
    mission,
    mapReady,
    lookup,
    sources = [],
    actions,
  }: {
    mission: InspectionState;
    mapReady: boolean;
    lookup: boolean;
    sources?: string[];
    actions: ShapeActions;
  } = $props();

  const busy = $derived(mission.stage === 'planning' || mission.lookingUp);
  // With a building model, the blocks are only the planner's working copy of it.
  const blocksHidden = $derived(!!mission.model && !mission.modelDisplay.blocks);
  const blocks = $derived(mission.structure?.blocks ?? []);
  const selected = $derived(blocks.find((block) => block.id === mission.selected) ?? null);
  const selectedIndex = $derived(blocks.findIndex((block) => block.id === mission.selected));
  const active = $derived(
    mission.selecting === 'building' ||
      mission.selecting === 'box' ||
      mission.selecting === 'outline' ||
      mission.selecting === 'cut'
      ? mission.selecting
      : null,
  );
  const metres = (value: number) => `${Number(value.toFixed(1))}`;

  const TOOLS: { id: Tool; label: string; hint: string; icon: string }[] = [
    {
      id: 'building',
      label: 'Building',
      hint: 'Seen from above, tap the corners of an area around the buildings to inspect, then the first corner again. Their 3D models come from the Bavarian LoD2 data where it exists, otherwise from OpenStreetMap or Microsoft.',
      icon: 'M4 21V7l8-4 8 4v14M9 21v-5h6v5M8 10h2M14 10h2M8 13h2M14 13h2',
    },
    {
      id: 'box',
      label: 'Box',
      hint: 'Tap two corners at the ends of one wall, then a point on the opposite wall. Tap them on the roof edge to take its height.',
      icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zM12 12l8-4.5M12 12L4 7.5M12 12v9',
    },
    {
      id: 'outline',
      label: 'Outline',
      hint: 'Tap the corners of the roof edge in order. Tap the first corner again to finish.',
      icon: 'M5 18l2-12 7 3 5-4 1 9-9 6z',
    },
    {
      id: 'cut',
      label: 'Cut',
      hint: 'Trace a rectangle like a box. That part is removed from every block, top to bottom.',
      icon: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.1 7.9L20 18M8.1 16.1L20 6',
    },
  ];
  const tools = $derived(
    TOOLS.filter(
      (tool) => (tool.id !== 'building' || lookup) && (tool.id !== 'cut' || blocks.length),
    ),
  );
  const activeTool = $derived(TOOLS.find((tool) => tool.id === active) ?? null);
</script>

<div class="tools" role="toolbar" aria-label="Shape tools">
  {#each tools as tool (tool.id)}
    <button
      class="tool"
      class:on={active === tool.id}
      aria-pressed={active === tool.id}
      disabled={!mapReady || busy}
      onclick={() => (active === tool.id ? actions.cancelPick() : actions.tool(tool.id))}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
          d={tool.icon}
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      <span>{tool.label}</span>
    </button>
  {/each}
</div>

{#if activeTool || mission.lookingUp}
  <div class="hint" aria-live="polite">
    {#if mission.lookingUp}
      <span class="spinner" aria-hidden="true"></span>
      <p>
        Finding the buildings in the area… The first time in a new place, the official 3D data is
        downloaded, which can take a minute.
      </p>
    {:else if activeTool}
      <p>{activeTool.hint}</p>
      <div class="hint-actions">
        {#if (active === 'outline' || active === 'building') && mission.corners.length >= 3}
          <button class="button primary" onclick={actions.finishOutline}>
            {active === 'building' ? 'Finish area' : 'Finish outline'}
          </button>
        {/if}
        <button class="button secondary" onclick={actions.cancelPick}>Cancel</button>
      </div>
    {/if}
  </div>
{:else if !blocks.length}
  <p class="lead">
    Choose a tool to build the structure. Start with <strong>{lookup ? 'Building' : 'Box'}</strong>,
    then add, cut or adjust blocks until the shape covers it.
  </p>
{/if}

<ModelPanel {mission} {busy} {sources} actions={actions.model} />

{#if blocksHidden && blocks.length}
  <p class="planner-note">
    For now the planner flies around {blocks.length} blocks made from this model. Turn on
    <strong>Show the blocks</strong> to see or edit them.
  </p>
  <button class="button plain clear" disabled={busy} onclick={actions.clear}>
    Remove the building
  </button>
{:else if blocks.length}
  <div class="list-header">
    <h3>Blocks <span class="count numeric">{blocks.length}</span></h3>
    <button class="button plain" disabled={busy} onclick={actions.clear}>Clear all</button>
  </div>
  <ul class="blocks" aria-label="Blocks">
    {#each blocks as block, index (block.id)}
      <li>
        <button
          class="block"
          class:on={block.id === mission.selected}
          aria-pressed={block.id === mission.selected}
          onclick={() => actions.select(block.id)}
        >
          <span class="badge numeric">{index + 1}</span>
          <span class="dims numeric">
            {metres(block.width)} × {metres(block.depth)} × {metres(block.height)} m
          </span>
          {#if block.base > 0}<span class="raised numeric">+{metres(block.base)} m</span>{/if}
        </button>
      </li>
    {/each}
  </ul>
{/if}

{#if selected && !blocksHidden}
  <section class="editor" aria-label={`Block ${selectedIndex + 1}`}>
    <div class="grid">
      <NumberField
        label="Width"
        unit="m"
        value={selected.width}
        step={0.5}
        decimals={1}
        min={LIMITS.size.min}
        max={LIMITS.size.max}
        disabled={busy}
        onChange={(width) => actions.block(selected.id, { width })}
      />
      <NumberField
        label="Depth"
        unit="m"
        value={selected.depth}
        step={0.5}
        decimals={1}
        min={LIMITS.size.min}
        max={LIMITS.size.max}
        disabled={busy}
        onChange={(depth) => actions.block(selected.id, { depth })}
      />
      <NumberField
        label="Height"
        unit="m"
        value={selected.height}
        step={0.5}
        decimals={1}
        min={LIMITS.height.min}
        max={LIMITS.height.max - selected.base}
        disabled={busy}
        onChange={(height) => actions.block(selected.id, { height })}
      />
      <NumberField
        label="Raised by"
        unit="m"
        value={selected.base}
        step={0.5}
        decimals={1}
        min={LIMITS.base.min}
        max={LIMITS.base.max}
        disabled={busy}
        onChange={(base) => actions.block(selected.id, { base })}
      />
    </div>
    <div class="move">
      <div class="pad" role="group" aria-label="Move the block by 1 metre">
        <button
          class="icon-button"
          aria-label="North"
          onclick={() => actions.nudge(selected.id, 0, 1)}
        >
          ↑
        </button>
        <button
          class="icon-button"
          aria-label="West"
          onclick={() => actions.nudge(selected.id, -1, 0)}
        >
          ←
        </button>
        <button
          class="icon-button"
          aria-label="South"
          onclick={() => actions.nudge(selected.id, 0, -1)}
        >
          ↓
        </button>
        <button
          class="icon-button"
          aria-label="East"
          onclick={() => actions.nudge(selected.id, 1, 0)}
        >
          →
        </button>
      </div>
      <span class="tip">1 m per tap, or drag the block on the map</span>
    </div>
    <div class="block-actions">
      <button class="button secondary" disabled={busy} onclick={() => actions.stack(selected.id)}>
        Stack on top
      </button>
      <button
        class="button secondary"
        disabled={busy}
        onclick={() => actions.duplicate(selected.id)}
      >
        Duplicate
      </button>
      <button
        class="button secondary danger"
        disabled={busy}
        onclick={() => actions.remove(selected.id)}
      >
        Delete
      </button>
    </div>
  </section>
{/if}

{#if mission.structure && !blocksHidden}
  <NumberField
    label="Turn the whole structure"
    unit="°"
    value={mission.structure.rotation}
    step={1}
    decimals={1}
    disabled={busy}
    onChange={(rotation) => actions.rotate(rotation)}
  />
{/if}

{#if mission.credit}
  <p class="credit">Outline: {mission.credit}</p>
{/if}

<style>
  .tools {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(70px, 1fr));
    gap: 8px;
  }
  .tool {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    min-height: 64px;
    padding: 10px 4px 8px;
    border: 1px solid var(--separator);
    border-radius: var(--radius-m);
    background: var(--surface);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition:
      background-color 0.15s,
      border-color 0.15s;
  }
  .tool svg {
    color: var(--accent);
  }
  .tool:hover:not(:disabled) {
    border-color: rgb(10 108 255 / 0.4);
  }
  .tool.on {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--text-on-accent);
  }
  .tool.on svg {
    color: var(--text-on-accent);
  }
  .tool:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .hint {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
    border-radius: var(--radius-m);
    background: var(--accent-soft);
    font-size: 14px;
  }
  .hint:has(.spinner) {
    flex-direction: row;
    align-items: center;
    color: var(--accent);
  }
  .hint-actions {
    display: flex;
    gap: 8px;
  }
  .hint-actions .button {
    min-height: 36px;
    font-size: 14px;
  }
  .lead {
    font-size: 15px;
  }
  .list-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: -8px;
  }
  .list-header h3 {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .list-header .button {
    min-height: 32px;
    font-size: 14px;
  }
  .count {
    margin-left: 4px;
    color: var(--text-tertiary);
  }
  .blocks {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 168px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .block {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 40px;
    padding: 0 12px 0 6px;
    border: 1px solid transparent;
    border-radius: var(--radius-s);
    background: var(--surface);
    font-size: 14px;
    text-align: left;
    cursor: pointer;
  }
  .block.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .badge {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--surface-sunken);
    font-size: 13px;
    font-weight: 700;
  }
  .block.on .badge {
    background: var(--accent);
    color: var(--text-on-accent);
  }
  .dims {
    flex: 1;
  }
  .raised {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .editor {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 14px;
    border: 1px solid var(--separator);
    border-radius: var(--radius-m);
    background: var(--surface);
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px 12px;
  }
  .move {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .pad {
    display: flex;
    gap: 6px;
  }
  .pad .icon-button {
    font-size: 16px;
    color: var(--accent);
  }
  .tip {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .block-actions {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 8px;
  }
  .block-actions .button {
    min-height: 38px;
    padding: 0 8px;
    font-size: 14px;
  }
  .danger {
    color: var(--danger);
  }
  .planner-note {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .clear {
    align-self: flex-start;
    min-height: 32px;
    margin-top: -8px;
    font-size: 14px;
  }
  .credit {
    font-size: 12px;
    color: var(--text-secondary);
  }
</style>
