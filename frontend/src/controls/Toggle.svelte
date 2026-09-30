<script lang="ts">
  /** An on/off switch with a label and an optional explanation. */
  let {
    label,
    detail = '',
    checked,
    disabled = false,
    onChange,
  }: {
    label: string;
    detail?: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  } = $props();
</script>

<label class="toggle" class:disabled>
  <span class="text">
    <span class="label">{label}</span>
    {#if detail}<span class="detail">{detail}</span>{/if}
  </span>
  <input
    type="checkbox"
    role="switch"
    {checked}
    {disabled}
    onchange={(event) => onChange(event.currentTarget.checked)}
  />
</label>

<style>
  .toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: var(--control);
    cursor: pointer;
  }
  .text {
    display: flex;
    flex-direction: column;
  }
  .label {
    font-weight: 500;
  }
  .detail {
    font-size: 13px;
    color: var(--text-secondary);
  }
  input {
    appearance: none;
    flex: none;
    position: relative;
    width: 51px;
    height: 31px;
    margin: 0;
    border-radius: 16px;
    background: #e5e5ea;
    cursor: pointer;
    transition: background-color 0.2s;
  }
  input::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 27px;
    height: 27px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 2px 6px rgb(0 0 0 / 0.2);
    transition: transform 0.25s var(--ease);
  }
  input:checked {
    background: #34c759;
  }
  input:checked::after {
    transform: translateX(20px);
  }
  .disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
