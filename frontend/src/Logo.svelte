<script lang="ts">
  /** The drone-traj mark: a structure with a drone on its inspection orbit. */
  let { size = 32, wordmark = false }: { size?: number; wordmark?: boolean } = $props();
  const id = $props.id();
</script>

<span class="logo" style={`--size: ${size}px`}>
  <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
    <defs>
      <linearGradient id={`${id}-sky`} x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#3aa0ff" />
        <stop offset="1" stop-color="#3b3bd8" />
      </linearGradient>
    </defs>
    <rect width="64" height="64" rx="15" fill={`url(#${id}-sky)`} />
    <g
      transform="rotate(-14 32 35)"
      fill="none"
      stroke="#fff"
      stroke-width="2.6"
      stroke-linecap="round"
    >
      <path d="M9 35a23 8.5 0 0 1 46 0" stroke-opacity=".45" />
    </g>
    <path d="M32 13l9 4.5-9 4.5-9-4.5z" fill="#fff" />
    <path d="M23 17.5l9 4.5v26l-9-4.5z" fill="#fff" fill-opacity=".8" />
    <path d="M41 17.5L32 22v26l9-4.5z" fill="#fff" fill-opacity=".6" />
    <g
      transform="rotate(-14 32 35)"
      fill="none"
      stroke="#fff"
      stroke-width="2.6"
      stroke-linecap="round"
    >
      <path d="M55 35a23 8.5 0 0 1-46 0" />
    </g>
    <circle cx="47.9" cy="37.7" r="4.2" fill="#fff" stroke="#3b52e6" stroke-width="2" />
  </svg>
  {#if wordmark}<span class="wordmark">drone<span>-</span>traj</span>{/if}
</span>

<style>
  .logo {
    display: inline-flex;
    align-items: center;
    gap: calc(var(--size) * 0.3);
  }
  svg {
    flex: none;
    filter: drop-shadow(0 1px 2px rgb(30 60 200 / 0.25));
  }
  .wordmark {
    font-size: calc(var(--size) * 0.56);
    font-weight: 700;
    letter-spacing: -0.025em;
    color: var(--text);
  }
  .wordmark span {
    color: var(--accent);
  }
</style>
