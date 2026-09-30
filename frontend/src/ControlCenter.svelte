<script lang="ts" module>
  import type { Face, InspectionSettings, Pick, TargetBox } from './inspection';

  export interface Actions {
    pick: (pick: Pick) => void;
    cancelPick: () => void;
    target: (patch: Partial<Omit<TargetBox, 'center'>>) => void;
    nudge: (east: number, north: number) => void;
    settings: (patch: Partial<InspectionSettings>) => void;
    toggleFace: (face: Face) => void;
    landAtTakeoff: (enabled: boolean) => void;
    plan: () => void;
    startOver: () => void;
    search: (query: string) => Promise<string | null>;
  }
</script>

<script lang="ts">
  import FacePicker from './controls/FacePicker.svelte';
  import NumberField from './controls/NumberField.svelte';
  import PickRow from './controls/PickRow.svelte';
  import PlaceSearch from './controls/PlaceSearch.svelte';
  import Segmented from './controls/Segmented.svelte';
  import Toggle from './controls/Toggle.svelte';
  import { COVERAGE_COLORS } from './cesium';
  import {
    ALL_FACES,
    LIMITS,
    SIDES,
    STEPS,
    canOpenStep,
    canPlan,
    estimate,
    isStepDone,
  } from './inspection';
  import type { InspectionState, StepId } from './inspection';
  import { clock } from './playback';

  let {
    mission,
    step,
    mapReady,
    open,
    onStep,
    onOpen,
    actions,
  }: {
    mission: InspectionState;
    step: number;
    mapReady: boolean;
    open: boolean;
    onStep: (index: number) => void;
    onOpen: (open: boolean) => void;
    actions: Actions;
  } = $props();

  const current = $derived(STEPS[step]);
  const id: StepId = $derived(current.id);
  const busy = $derived(mission.stage === 'planning');
  const planned = $derived(mission.plan);
  const done = $derived(isStepDone(mission, id));
  const preview = $derived(estimate(mission.target, mission.settings));
  let shapeMode = $state<'trace' | 'adjust'>('trace');
  let more = $state(false);

  const LENSES = [
    { value: 84, label: 'Wide', detail: '84°' },
    { value: 65, label: 'Standard', detail: '65°' },
    { value: 40, label: 'Tele', detail: '40°' },
  ];
  const OVERLAPS = [
    { value: 0.5, label: 'Light', detail: '50%' },
    { value: 0.7, label: 'Standard', detail: '70%' },
    { value: 0.8, label: 'Dense', detail: '80%' },
  ];
  const ASPECTS = [
    { value: 4 / 3, label: '4:3' },
    { value: 3 / 2, label: '3:2' },
    { value: 16 / 9, label: '16:9' },
  ];
  const FACE_NAMES: Record<Face, string> = {
    front: 'Front',
    right: 'Right',
    back: 'Back',
    left: 'Left',
    roof: 'Roof',
  };
  const matching = <T extends number>(options: { value: T }[], value: number) =>
    options.find((option) => Math.abs(option.value - value) < 1e-6)?.value ?? null;
  const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
  const metres = (value: number) => `${Number(value.toFixed(1))} m`;
  const lensName = (fov: number) =>
    LENSES.find((lens) => lens.value === fov)?.label ?? `Custom ${Math.round(fov)}°`;

  function surfacesSummary(faces: Face[]): string {
    const walls = SIDES.filter((face) => faces.includes(face));
    const roof = faces.includes('roof');
    const wallText =
      walls.length === 4
        ? 'All walls'
        : walls.length
          ? walls.map((face) => FACE_NAMES[face]).join(', ')
          : '';
    return [wallText, roof ? 'roof' : ''].filter(Boolean).join(' and ') || 'None';
  }
  function setFaces(faces: Face[]) {
    actions.settings({ faces });
  }
  const goTo = (target: StepId) => onStep(STEPS.findIndex((s) => s.id === target));
</script>

{#if open}
  <section class="panel glass" aria-labelledby="panel-title">
    <header>
      <div class="titles">
        <p class="eyebrow numeric">
          {#if planned}Inspection ready{:else}Step {step + 1} of {STEPS.length}{/if}
        </p>
        <h2 id="panel-title">{planned ? 'Your flight' : current.heading}</h2>
      </div>
      <button class="icon-button" aria-label="Minimise" onclick={() => onOpen(false)}>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            d="M3.5 6l4.5 4.5L12.5 6"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </header>

    <nav class="progress" aria-label="Steps">
      {#each STEPS as item, index (item.id)}
        <button
          class="segment"
          class:complete={isStepDone(mission, item.id)}
          class:current={index === step}
          disabled={!canOpenStep(mission, index) || busy}
          aria-current={index === step ? 'step' : undefined}
          aria-label={`Step ${index + 1}: ${item.title}`}
          title={item.title}
          onclick={() => onStep(index)}
        ></button>
      {/each}
    </nav>

    <div class="body">
      {#if planned}
        <dl class="stats">
          <div>
            <dt>Photos</dt>
            <dd class="numeric">{planned.viewpoints.length}</dd>
          </div>
          <div>
            <dt>Flight time</dt>
            <dd class="numeric">{clock(planned.duration)}</dd>
          </div>
          <div>
            <dt>Distance</dt>
            <dd class="numeric">{Math.round(planned.distance)} m</dd>
          </div>
          <div>
            <dt>Coverage</dt>
            <dd class="numeric">{percent(planned.coverage.fraction)}</dd>
          </div>
        </dl>
        <h3 class="section">Coverage by surface</h3>
        <ul class="coverage">
          {#each planned.coverage.faces as face (face.face)}
            <li>
              <span>{FACE_NAMES[face.face]}</span>
              <span class="bar"><span style={`width: ${percent(face.fraction)}`}></span></span>
              <span class="numeric">{percent(face.fraction)}</span>
            </li>
          {/each}
        </ul>
        <div class="legend" aria-label="Map colours">
          <span><i style={`background: ${COVERAGE_COLORS.multiple}`}></i>Seen twice or more</span>
          <span><i style={`background: ${COVERAGE_COLORS.single}`}></i>Once</span>
          <span><i style={`background: ${COVERAGE_COLORS.missed}`}></i>Missed</span>
        </div>
        {#if planned.skipped_viewpoints > 0}
          <p class="callout">
            {planned.skipped_viewpoints} photo positions were blocked or out of reach and were left out.
          </p>
        {/if}
        <p class="fine">
          {planned.geometry === 'free_space'
            ? 'Free-space demonstration: only the marked structure is avoided.'
            : `Obstacles from ${planned.site_label}.`} Press play below to watch the flight.
        </p>
      {:else if id === 'ground'}
        <PlaceSearch disabled={!mapReady} onSearch={actions.search} />
        <p class="lead">
          Find the structure you want to inspect, then tap the ground right next to it.
        </p>
        <PickRow
          label="Ground"
          color="#8e8e93"
          done={!!mission.base}
          active={mission.selecting === 'base'}
          disabled={!mapReady || busy}
          onPick={() => actions.pick('base')}
        />
        <p class="tip">Drag to move · scroll to zoom · right-drag to tilt</p>
      {:else if id === 'top'}
        <p class="lead">Tap the highest point of the structure. This sets its height.</p>
        <PickRow
          label="Top of structure"
          color="#0a84ff"
          done={!!mission.target}
          active={mission.selecting === 'roof'}
          disabled={!mapReady || busy}
          onPick={() => actions.pick('roof')}
        />
        {#if mission.target}
          <p class="readout">
            Height <strong class="numeric">{metres(mission.target.height)}</strong> above the ground
          </p>
        {/if}
      {:else if id === 'shape' && mission.target}
        <Segmented
          label="How to fit the footprint"
          options={[
            { value: 'trace', label: 'Trace corners' },
            { value: 'adjust', label: 'Adjust' },
          ]}
          value={shapeMode}
          onChange={(mode) => {
            shapeMode = mode;
            if (mode === 'adjust') actions.cancelPick();
          }}
        />
        {#if shapeMode === 'trace'}
          <div class="trace">
            <svg viewBox="0 0 120 80" aria-hidden="true">
              <rect
                x="20"
                y="16"
                width="80"
                height="48"
                rx="3"
                fill="rgb(10 108 255 / .08)"
                stroke="#0a6cff"
                stroke-width="1.5"
                stroke-dasharray="4 3"
              />
              {#each [[20, 64, '1'], [100, 64, '2'], [60, 16, '3']] as [x, y, n] (n)}
                <circle
                  cx={x}
                  cy={y}
                  r="9"
                  fill={mission.corners.length >= Number(n) ? '#0a6cff' : '#fff'}
                  stroke="#0a6cff"
                  stroke-width="2"
                />
                <text
                  {x}
                  y={Number(y) + 4}
                  text-anchor="middle"
                  font-size="11"
                  font-weight="700"
                  fill={mission.corners.length >= Number(n) ? '#fff' : '#0a6cff'}
                >
                  {n}
                </text>
              {/each}
            </svg>
            <p>
              Tap two corners at the ends of one wall, then any point on the opposite wall. Tap them
              on the roof edge or at the base.
            </p>
          </div>
          {#if mission.selecting === 'corner'}
            <button class="button secondary wide" onclick={() => actions.cancelPick()}>
              Cancel tracing
            </button>
          {:else}
            <button
              class="button secondary wide"
              disabled={!mapReady || busy}
              onclick={() => actions.pick('corner')}
            >
              Start tracing
            </button>
          {/if}
        {:else}
          <div class="grid two">
            <NumberField
              label="Width"
              unit="m"
              value={mission.target.width}
              step={0.5}
              decimals={1}
              min={LIMITS.size.min}
              max={LIMITS.size.max}
              disabled={busy}
              onChange={(width) => actions.target({ width })}
            />
            <NumberField
              label="Depth"
              unit="m"
              value={mission.target.depth}
              step={0.5}
              decimals={1}
              min={LIMITS.size.min}
              max={LIMITS.size.max}
              disabled={busy}
              onChange={(depth) => actions.target({ depth })}
            />
            <NumberField
              label="Height"
              unit="m"
              value={mission.target.height}
              step={0.5}
              decimals={1}
              min={LIMITS.height.min}
              max={LIMITS.height.max}
              disabled={busy}
              onChange={(height) => actions.target({ height })}
            />
            <NumberField
              label="Rotation"
              unit="°"
              value={mission.target.rotation}
              step={5}
              decimals={0}
              disabled={busy}
              onChange={(rotation) => actions.target({ rotation })}
            />
          </div>
          <div class="move">
            <span class="field-label">Move</span>
            <div class="pad" role="group" aria-label="Move the box by 1 metre">
              <button class="icon-button" aria-label="North" onclick={() => actions.nudge(0, 1)}>
                ↑
              </button>
              <button class="icon-button" aria-label="West" onclick={() => actions.nudge(-1, 0)}>
                ←
              </button>
              <button class="icon-button" aria-label="South" onclick={() => actions.nudge(0, -1)}>
                ↓
              </button>
              <button class="icon-button" aria-label="East" onclick={() => actions.nudge(1, 0)}>
                →
              </button>
            </div>
            <span class="tip">1 m per tap</span>
          </div>
        {/if}
        <p class="readout numeric">
          {metres(mission.target.width)} × {metres(mission.target.depth)}, {metres(
            mission.target.height,
          )}
          tall
        </p>
      {:else if id === 'surfaces'}
        <p class="lead">Tap the surfaces to photograph. They match the labels on the map.</p>
        <FacePicker
          selected={mission.settings.faces}
          disabled={busy}
          onToggle={actions.toggleFace}
        />
        <div class="quick">
          <button class="button plain" onclick={() => setFaces([...ALL_FACES])}>All</button>
          <button class="button plain" onclick={() => setFaces([...SIDES])}>Walls only</button>
          <button class="button plain" onclick={() => setFaces(['roof'])}>Roof only</button>
        </div>
        <NumberField
          label="Lowest photo height above the ground"
          unit="m"
          value={mission.settings.min_height}
          step={1}
          min={LIMITS.min_height.min}
          max={LIMITS.min_height.max}
          disabled={busy}
          onChange={(min_height) => actions.settings({ min_height })}
        />
        {#if !mission.settings.faces.length}
          <p class="callout">Choose at least one surface.</p>
        {/if}
      {:else if id === 'camera'}
        <div>
          <span class="field-label">Lens</span>
          <Segmented
            label="Lens"
            options={LENSES}
            value={matching(LENSES, mission.settings.horizontal_fov)}
            disabled={busy}
            onChange={(horizontal_fov) => actions.settings({ horizontal_fov })}
          />
        </div>
        <NumberField
          label="Distance from the surface"
          unit="m"
          value={mission.settings.standoff}
          step={1}
          min={LIMITS.standoff.min}
          max={LIMITS.standoff.max}
          disabled={busy}
          onChange={(standoff) => actions.settings({ standoff })}
        />
        <div>
          <span class="field-label">Image overlap</span>
          <Segmented
            label="Image overlap"
            options={OVERLAPS}
            value={matching(OVERLAPS, mission.settings.overlap)}
            disabled={busy}
            onChange={(overlap) => actions.settings({ overlap })}
          />
        </div>
        <div class="estimate" aria-live="polite">
          <div>
            <span class="numeric">{preview.detail.toFixed(1)}</span>
            <small>mm per pixel</small>
          </div>
          <div>
            <span class="numeric">
              {Math.round(preview.footprint[0])}×{Math.round(preview.footprint[1])}
            </span>
            <small>m per photo</small>
          </div>
          <div>
            <span class="numeric">≈{preview.photos}</span>
            <small>photos</small>
          </div>
        </div>
        <button class="disclosure" aria-expanded={more} onclick={() => (more = !more)}>
          <span>More camera settings</span>
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path
              d="M6 3.5l4.5 4.5L6 12.5"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
            />
          </svg>
        </button>
        {#if more}
          <div class="grid two">
            <NumberField
              label="Field of view"
              unit="°"
              value={mission.settings.horizontal_fov}
              step={1}
              min={LIMITS.horizontal_fov.min}
              max={LIMITS.horizontal_fov.max}
              disabled={busy}
              onChange={(horizontal_fov) => actions.settings({ horizontal_fov })}
            />
            <NumberField
              label="Overlap"
              unit="%"
              value={Math.round(mission.settings.overlap * 100)}
              step={5}
              min={0}
              max={90}
              disabled={busy}
              onChange={(value) => actions.settings({ overlap: value / 100 })}
            />
            <NumberField
              label="Image width"
              unit="px"
              value={mission.settings.image_width}
              step={100}
              min={LIMITS.image_width.min}
              max={LIMITS.image_width.max}
              disabled={busy}
              onChange={(image_width) => actions.settings({ image_width })}
            />
            <NumberField
              label="Pause per photo"
              unit="s"
              value={mission.settings.dwell}
              step={0.5}
              decimals={1}
              min={LIMITS.dwell.min}
              max={LIMITS.dwell.max}
              disabled={busy}
              onChange={(dwell) => actions.settings({ dwell })}
            />
          </div>
          <div>
            <span class="field-label">Photo shape</span>
            <Segmented
              label="Photo shape"
              options={ASPECTS}
              value={matching(ASPECTS, mission.settings.aspect)}
              disabled={busy}
              onChange={(aspect) => actions.settings({ aspect })}
            />
          </div>
        {/if}
      {:else if id === 'flight'}
        <p class="lead">Tap open ground where the drone can take off safely.</p>
        <PickRow
          label="Takeoff"
          color="#30a14e"
          done={!!mission.takeoff}
          active={mission.selecting === 'takeoff'}
          disabled={!mapReady || busy}
          onPick={() => actions.pick('takeoff')}
        />
        <Toggle
          label="Land where it took off"
          checked={mission.landAtTakeoff}
          disabled={busy}
          onChange={actions.landAtTakeoff}
        />
        {#if !mission.landAtTakeoff}
          <PickRow
            label="Landing"
            color="#0a84ff"
            done={!!mission.landing}
            active={mission.selecting === 'landing'}
            waiting={mission.takeoff ? 'Not set' : 'After takeoff'}
            disabled={!mapReady || busy || !mission.takeoff}
            onPick={() => actions.pick('landing')}
          />
        {/if}
        <p class="tip">Both must be within 300 m of the structure.</p>
      {:else if id === 'review' && mission.target}
        <ul class="summary">
          <li>
            <span>Structure</span>
            <span class="numeric">
              {metres(mission.target.width)} × {metres(mission.target.depth)} × {metres(
                mission.target.height,
              )}
            </span>
            <button class="button plain" onclick={() => goTo('shape')}>Edit</button>
          </li>
          <li>
            <span>Surfaces</span>
            <span>{surfacesSummary(mission.settings.faces)}</span>
            <button class="button plain" onclick={() => goTo('surfaces')}>Edit</button>
          </li>
          <li>
            <span>Camera</span>
            <span class="numeric">
              {lensName(mission.settings.horizontal_fov)}, {mission.settings.standoff} m away
            </span>
            <button class="button plain" onclick={() => goTo('camera')}>Edit</button>
          </li>
          <li>
            <span>Detail</span>
            <span class="numeric">
              {preview.detail.toFixed(1)} mm/px · about {preview.photos} photos
            </span>
            <span></span>
          </li>
          <li>
            <span>Flight</span>
            <span>{mission.landAtTakeoff ? 'Lands at takeoff' : 'Separate landing'}</span>
            <button class="button plain" onclick={() => goTo('flight')}>Edit</button>
          </li>
        </ul>
        {#if mission.error}<p class="callout error" role="alert">{mission.error}</p>{/if}
      {/if}
    </div>

    <footer>
      {#if planned}
        <button class="button secondary" onclick={() => goTo('surfaces')}>Adjust</button>
        <button class="button plain" onclick={actions.startOver}>New inspection</button>
      {:else}
        <button
          class="button secondary"
          disabled={step === 0 || busy}
          onclick={() => onStep(step - 1)}
        >
          Back
        </button>
        {#if id === 'review'}
          <button
            class="button primary grow"
            disabled={!mapReady || !canPlan(mission) || busy}
            onclick={actions.plan}
          >
            {#if busy}<span class="spinner" aria-hidden="true"></span> Planning…{:else}Plan
              inspection{/if}
          </button>
        {:else}
          <button class="button primary grow" disabled={!done} onclick={() => onStep(step + 1)}>
            Continue
          </button>
        {/if}
      {/if}
    </footer>
  </section>
{:else}
  <button class="pill glass" onclick={() => onOpen(true)} aria-label="Open the control centre">
    <span class="pill-step numeric">{planned ? '✓' : step + 1}</span>
    <span>{planned ? 'Inspection ready' : current.title}</span>
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        d="M3.5 10l4.5-4.5 4.5 4.5"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>
{/if}

<style>
  .panel {
    position: absolute;
    right: 16px;
    bottom: 16px;
    z-index: 20;
    display: flex;
    flex-direction: column;
    width: 392px;
    max-height: calc(100% - 96px);
    border-radius: var(--radius-xl);
    box-shadow: var(--shadow-panel);
    animation: open 0.35s var(--ease);
    transform-origin: bottom right;
  }
  @keyframes open {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.97);
    }
  }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 20px 20px 12px 22px;
  }
  .eyebrow {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--accent);
  }
  h2 {
    margin-top: 2px;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .progress {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 4px;
    padding: 0 22px 14px;
  }
  .segment {
    height: 16px;
    padding: 6px 0;
    border: 0;
    background: transparent;
    cursor: pointer;
  }
  .segment::before {
    content: '';
    display: block;
    height: 4px;
    border-radius: 2px;
    background: var(--surface-sunken);
    transition: background-color 0.2s;
  }
  .segment.complete::before {
    background: rgb(10 108 255 / 0.45);
  }
  .segment.current::before {
    background: var(--accent);
  }
  .segment:disabled {
    cursor: default;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 4px 22px 20px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .lead {
    font-size: 15px;
    color: var(--text);
  }
  .tip {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .readout {
    font-size: 15px;
    color: var(--text-secondary);
  }
  .readout strong {
    color: var(--text);
  }
  .fine {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .callout {
    padding: 10px 12px;
    border-radius: var(--radius-m);
    background: #fff8e6;
    color: var(--warning);
    font-size: 14px;
  }
  .callout.error {
    background: var(--danger-soft);
    color: var(--danger);
  }
  .grid.two {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px 12px;
  }
  .trace {
    display: grid;
    grid-template-columns: 112px 1fr;
    align-items: center;
    gap: 14px;
    padding: 12px;
    border-radius: var(--radius-m);
    background: var(--surface-muted);
  }
  .trace p {
    font-size: 14px;
    color: var(--text-secondary);
  }
  .move {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .move .field-label {
    margin: 0;
  }
  .pad {
    display: flex;
    gap: 6px;
  }
  .pad .icon-button {
    font-size: 16px;
    color: var(--accent);
  }
  .quick {
    display: flex;
    justify-content: center;
    gap: 4px;
    margin-top: -8px;
  }
  .quick .button {
    min-height: 34px;
    font-size: 14px;
  }
  .estimate {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    padding: 12px 4px;
    border-radius: var(--radius-m);
    background: var(--accent-soft);
    text-align: center;
  }
  .estimate div {
    display: flex;
    flex-direction: column;
  }
  .estimate div + div {
    border-left: 1px solid rgb(10 108 255 / 0.15);
  }
  .estimate span {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: var(--accent);
  }
  .estimate small {
    font-size: 12px;
    color: var(--text-secondary);
  }
  .disclosure {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: var(--control);
    padding: 0 2px;
    border: 0;
    border-top: 1px solid var(--separator);
    background: transparent;
    font-weight: 500;
    cursor: pointer;
  }
  .disclosure svg {
    color: var(--text-tertiary);
    transition: transform 0.2s var(--ease);
  }
  .disclosure[aria-expanded='true'] svg {
    transform: rotate(90deg);
  }
  .summary {
    margin: 0;
    padding: 0;
    list-style: none;
    border-radius: var(--radius-m);
    background: var(--surface);
    border: 1px solid var(--separator);
  }
  .summary li {
    display: grid;
    grid-template-columns: 84px 1fr auto;
    align-items: center;
    gap: 8px;
    min-height: 50px;
    padding: 4px 6px 4px 14px;
  }
  .summary li + li {
    border-top: 1px solid var(--separator);
  }
  .summary li > span:first-child {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .summary .button {
    min-height: 34px;
    font-size: 14px;
  }
  .stats {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
    margin: 0;
  }
  .stats div {
    padding: 12px 14px;
    border-radius: var(--radius-m);
    background: var(--surface);
    border: 1px solid var(--separator);
  }
  .stats dt {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .stats dd {
    margin: 2px 0 0;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .section {
    font-size: 13px;
    font-weight: 600;
    color: var(--text-secondary);
    margin-bottom: -8px;
  }
  .coverage {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .coverage li {
    display: grid;
    grid-template-columns: 52px 1fr 44px;
    align-items: center;
    gap: 10px;
    font-size: 14px;
  }
  .coverage li span:last-child {
    text-align: right;
    font-weight: 600;
  }
  .bar {
    height: 8px;
    border-radius: 4px;
    background: var(--surface-sunken);
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    border-radius: 4px;
    background: #30d158;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    font-size: 13px;
    color: var(--text-secondary);
  }
  .legend span {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .legend i {
    width: 10px;
    height: 10px;
    border-radius: 3px;
  }
  footer {
    display: flex;
    gap: 10px;
    padding: 14px 20px 20px;
    border-top: 1px solid var(--separator);
  }
  footer .grow {
    flex: 1;
  }
  footer .button.plain {
    margin-left: auto;
  }
  .pill {
    position: absolute;
    right: 16px;
    bottom: 16px;
    z-index: 20;
    display: inline-flex;
    align-items: center;
    gap: 10px;
    height: 48px;
    padding: 0 18px 0 8px;
    border-radius: 24px;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
  }
  .pill-step {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    background: var(--accent);
    color: #fff;
    font-size: 14px;
  }
  @media (max-width: 640px) {
    .panel {
      right: 8px;
      left: 8px;
      bottom: 8px;
      width: auto;
      max-height: 62%;
    }
    .pill {
      right: 8px;
      bottom: 8px;
    }
  }
</style>
