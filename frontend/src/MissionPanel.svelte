<script lang="ts">
  import type { MissionState, MissionPoint } from './mission';
  import { canPlan } from './mission';
  export let mission: MissionState;
  export let mapReady: boolean;
  export let startOver: () => void;
  export let changePoint: (which: MissionPoint) => void;
  export let planRoute: () => void;
  $: busy = mission.stage === 'planning';
  $: locationsReady = !!mission.takeoff && !!mission.landing;
  $: currentStep = !locationsReady ? 1 : 2;
  const clock = (seconds: number) => {
    const value = Math.max(0, Math.floor(seconds));
    return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
  };
</script>

<aside class="mission-panel" aria-label="Plan a flight route">
  <div class="panel-heading">
    <h1>Plan a flight</h1>
    <button
      class="text-button"
      disabled={!mission.takeoff && !mission.landing && !busy}
      onclick={startOver}
    >
      Start over
    </button>
  </div>
  <section class="step" class:active={currentStep === 1} aria-labelledby="locations-heading">
    <div class="step-heading">
      <span class="step-number" class:done={locationsReady}>{locationsReady ? '✓' : '1'}</span>
      <h2 id="locations-heading">Choose locations</h2>
    </div>
    <p class="step-help">Click on the map to choose takeoff, then landing.</p>
    <div class="location" class:selecting={mission.selecting === 'takeoff'}>
      <span class="location-dot takeoff-dot"></span>
      <div>
        <strong>Takeoff</strong><span>{mission.takeoff ? 'Selected' : 'Click on the map'}</span>
      </div>
      {#if mission.takeoff}<button
          class="text-button"
          aria-label="Change takeoff point"
          disabled={busy}
          onclick={() => changePoint('takeoff')}
        >
          Change
        </button>{/if}
    </div>
    <div class="location" class:selecting={mission.selecting === 'landing'}>
      <span class="location-dot landing-dot"></span>
      <div>
        <strong>Landing</strong><span>
          {mission.landing
            ? 'Selected'
            : mission.takeoff
              ? 'Click on the map'
              : 'Choose takeoff first'}
        </span>
      </div>
      {#if mission.landing}<button
          class="text-button"
          aria-label="Change landing point"
          disabled={busy}
          onclick={() => changePoint('landing')}
        >
          Change
        </button>{/if}
    </div>
  </section>
  <section class="step" class:active={currentStep === 2} aria-labelledby="route-heading">
    <div class="step-heading">
      <span class="step-number" class:done={!!mission.plan}>{mission.plan ? '✓' : '2'}</span>
      <h2 id="route-heading">Plan the route</h2>
    </div>
    {#if mission.plan}<p class="route-summary">
        {Math.round(mission.plan.distance)} m <span>·</span>
        {clock(mission.plan.duration)} planned
      </p>
    {:else}<p class="step-help">The planner will create a timed route between your points.</p>{/if}
    <button
      class="primary-button"
      disabled={!mapReady || !canPlan(mission) || busy}
      onclick={planRoute}
    >
      {mission.stage === 'planning' ? 'Planning route…' : 'Plan route'}
    </button>
  </section>
  {#if mission.error}<div class="mission-error" role="alert">{mission.error}</div>{/if}
  {#if mission.plan}<p class="coverage-note">
      {mission.plan.coverage === 'free_space'
        ? 'Free-space demonstration. Buildings are not checked.'
        : `Planning map: ${mission.plan.site_label}.`}
    </p>{/if}
</aside>
