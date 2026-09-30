<script lang="ts" generics="T extends string | number">
  /** A row of mutually exclusive choices, like a segmented control. */
  let {
    label,
    options,
    value,
    disabled = false,
    onChange,
  }: {
    label: string;
    options: { value: T; label: string; detail?: string }[];
    value: T | null;
    disabled?: boolean;
    onChange: (value: T) => void;
  } = $props();
</script>

<div class="segmented" role="radiogroup" aria-label={label}>
  {#each options as option (option.value)}
    <button
      type="button"
      role="radio"
      aria-checked={option.value === value}
      class:selected={option.value === value}
      {disabled}
      onclick={() => onChange(option.value)}
    >
      <span>{option.label}</span>
      {#if option.detail}<small class="numeric">{option.detail}</small>{/if}
    </button>
  {/each}
</div>

<style>
  .segmented {
    display: grid;
    grid-auto-columns: minmax(0, 1fr);
    grid-auto-flow: column;
    gap: 2px;
    padding: 3px;
    border-radius: var(--radius-m);
    background: var(--surface-sunken);
  }
  button {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 38px;
    padding: 4px 6px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.2;
    cursor: pointer;
    transition:
      background-color 0.15s,
      box-shadow 0.15s;
  }
  button:hover:not(.selected):not(:disabled) {
    background: rgb(255 255 255 / 0.5);
  }
  .selected {
    background: var(--surface);
    font-weight: 600;
    box-shadow:
      0 1px 2px rgb(0 0 0 / 0.1),
      0 2px 8px rgb(0 0 0 / 0.06);
  }
  small {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
