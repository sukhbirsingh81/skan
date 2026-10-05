<script lang="ts">
  import { initials } from './session';
  import type { Session } from './session';

  let { session, onSignOut }: { session: Session; onSignOut: () => void } = $props();
  let open = $state(false);
  let root: HTMLDivElement;

  function outside(event: PointerEvent) {
    if (open && !root.contains(event.target as Node)) open = false;
  }
</script>

<svelte:window
  onpointerdown={outside}
  onkeydown={(event) => {
    if (event.key === 'Escape') open = false;
  }}
/>

<div class="account" bind:this={root}>
  <button
    class="avatar glass"
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={`Account: ${session.name}`}
    onclick={() => (open = !open)}
  >
    {initials(session.name)}
  </button>
  {#if open}
    <div class="menu glass" role="menu">
      <div class="who">
        <strong>{session.name}</strong>
        <span>{session.username}</span>
      </div>
      <button class="item" role="menuitem" onclick={onSignOut}>Sign out</button>
    </div>
  {/if}
</div>

<style>
  .account {
    position: absolute;
    top: 16px;
    right: 16px;
    z-index: 30;
  }
  .avatar {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    padding: 0;
    border-radius: 50%;
    font-size: 15px;
    font-weight: 700;
    color: var(--accent);
    cursor: pointer;
  }
  .menu {
    position: absolute;
    top: 52px;
    right: 0;
    width: 240px;
    padding: 6px;
    border-radius: var(--radius-l);
    animation: drop 0.2s var(--ease);
  }
  @keyframes drop {
    from {
      opacity: 0;
      transform: translateY(-4px);
    }
  }
  .who {
    display: flex;
    flex-direction: column;
    padding: 10px 12px 12px;
    border-bottom: 1px solid var(--separator);
  }
  .who span {
    font-size: 13px;
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item {
    width: 100%;
    min-height: var(--control);
    margin-top: 6px;
    padding: 0 12px;
    border: 0;
    border-radius: var(--radius-s);
    background: transparent;
    font-weight: 500;
    text-align: left;
    color: var(--danger);
    cursor: pointer;
  }
  .item:hover {
    background: var(--danger-soft);
  }
  @media (max-width: 640px) {
    .account {
      top: 8px;
      right: 8px;
    }
  }
</style>
