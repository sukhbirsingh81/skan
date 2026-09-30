<script lang="ts">
  /** One map selection: what it is, whether it is set, and a way to set it again. */
  let {
    label,
    color,
    done,
    active,
    waiting = 'Not set',
    disabled = false,
    onPick,
  }: {
    label: string;
    color: string;
    done: boolean;
    active: boolean;
    waiting?: string;
    disabled?: boolean;
    onPick: () => void;
  } = $props();
</script>

<div class="pick" class:active class:done>
  <span class="dot" style={`--dot: ${color}`} aria-hidden="true"></span>
  <span class="text">
    <span class="label">{label}</span>
    <span class="status">
      {#if active}Tap the map{:else if done}Placed{:else}{waiting}{/if}
    </span>
  </span>
  {#if active}
    <span class="listening" aria-hidden="true"></span>
  {:else}
    <button type="button" class="button plain" {disabled} onclick={onPick}>
      {done ? 'Change' : 'Place'}
    </button>
  {/if}
</div>

<style>
  .pick {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 56px;
    padding: 6px 8px 6px 14px;
    border: 1px solid var(--separator);
    border-radius: var(--radius-m);
    background: var(--surface);
    transition:
      border-color 0.2s,
      box-shadow 0.2s;
  }
  .active {
    border-color: var(--accent);
    box-shadow: 0 0 0 4px rgb(10 108 255 / 0.12);
  }
  .dot {
    flex: none;
    width: 14px;
    height: 14px;
    border: 3px solid #fff;
    border-radius: 50%;
    background: var(--dot);
    box-shadow: 0 0 0 1px rgb(0 0 0 / 0.15);
  }
  .text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .label {
    font-weight: 600;
  }
  .status {
    font-size: 13px;
    color: var(--text-secondary);
  }
  .active .status {
    color: var(--accent);
    font-weight: 500;
  }
  .done .status {
    color: var(--success);
  }
  .listening {
    width: 10px;
    height: 10px;
    margin-right: 12px;
    border-radius: 50%;
    background: var(--accent);
    animation: pulse 1.4s ease-out infinite;
  }
  @keyframes pulse {
    0% {
      box-shadow: 0 0 0 0 rgb(10 108 255 / 0.5);
    }
    100% {
      box-shadow: 0 0 0 12px rgb(10 108 255 / 0);
    }
  }
</style>
