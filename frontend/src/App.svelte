<script lang="ts">
  import { onMount } from 'svelte';
  import Globe from './Globe.svelte';
  import { defaultRequest, format, pointAt, tubeBounds } from './types';
  import type { ScenarioRequest, ScenarioOutput, Preset } from './types';
  import { drawScene } from './scene';
  let request: ScenarioRequest = structuredClone(defaultRequest);
  let output: ScenarioOutput | null = null;
  let presets: Preset[] = [],
    preset = 'urban',
    busy = false,
    error = '',
    online = false,
    connecting = true;
  let form: HTMLFormElement;
  let canvas: HTMLCanvasElement,
    playhead = 0,
    playing = false,
    rate = 1;
  let view: 'local' | 'globe' = 'local',
    top = false,
    resizeTick = 0;
  $: point = output ? pointAt(output.trace, playhead) : null;
  $: end = output?.trace.at(-1)?.time || 0;
  const signature = (value: ScenarioRequest) =>
    JSON.stringify(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key as keyof ScenarioRequest]]),
    );
  $: dirty = !!output && signature(request) !== signature(output.request);
  $: modelLabel =
    output?.request.controller === 'tube'
      ? 'Tube MPC'
      : output?.request.controller === 'nominal'
        ? 'Nominal MPC'
        : 'S500-class rigid body';
  $: tube = tubeBounds(output);
  $: if (canvas && output) {
    resizeTick;
    drawScene(canvas, output, point, top);
  }
  $: chartMax = Math.max(0.01, ...(output?.trace.map((p) => p.position_error) || []));
  $: chart =
    output?.trace
      .map(
        (p, i) =>
          `${i ? 'L' : 'M'}${20 + (end ? p.time / end : 0) * 660},${94 - (p.position_error / chartMax) * 74}`,
      )
      .join(' ') || '';
  async function run() {
    if (busy || connecting) return;
    if (form && !form.reportValidity()) return;
    const numbers = [
      ...request.start,
      ...request.goal,
      ...request.wind,
      ...request.shear,
      ...request.initial_offset,
      ...request.initial_velocity,
      ...request.bounds.flat(),
      ...request.buildings.flat(),
      request.max_speed,
      request.max_acceleration,
      request.clearance,
      request.cell_size,
      request.drag_rate,
      request.gust_bound,
      request.gust_period,
      request.timestep,
      request.horizon_steps,
      request.settling_time,
    ];
    if (!numbers.every(Number.isFinite)) {
      error = 'Every numeric field must contain a finite number.';
      return;
    }
    busy = true;
    error = '';
    playing = false;
    try {
      let response: Response;
      try {
        response = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        });
      } catch {
        online = false;
        connecting = false;
        throw new Error(
          'Cannot reach the local engine. Check that the Rust server is running, then retry.',
        );
      }
      online = true;
      connecting = false;
      const data = await response.json();
      if (!response.ok)
        throw new Error(typeof data.error === 'string' ? data.error : 'Scenario failed');
      if (data.schema_version !== 1 || !Array.isArray(data.trace))
        throw new Error('Unsupported response schema');
      output = data;
      playhead = 0;
      online = true;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not run this scenario';
    } finally {
      busy = false;
    }
  }
  function loadPreset() {
    const chosen = presets.find((p) => p.id === preset);
    if (chosen) request = structuredClone(chosen.request);
  }
  function save(kind: 'json' | 'csv') {
    if (!output) return;
    const body =
      kind === 'json'
        ? JSON.stringify(output, null, 2)
        : 'time_s,x_m,y_m,z_m,vx_mps,vy_mps,vz_mps,error_m\n' +
          output.trace
            .map((p) => [p.time, ...p.position, ...p.velocity, p.position_error].join(','))
            .join('\n');
    const url = URL.createObjectURL(
      new Blob([body], { type: kind === 'json' ? 'application/json' : 'text/csv' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = `drone-traj-${output.request.controller}.${kind}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  onMount(() => {
    const observer = new ResizeObserver(() => resizeTick++);
    if (canvas) observer.observe(canvas);
    let frame = 0,
      last = performance.now();
    const tick = (now: number) => {
      if (playing) {
        playhead = Math.min(end, playhead + ((now - last) / 1000) * rate);
        if (playhead >= end) playing = false;
      }
      last = now;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    (async () => {
      try {
        const response = await fetch('/api/scenarios');
        if (!response.ok) throw new Error('Local engine returned an error');
        presets = await response.json();
        online = true;
        connecting = false;
        const initial = presets.find((p) => p.id === preset);
        if (initial) request = structuredClone(initial.request);
        await run();
      } catch (e) {
        online = false;
        connecting = false;
        error = e instanceof Error ? e.message : 'Start the Rust server to run scenarios';
      }
    })();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  });
</script>

<svelte:head><title>drone-traj · Flight workspace</title></svelte:head>
<header class="topbar">
  <a class="brand" href="/" aria-label="drone-traj home">
    <span class="brand-mark">✣</span> drone<span class="muted">/</span>traj
    <span class="badge">RESEARCH</span>
  </a>
  <div class="server-state" role="status" aria-live="polite">
    <span class:connected={online} class="status-dot"></span>{online
      ? 'Local engine connected'
      : connecting
        ? 'Connecting to local engine'
        : 'Local engine disconnected'}
  </div>
</header>
<main>
  <div class="page-heading">
    <div>
      <p class="eyebrow">PLANNING & CONTROL LAB</p>
      <h1>Flight workspace<span class="heading-dot">.</span></h1>
      <p class="subtitle">A route, a reference, a model. Inspect what happens between them.</p>
    </div>
    <div class="exports">
      <button disabled={!output || busy || dirty} onclick={() => save('csv')}>↓ CSV</button><button
        disabled={!output || busy || dirty}
        onclick={() => save('json')}
      >
        ↓ Export JSON
      </button>
    </div>
  </div>
  <div class="workspace">
    <aside class="config panel">
      <div class="panel-title">
        <h2>Scenario</h2>
        <span class="tiny-label">01 / SETUP</span>
      </div>
      <form
        bind:this={form}
        onsubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <fieldset disabled={busy || connecting}>
          <label>
            Environment<select bind:value={preset} onchange={loadPreset}>
              {#if !presets.length}<option value="urban">
                  Urban blocks
                </option>{/if}{#each presets as p}<option value={p.id}>{p.label}</option>{/each}
            </select>
          </label>
          <label>
            Tracking model<select bind:value={request.controller}>
              <option value="nominal">Point mass · nominal MPC</option><option value="tube">
                Point mass · tube MPC
              </option><option value="vehicle">S500-class · rigid body</option>
            </select>
          </label>
          <div class="section-label">WAYPOINTS <span>x / y / z · metres</span></div>
          <label>
            Start
            <div class="triple">
              <input
                aria-label="Start x"
                type="number"
                required
                step="any"
                bind:value={request.start[0]}
              /><input
                aria-label="Start y"
                type="number"
                required
                step="any"
                bind:value={request.start[1]}
              /><input
                aria-label="Start z"
                type="number"
                required
                step="any"
                bind:value={request.start[2]}
              />
            </div>
          </label>
          <label>
            Goal
            <div class="triple">
              <input
                aria-label="Goal x"
                type="number"
                required
                step="any"
                bind:value={request.goal[0]}
              /><input
                aria-label="Goal y"
                type="number"
                required
                step="any"
                bind:value={request.goal[1]}
              /><input
                aria-label="Goal z"
                type="number"
                required
                step="any"
                bind:value={request.goal[2]}
              />
            </div>
          </label>
          <div class="section-label">FLIGHT LIMITS</div>
          <div class="double">
            <label>
              Speed · m/s<input
                type="number"
                required
                min=".2"
                max="15"
                step="any"
                bind:value={request.max_speed}
              />
            </label><label>
              Acceleration · m/s²<input
                type="number"
                required
                min=".2"
                max="8"
                step="any"
                bind:value={request.max_acceleration}
              />
            </label>
          </div>
          <div class="double">
            <label>
              Clearance · m<input
                type="number"
                required
                min="0"
                max="10"
                step="any"
                bind:value={request.clearance}
              />
            </label><label>
              Sample step · s<input
                type="number"
                required
                min=".02"
                max=".5"
                step="any"
                bind:value={request.timestep}
              />
            </label>
          </div>
          <div class="section-label">WIND & DISTURBANCE</div>
          <div class="double">
            <label>
              East wind · m/s<input
                type="number"
                required
                min="-15"
                max="15"
                step="any"
                bind:value={request.wind[0]}
              />
            </label><label>
              North wind · m/s<input
                type="number"
                required
                min="-15"
                max="15"
                step="any"
                bind:value={request.wind[1]}
              />
            </label>
          </div>
          <div class="double">
            <label>
              Drag rate · 1/s<input
                type="number"
                required
                min="0"
                max="1"
                step="any"
                bind:value={request.drag_rate}
              />
            </label><label>
              Gust bound · m/s²<input
                type="number"
                required
                min="0"
                max="1"
                step="any"
                bind:value={request.gust_bound}
              />
            </label>
          </div>
          <button class="primary" type="submit" disabled={busy || connecting}>
            {busy ? 'Computing route & tracking…' : 'Plan & simulate'}<span aria-hidden="true">
              ↗
            </span>
          </button>
        </fieldset>
      </form>
      <p class="config-note">
        Local Cartesian frame. Obstacles are procedural buildings. The engine validates requests
        before planning.
      </p>
    </aside>
    <section class="visual-column">
      {#if error}<div class="error-box" role="alert">
          <strong>Scenario could not run</strong>
          <p>{error}</p>
          <small>
            Adjust the request and try again.{output
              ? ' The last successful result remains visible.'
              : ''}
          </small>
        </div>{/if}
      {#if dirty}<div class="stale-result" role="status">
          Inputs changed. Showing the last successful {modelLabel} run; plan again to update results.
          Exports are paused.
        </div>{/if}
      <div class="scene-panel panel">
        <div class="scene-header">
          <div>
            <span class="tiny-label">02 / TRAJECTORY</span>
            <h2>{output ? `${modelLabel} result` : 'Preparing flight scene'}</h2>
          </div>
          <div class="segmented">
            <button
              class:active={view === 'local'}
              aria-pressed={view === 'local'}
              onclick={() => (view = 'local')}
            >
              Local
            </button><button
              class:active={view === 'globe'}
              aria-pressed={view === 'globe'}
              disabled={!output}
              onclick={() => (view = 'globe')}
            >
              Globe
            </button>
          </div>
        </div>
        <div class="scene">
          <canvas
            bind:this={canvas}
            class:hidden={view !== 'local'}
            aria-label="Local projected view of buildings, planned trajectory and simulated flight"
          ></canvas>{#if view === 'globe' && output}<Globe {output} {point} />{/if}{#if !output}<div
              class="scene-empty"
            >
              <span class="scene-empty-mark">✣</span>
              <p>{busy ? 'Planning a feasible route…' : 'Your flight scene will appear here'}</p>
            </div>{/if}
          <div class="scene-overlay">
            <span><i class="legend-line reference"></i>Reference</span><span>
              <i class="legend-line actual"></i>Simulated
            </span>{#if view === 'local'}<button aria-pressed={top} onclick={() => (top = !top)}>
                {top ? 'Isometric view' : 'Top view'}
              </button>{/if}
          </div>
        </div>
        <div class="playback">
          <button
            class="play-button"
            aria-pressed={playing}
            aria-label={playing ? 'Pause playback' : 'Play playback'}
            disabled={!output}
            onclick={() => {
              if (playhead >= end) playhead = 0;
              playing = !playing;
            }}
          >
            {playing ? 'Ⅱ' : '▶'}
          </button><span class="time">
            {format(playhead, 1)} <span>/ {format(end, 1)} s</span>
          </span><input
            aria-label="Flight playback time"
            type="range"
            min="0"
            max={end || 1}
            step="any"
            bind:value={playhead}
            disabled={!output}
          /><select aria-label="Playback speed" bind:value={rate}>
            <option value={0.5}>0.5×</option><option value={1}>1×</option><option value={2}>
              2×
            </option><option value={4}>4×</option>
          </select>
        </div>
      </div>
      <div class="metrics">
        {#each [{ name: 'Route length', value: format(output?.route.distance), unit: 'm' }, { name: 'Reference duration', value: format(output?.route.duration), unit: 's' }, { name: 'Position RMSE', value: format(output?.summary.position_rmse, 3), unit: 'm' }, { name: 'Final error', value: format(output?.summary.final_position_error, 3), unit: 'm' }] as metric}<div
            class="metric panel"
          >
            <span>{metric.name}</span><strong>{metric.value}<small>{metric.unit}</small></strong>
          </div>{/each}
      </div>
      <div class="chart-panel panel">
        <div class="panel-title">
          <h2>Tracking error</h2>
          <span class="tiny-label">POSITION · METRES</span>
        </div>
        <svg
          viewBox="0 0 700 116"
          role="img"
          aria-label="Position tracking error over elapsed time"
        >
          <line x1="20" y1="94" x2="680" y2="94" stroke="#344654" /><line
            x1="20"
            y1="20"
            x2="680"
            y2="20"
            stroke="#253744"
            stroke-dasharray="4 5"
          /><path d={chart} fill="none" stroke="#ffba7b" stroke-width="2" />{#if output}<line
              x1={20 + (end ? playhead / end : 0) * 660}
              y1="10"
              x2={20 + (end ? playhead / end : 0) * 660}
              y2="98"
              stroke="#6ce4c4"
            />{/if}<text x="20" y="112">0 s</text><text x="630" y="112">
            {format(end, 1)} s
          </text><text x="20" y="14">{format(chartMax, 3)} m</text>
        </svg>
      </div>
    </section>
    <aside class="results panel">
      <div class="panel-title">
        <h2>Inspection</h2>
        <span class="tiny-label">03 / RESULTS</span>
      </div>
      <p class="results-intro">
        Reference feasibility and observed tracking are reported separately.
      </p>
      <dl>
        <dt>Planned peak speed</dt>
        <dd>{format(output?.route.peak_ground_speed)} <span>m/s</span></dd>
        <dt>Planned acceleration</dt>
        <dd>{format(output?.route.peak_net_acceleration)} <span>m/s²</span></dd>
        <dt>Observed peak speed</dt>
        <dd>{format(output?.summary.max_speed)} <span>m/s</span></dd>
        <dt>Sampled collision segments</dt>
        <dd class:attention={(output?.summary.recorded_collision_segments || 0) > 0}>
          {output?.summary.recorded_collision_segments ?? '—'}
        </dd>
        <dt>Solver iteration limits</dt>
        <dd class:attention={(output?.summary.iteration_limit_steps || 0) > 0}>
          {output?.summary.iteration_limit_steps ?? '—'}
        </dd>
        <dt>A* expansions</dt>
        <dd>{output?.route.expanded_nodes ?? '—'}</dd>
        <dt>Collision checks</dt>
        <dd>{output?.route.collision_checks ?? '—'}</dd>
      </dl>
      <div class="live-state">
        <span class="tiny-label">AT PLAYHEAD</span>
        <p>t = {format(point?.time, 2)} s</p>
        <div class="coordinates">
          {#each ['x', 'y', 'z'] as axis, i}<span>
              {axis}<strong>{format(point?.position[i], 2)}</strong><small>m</small>
            </span>{/each}
        </div>
      </div>
      {#if tube}<div class="model-note">
          <strong>Sampled tube around nominal state</strong>
          <p>
            Position radius: {format(tube.position_error, 4)} m<br />Velocity radius: {format(
              tube.velocity_error,
              4,
            )} m/s<br />Feedback reserve: {format(tube.feedback_acceleration, 3)} m/s²
          </p>
          <p>
            These bounds describe plant-minus-nominal deviation, not error to the planned reference.
          </p>
        </div>{/if}
      {#if point?.rotor_thrusts}<div class="model-note">
          <strong>Recorded rotor thrusts</strong>
          <div class="rotors">
            {#each point.rotor_thrusts as thrust, i}<span>
                R{i + 1}<b>{format(thrust, 2)}</b>N
              </span>{/each}
          </div>
          <p>Attitude q: {point.attitude?.map((v) => format(v, 2)).join(' / ')}</p>
        </div>{/if}
      <div class="model-note">
        <strong>Model assumptions</strong>
        <p>
          {output?.request.controller === 'vehicle'
            ? 'Illustrative S500-class parameters, ideal state feedback, motor lag and saturation. This is not a calibrated airframe model.'
            : 'Ideal point mass with held acceleration and exact state feedback. Tube bounds apply to deviation from the nominal MPC state.'}
        </p>
        <p>
          A collision-free reference does not prove collision-free tracking. Collision counts
          inspect recorded segments.
        </p>
      </div>
      {#if output?.warnings.length}<div class="warnings">
          <strong>Run notes</strong>{#each output.warnings as warning}<p>{warning}</p>{/each}
        </div>{/if}
    </aside>
  </div>
  <footer>
    <span>
      drone-traj <span class="muted">/</span> a reproducible trajectory research workspace
    </span><span>SI units · local z up · simulation only</span>
  </footer>
</main>
