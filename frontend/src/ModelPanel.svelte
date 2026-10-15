<script lang="ts" module>
  import type { PartPatch } from './building';
  import type { ModelDisplay } from './inspection';

  export interface ModelActions {
    select: (part: string | null, surface?: string | null) => void;
    part: (id: string, patch: PartPatch) => void;
    ground: (offset: number) => void;
    display: (patch: Partial<ModelDisplay>) => void;
    rebuild: () => void;
    download: (format: 'glb' | 'json') => void;
    /** Looks the drawn area up again in another source. */
    source: (source: string) => void;
  }
</script>

<script lang="ts">
  import { ROOF_SHAPES, levels, modelSurfaces } from './building';
  import type { Part, RoofShape, Source } from './building';
  import NumberField from './controls/NumberField.svelte';
  import Segmented from './controls/Segmented.svelte';
  import Toggle from './controls/Toggle.svelte';
  import type { InspectionState } from './inspection';

  /**
   * The reconstructed building, for checking and correcting it: every part with
   * its OSM id, footprint, heights and roof, editable offsets, the surface last
   * clicked on the map, and exports.
   */
  let {
    mission,
    busy,
    sources = [],
    actions,
  }: {
    mission: InspectionState;
    busy: boolean;
    sources?: string[];
    actions: ModelActions;
  } = $props();
  const SOURCE_LABELS: Record<string, string> = {
    lod2: 'Bavarian LoD2',
    osm: 'OpenStreetMap',
    microsoft: 'Microsoft',
  };

  const model = $derived(mission.model);
  const surfaces = $derived(model ? modelSurfaces(model) : []);
  const part = $derived(model?.parts.find((p) => p.id === mission.modelPart) ?? null);
  const surface = $derived(surfaces.find((s) => s.id === mission.modelSurface) ?? null);
  const drawn = $derived(model?.parts.filter((p) => !p.hidden).length ?? 0);
  const metres = (value: number) => `${Number(value.toFixed(1))}`;
  const vector = (v: number[], digits = 1) => v.map((x) => x.toFixed(digits)).join(', ');
  const SOURCES: Record<Source, string> = {
    osm: 'OSM',
    levels: 'levels',
    estimate: 'estimated',
    default: 'default',
    edited: 'edited',
    map: '3D map',
  };
  const ROOF_LABELS: Record<RoofShape, string> = {
    flat: 'Flat',
    gabled: 'Gabled',
    hipped: 'Hipped',
    skillion: 'Skillion',
    pyramidal: 'Pyramidal',
    dome: 'Dome',
  };
  const osmUrl = (id: string) => `https://www.openstreetmap.org/${id.split('#')[0]}`;
  const label = (p: Part) => p.name ?? (p.kind === 'yes' || p.kind === 'outline' ? 'Part' : p.kind);
  const sloped = (p: Part) => p.roof !== 'flat';
  const directed = (p: Part) => p.roof === 'skillion' || p.roof === 'gabled' || p.roof === 'hipped';

  // A part chosen on the map scrolls into view in the list.
  let list: HTMLUListElement | undefined = $state();
  $effect(() => {
    const chosen = mission.modelPart;
    if (!chosen || !list) return;
    const row = [...list.querySelectorAll<HTMLElement>('[data-part]')].find(
      (element) => element.dataset.part === chosen,
    );
    row?.scrollIntoView?.({ block: 'nearest' });
  });
</script>

{#if model}
  <section class="model" aria-label="Building model">
    <div class="header">
      <h3>Building model</h3>
      <a class="osm numeric" href={osmUrl(model.id)} target="_blank" rel="noreferrer">
        {model.id}
      </a>
    </div>
    <p class="summary">
      {model.name ?? 'Unnamed building'} ·
      {#if model.fromOutline}
        outline only
      {:else}
        {drawn} of {model.parts.length} parts drawn
      {/if}
      · {surfaces.length} surfaces
    </p>
    {#if model.area && sources.length > 1}
      <Segmented
        label="Building data"
        options={sources.map((value) => ({ value, label: SOURCE_LABELS[value] ?? value }))}
        value={model.sourceKey ?? null}
        disabled={busy}
        onChange={(source) => source !== model.sourceKey && actions.source(source)}
      />
    {/if}
    {#if model.source}
      <p class="summary">Source: {model.source}</p>
    {/if}
    {#if !model.partsComplete}
      <p class="warning">
        The building's parts could not be loaded, so its heights were measured on the 3D map
        instead. Tap the building again with the Building tool to retry.
      </p>
    {/if}
    {#if mission.modelChanged}
      <div class="changed">
        <span>The model changed since its blocks were made.</span>
        <button class="button primary" disabled={busy} onclick={actions.rebuild}>
          Update blocks
        </button>
      </div>
    {/if}

    <div class="toggles">
      <Toggle
        label="Show the model"
        checked={mission.modelDisplay.show}
        onChange={(show) => actions.display({ show })}
      />
      <Toggle
        label="Show the blocks"
        detail="The boxes the planner flies around for now"
        checked={mission.modelDisplay.blocks}
        onChange={(blocks) => actions.display({ blocks })}
      />
      <Toggle
        label="See through the 3D map"
        detail="Off: only the parts of the model outside the real building show"
        checked={mission.modelDisplay.xray}
        disabled={!mission.modelDisplay.show}
        onChange={(xray) => actions.display({ xray })}
      />
    </div>

    <NumberField
      label="Ground level correction"
      unit="m"
      value={model.groundOffset}
      step={0.5}
      decimals={1}
      min={-20}
      max={20}
      disabled={busy}
      onChange={(offset) => actions.ground(offset)}
    />

    <ul class="parts" aria-label="Parts" bind:this={list}>
      {#each model.parts as p (p.id)}
        {@const l = levels(p)}
        <li>
          <button
            class="part"
            data-part={p.id}
            class:on={p.id === mission.modelPart}
            class:hidden={!!p.hidden}
            aria-pressed={p.id === mission.modelPart}
            onclick={() => actions.select(p.id === mission.modelPart ? null : p.id)}
          >
            <span class="name">{label(p)}</span>
            <span class="id numeric">{p.id}</span>
            <span class="heights numeric">
              {l.base > 0 ? `${metres(l.base)}–` : ''}{metres(l.top)} m · {p.roof}
            </span>
          </button>
        </li>
      {/each}
    </ul>

    {#if part}
      {@const l = levels(part)}
      <div class="editor" aria-label={`Part ${part.id}`}>
        <dl class="facts numeric">
          <dt>Footprint</dt>
          <dd>
            {part.footprint.length} corners{part.holes.length
              ? `, ${part.holes.length} courtyards`
              : ''}
          </dd>
          <dt>Underside</dt>
          <dd>{metres(l.base)} m <small>{SOURCES[part.sources.base]}</small></dd>
          <dt>Eaves</dt>
          <dd>{metres(l.eave)} m</dd>
          <dt>Top</dt>
          <dd>{metres(l.top)} m <small>{SOURCES[part.sources.height]}</small></dd>
          <dt>Roof</dt>
          <dd>
            {part.roof}, {metres(l.roof)} m <small>{SOURCES[part.sources.roof]}</small>
            {#if part.mapped && part.mapped !== part.roof}<small>(OSM: {part.mapped})</small>{/if}
          </dd>
        </dl>
        {#if part.hidden}<p class="note">Not drawn: {part.hidden}.</p>{/if}
        {#if part.note}<p class="note">{part.note}</p>{/if}
        <div class="grid">
          <NumberField
            label="Raise the part"
            unit="m"
            value={part.offsets.base}
            step={0.5}
            decimals={1}
            min={-50}
            max={50}
            disabled={busy}
            onChange={(offsetBase) => actions.part(part.id, { offsetBase })}
          />
          <NumberField
            label="Taller by"
            unit="m"
            value={part.offsets.height}
            step={0.5}
            decimals={1}
            min={-100}
            max={100}
            disabled={busy}
            onChange={(offsetHeight) => actions.part(part.id, { offsetHeight })}
          />
        </div>
        {#if part.faces}
          <p class="note">
            Modelled in 3D by the source: {part.faces.length} faces. Its roof is kept as given.
          </p>
        {:else}
          <label class="roof">
            <span class="field-label">Roof shape</span>
            <select
              value={part.roof}
              disabled={busy}
              onchange={(event) =>
                actions.part(part.id, { roof: event.currentTarget.value as RoofShape })}
            >
              {#each ROOF_SHAPES as shape (shape)}
                <option value={shape}>{ROOF_LABELS[shape]}</option>
              {/each}
            </select>
          </label>
          {#if sloped(part)}
            <div class="grid">
              <NumberField
                label="Roof height"
                unit="m"
                value={part.roofHeight}
                step={0.5}
                decimals={1}
                min={0}
                max={100}
                disabled={busy}
                onChange={(roofHeight) => actions.part(part.id, { roofHeight })}
              />
              {#if directed(part)}
                <NumberField
                  label={part.direction === null ? 'Slope faces (auto)' : 'Slope faces'}
                  unit="°"
                  value={part.direction ?? 0}
                  step={15}
                  decimals={0}
                  min={0}
                  max={345}
                  disabled={busy}
                  onChange={(direction) => actions.part(part.id, { direction })}
                />
              {/if}
            </div>
          {/if}
        {/if}
      </div>
    {:else}
      <p class="tip">
        Choose a part above, or click the model on the map, to check and correct it.
      </p>
    {/if}

    {#if surface}
      <dl class="surface facts numeric" aria-label="Selected surface">
        <dt>Surface</dt>
        <dd>{surface.kind}</dd>
        <dt>Parts</dt>
        <dd class="wrap">{surface.parts.join(', ')}</dd>
        <dt>Id</dt>
        <dd class="wrap">{surface.id}</dd>
        <dt>Area</dt>
        <dd>{metres(surface.area)} m²</dd>
        <dt>Normal</dt>
        <dd>{vector(surface.normal, 2)} <small>E, N, up</small></dd>
        <dt>Centre</dt>
        <dd>{vector(surface.center)} m</dd>
      </dl>
    {/if}

    <div class="exports">
      <button class="button secondary" onclick={() => actions.download('glb')}>
        Download GLB
      </button>
      <button class="button secondary" onclick={() => actions.download('json')}>
        Download surfaces JSON
      </button>
    </div>
    <p class="credit">
      Local east-north-up metres from the marked ground point. {model.attribution}
    </p>
  </section>
{/if}

<style>
  .model {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px;
    border: 1px solid var(--separator);
    border-radius: var(--radius-m);
    background: var(--surface);
  }
  .header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  h3 {
    font-size: 15px;
    font-weight: 700;
  }
  .osm {
    font-size: 12px;
    color: var(--accent);
  }
  .summary,
  .tip,
  .credit,
  .note {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .warning {
    font-size: 13px;
    color: var(--warning);
  }
  .changed {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-s);
    background: var(--accent-soft);
    font-size: 13px;
  }
  .changed .button {
    flex: none;
    min-height: 34px;
    font-size: 13px;
  }
  .toggles {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .parts {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 196px;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }
  .part {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 0 8px;
    width: 100%;
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-s);
    background: var(--surface-sunken);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  .part.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .part.hidden {
    opacity: 0.55;
  }
  .name {
    font-weight: 600;
    text-transform: capitalize;
  }
  .id {
    grid-row: 2;
    font-size: 12px;
    color: var(--text-secondary);
  }
  .heights {
    grid-row: span 2;
    align-self: center;
    color: var(--text-secondary);
  }
  .editor {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .facts {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 3px 12px;
    margin: 0;
    font-size: 13px;
  }
  .facts dt {
    color: var(--text-secondary);
  }
  .facts dd {
    margin: 0;
  }
  .facts small {
    margin-left: 4px;
    color: var(--text-tertiary);
  }
  .wrap {
    overflow-wrap: anywhere;
  }
  .surface {
    padding: 10px 12px;
    border-radius: var(--radius-s);
    background: var(--surface-sunken);
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .roof {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .roof select {
    min-height: 36px;
    padding: 0 10px;
    border: 1px solid var(--separator);
    border-radius: var(--radius-s);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 14px;
  }
  .exports {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .exports .button {
    min-height: 38px;
    padding: 0 8px;
    font-size: 13px;
  }
</style>
