<script lang="ts">
  /**
   * A number with − and + steppers. Typing is allowed; the value is committed on
   * Enter or when the field loses focus, and the parent clamps it.
   */
  let {
    label,
    value,
    unit = '',
    step = 1,
    min = -Infinity,
    max = Infinity,
    decimals = 0,
    disabled = false,
    onChange,
  }: {
    label: string;
    value: number;
    unit?: string;
    step?: number;
    min?: number;
    max?: number;
    decimals?: number;
    disabled?: boolean;
    onChange: (value: number) => void;
  } = $props();

  const id = $props.id();
  const format = (n: number) => String(Number(n.toFixed(decimals)));
  let draft = $state('');
  let editing = $state(false);
  const shown = $derived(editing ? draft : format(value));

  function commit() {
    editing = false;
    const parsed = Number(draft.replace(',', '.'));
    if (draft.trim() !== '' && Number.isFinite(parsed) && parsed !== value) onChange(parsed);
  }
  function bump(direction: number) {
    const next = Math.round((value + direction * step) / step) * step;
    onChange(Math.min(max, Math.max(min, next)));
  }
</script>

<div class="number-field" class:disabled>
  <label class="field-label" for={id}>{label}</label>
  <div class="control">
    <button
      type="button"
      class="step"
      aria-label={`Decrease ${label.toLowerCase()}`}
      disabled={disabled || value <= min}
      onclick={() => bump(-1)}
    >
      −
    </button>
    <span class="value">
      <input
        {id}
        class="numeric"
        inputmode="decimal"
        autocomplete="off"
        value={shown}
        {disabled}
        onfocus={(event) => {
          draft = format(value);
          editing = true;
          event.currentTarget.select();
        }}
        oninput={(event) => (draft = event.currentTarget.value)}
        onblur={commit}
        onkeydown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            editing = false;
            event.currentTarget.blur();
          }
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            event.preventDefault();
            editing = false;
            bump(event.key === 'ArrowUp' ? 1 : -1);
          }
        }}
      />
      {#if unit}<span class="unit">{unit}</span>{/if}
    </span>
    <button
      type="button"
      class="step"
      aria-label={`Increase ${label.toLowerCase()}`}
      disabled={disabled || value >= max}
      onclick={() => bump(1)}
    >
      +
    </button>
  </div>
</div>

<style>
  .number-field {
    min-width: 0;
  }
  .control {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) 40px;
    align-items: center;
    height: var(--control);
    border: 1px solid var(--field-border);
    border-radius: var(--radius-m);
    background: var(--surface);
    overflow: hidden;
    transition:
      border-color 0.15s,
      box-shadow 0.15s;
  }
  .control:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 4px rgb(10 108 255 / 0.15);
  }
  .step {
    height: 100%;
    border: 0;
    background: transparent;
    color: var(--accent);
    font-size: 20px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
  }
  .step:hover:not(:disabled) {
    background: var(--accent-soft);
  }
  .step:disabled {
    color: var(--text-tertiary);
    opacity: 0.5;
    cursor: default;
  }
  .value {
    display: flex;
    align-items: baseline;
    justify-content: center;
    gap: 3px;
    min-width: 0;
  }
  input {
    width: 100%;
    min-width: 0;
    max-width: 7ch;
    border: 0;
    padding: 0;
    background: transparent;
    font-size: 17px;
    font-weight: 600;
    text-align: right;
  }
  input:focus {
    outline: none;
  }
  .unit {
    flex: none;
    font-size: 15px;
    color: var(--text-secondary);
  }
  .disabled {
    opacity: 0.5;
  }
</style>
