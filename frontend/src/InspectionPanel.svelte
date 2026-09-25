<script lang="ts">
  import { canPlan, faces, LIMITS } from './inspection';
  import type { InspectionSettings, InspectionState, Pick, TargetBox } from './inspection';
  import { clock } from './playback';

  export let state: InspectionState;
  export let mapReady: boolean;
  export let startOver: () => void;
  export let editPick: (pick: Pick) => void;
  export let onTarget: (patch: Partial<Omit<TargetBox, 'center'>>) => void;
  export let onSettings: (patch: Partial<InspectionSettings>) => void;
  export let planInspection: () => void;
  $: busy = state.stage === 'planning';
  $: marked = !!state.target;
  $: located = !!state.takeoff && !!state.landing;
  $: step = !marked ? 1 : !located ? 3 : 4;
  const lenses = [
    { label: 'Wide (84°)', value: 84 },
    { label: 'Standard (65°)', value: 65 },
    { label: 'Narrow (40°)', value: 40 },
  ];
  const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
  const number = (event: Event) => Number((event.currentTarget as HTMLInputElement).value);
  const faceNames: Record<string, string> = {
    front: 'Front',
    right: 'Right',
    back: 'Back',
    left: 'Left',
    roof: 'Roof',
  };
</script>

<aside class="mission-panel" aria-label="Plan an inspection">
  <div class="panel-heading">
    <h1>Plan an inspection</h1>
    <button class="text-button" disabled={!state.base && !busy} onclick={startOver}>
      Start over
    </button>
  </div>

  <section class="step" class:active={step === 1} aria-labelledby="structure-heading">
    <div class="step-heading">
      <span class="step-number" class:done={marked}>{marked ? '✓' : '1'}</span>
      <h2 id="structure-heading">Mark the structure</h2>
    </div>
    <p class="step-help">Click the ground beside it, then its top. Then match the box to it.</p>
    {#each [['base', 'Ground', state.base], ['roof', 'Top', state.target]] as [pick, label, value] (pick)}
      <div class="location" class:selecting={state.selecting === pick}>
        <span class="location-dot" class:base-dot={pick === 'base'} class:roof-dot={pick === 'roof'}
        ></span>
        <div>
          <strong>{label}</strong><span>{value ? 'Selected' : 'Click on the map'}</span>
        </div>
        {#if value}<button
            class="text-button"
            aria-label={`Change ${String(label).toLowerCase()} point`}
            disabled={busy}
            onclick={() => editPick(pick as Pick)}
          >
            Change
          </button>{/if}
      </div>
    {/each}
    {#if state.target}
      <div class="fields">
        <label>
          Width (m)
          <input
            type="number"
            min={LIMITS.size.min}
            max={LIMITS.size.max}
            step="0.5"
            value={state.target.width}
            disabled={busy}
            onchange={(event) => onTarget({ width: number(event) })}
          />
        </label>
        <label>
          Depth (m)
          <input
            type="number"
            min={LIMITS.size.min}
            max={LIMITS.size.max}
            step="0.5"
            value={state.target.depth}
            disabled={busy}
            onchange={(event) => onTarget({ depth: number(event) })}
          />
        </label>
        <label>
          Height (m)
          <input
            type="number"
            min={LIMITS.height.min}
            max={LIMITS.height.max}
            step="0.5"
            value={Math.round(state.target.height * 10) / 10}
            disabled={busy}
            onchange={(event) => onTarget({ height: number(event) })}
          />
        </label>
      </div>
      <label class="slider">
        <span>Rotation <output>{Math.round(state.target.rotation)}°</output></span>
        <input
          type="range"
          min={LIMITS.rotation.min}
          max={LIMITS.rotation.max}
          step="1"
          value={state.target.rotation}
          disabled={busy}
          oninput={(event) => onTarget({ rotation: number(event) })}
        />
      </label>
    {/if}
  </section>

  <section class="step" class:active={step === 1 && marked} aria-labelledby="inspect-heading">
    <div class="step-heading">
      <span class="step-number" class:done={marked && faces(state.settings).length > 0}>2</span>
      <h2 id="inspect-heading">Choose the inspection</h2>
    </div>
    <div class="checks">
      <label>
        <input
          type="checkbox"
          checked={state.settings.sides}
          disabled={busy}
          onchange={(event) => onSettings({ sides: event.currentTarget.checked })}
        /> Sides
      </label>
      <label>
        <input
          type="checkbox"
          checked={state.settings.roof}
          disabled={busy}
          onchange={(event) => onSettings({ roof: event.currentTarget.checked })}
        /> Roof
      </label>
    </div>
    <label class="slider">
      <span>Stand-off <output>{state.settings.standoff} m</output></span>
      <input
        type="range"
        min={LIMITS.standoff.min}
        max={LIMITS.standoff.max}
        step="1"
        value={state.settings.standoff}
        disabled={busy}
        onchange={(event) => onSettings({ standoff: number(event) })}
      />
    </label>
    <label class="slider">
      <span>Image overlap <output>{percent(state.settings.overlap)}</output></span>
      <input
        type="range"
        min={LIMITS.overlap.min}
        max={LIMITS.overlap.max}
        step="0.05"
        value={state.settings.overlap}
        disabled={busy}
        onchange={(event) => onSettings({ overlap: number(event) })}
      />
    </label>
    <label class="select">
      Camera lens
      <select
        value={state.settings.horizontal_fov}
        disabled={busy}
        onchange={(event) => onSettings({ horizontal_fov: number(event) })}
      >
        {#each lenses as lens (lens.value)}<option value={lens.value}>{lens.label}</option>{/each}
      </select>
    </label>
  </section>

  <section class="step" class:active={step === 3} aria-labelledby="locations-heading">
    <div class="step-heading">
      <span class="step-number" class:done={located}>{located ? '✓' : '3'}</span>
      <h2 id="locations-heading">Takeoff and landing</h2>
    </div>
    {#each [['takeoff', 'Takeoff', state.takeoff], ['landing', 'Landing', state.landing]] as [pick, label, value] (pick)}
      <div class="location" class:selecting={state.selecting === pick}>
        <span
          class="location-dot"
          class:takeoff-dot={pick === 'takeoff'}
          class:landing-dot={pick === 'landing'}
        ></span>
        <div>
          <strong>{label}</strong><span>
            {value ? 'Selected' : state.selecting === pick ? 'Click on the map' : 'Waiting'}
          </span>
        </div>
        {#if value}<button
            class="text-button"
            aria-label={`Change ${String(label).toLowerCase()} point`}
            disabled={busy}
            onclick={() => editPick(pick as Pick)}
          >
            Change
          </button>{/if}
      </div>
    {/each}
  </section>

  <section class="step" class:active={step === 4} aria-labelledby="plan-heading">
    <div class="step-heading">
      <span class="step-number" class:done={!!state.plan}>{state.plan ? '✓' : '4'}</span>
      <h2 id="plan-heading">Plan and fly</h2>
    </div>
    {#if state.plan}
      <dl class="summary">
        <div>
          <dt>Viewpoints</dt>
          <dd>{state.plan.viewpoints.length}</dd>
        </div>
        <div>
          <dt>Flight</dt>
          <dd>{clock(state.plan.duration)}</dd>
        </div>
        <div>
          <dt>Distance</dt>
          <dd>{Math.round(state.plan.distance)} m</dd>
        </div>
        <div>
          <dt>Coverage</dt>
          <dd>{percent(state.plan.coverage.fraction)}</dd>
        </div>
      </dl>
      <ul class="face-coverage">
        {#each state.plan.coverage.faces as face (face.face)}
          <li>
            <span>{faceNames[face.face]}</span>
            <span class="bar"><span style={`width: ${percent(face.fraction)}`}></span></span>
            <span>{percent(face.fraction)}</span>
          </li>
        {/each}
      </ul>
      {#if state.plan.skipped_viewpoints > 0}<p class="step-help">
          {state.plan.skipped_viewpoints} viewpoints were blocked or unreachable and were skipped.
        </p>{/if}
    {:else}<p class="step-help">
        The planner places viewpoints around the structure and times a safe flight between them.
      </p>{/if}
    <button
      class="primary-button"
      disabled={!mapReady || !canPlan(state) || busy}
      onclick={planInspection}
    >
      {busy ? 'Planning inspection…' : 'Plan inspection'}
    </button>
  </section>
  {#if state.error}<div class="mission-error" role="alert">{state.error}</div>{/if}
  {#if state.plan}<p class="coverage-note">
      {state.plan.geometry === 'free_space'
        ? 'Free-space demonstration: only the marked structure is checked for collisions.'
        : `Planning map: ${state.plan.site_label}.`}
    </p>{/if}
</aside>
