<script lang="ts">
  import Logo from './Logo.svelte';

  /**
   * Prototype sign-in with the demo account. `onSignIn` checks the details and
   * returns false when they are wrong; nothing leaves the page.
   */
  let { onSignIn }: { onSignIn: (username: string, password: string) => boolean } = $props();

  let username = $state('');
  let password = $state('');
  let reveal = $state(false);
  let submitted = $state(false);
  let working = $state(false);
  let rejected = $state(false);

  const usernameError = $derived(username.trim() ? '' : 'Enter your username.');
  const passwordError = $derived(password ? '' : 'Enter your password.');

  function submit(event: SubmitEvent) {
    event.preventDefault();
    submitted = true;
    rejected = false;
    if (usernameError || passwordError || working) return;
    working = true;
    // A short pause so the transition reads as signing in.
    setTimeout(() => {
      const accepted = onSignIn(username, password);
      password = '';
      working = false;
      if (!accepted) {
        rejected = true;
        submitted = false;
      }
    }, 450);
  }
</script>

<main class="sign-in">
  <div class="backdrop" aria-hidden="true">
    <svg viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice">
      <g fill="none" stroke="#0a6cff" stroke-linecap="round">
        <ellipse cx="600" cy="430" rx="520" ry="170" stroke-opacity=".08" stroke-width="2" />
        <ellipse cx="600" cy="430" rx="380" ry="120" stroke-opacity=".1" stroke-width="2" />
        <ellipse
          cx="600"
          cy="430"
          rx="250"
          ry="80"
          stroke-opacity=".14"
          stroke-width="2"
          stroke-dasharray="2 14"
        />
      </g>
    </svg>
  </div>

  <form class="card" onsubmit={submit} novalidate>
    <Logo size={64} />
    <h1>Sign in to drone-traj</h1>
    <p class="lead">Plan drone inspections of any structure, right on the map.</p>

    <label class="field">
      <span class="field-label">Username</span>
      <input
        class="text-input"
        type="text"
        autocomplete="username"
        autocapitalize="none"
        spellcheck="false"
        placeholder="Username"
        bind:value={username}
        aria-invalid={(submitted && !!usernameError) || rejected}
        aria-describedby="username-error"
      />
      {#if submitted && usernameError}<span class="error" id="username-error">
          {usernameError}
        </span>{/if}
    </label>

    <label class="field">
      <span class="field-label">Password</span>
      <span class="password">
        <input
          class="text-input"
          type={reveal ? 'text' : 'password'}
          autocomplete="current-password"
          placeholder="Password"
          bind:value={password}
          aria-invalid={submitted && !!passwordError}
          aria-describedby="password-error"
        />
        <button
          type="button"
          class="reveal"
          onclick={() => (reveal = !reveal)}
          aria-label={reveal ? 'Hide password' : 'Show password'}
        >
          {reveal ? 'Hide' : 'Show'}
        </button>
      </span>
      {#if submitted && passwordError}<span class="error" id="password-error">
          {passwordError}
        </span>{/if}
    </label>

    {#if rejected}
      <p class="error rejected" role="alert">Incorrect username or password.</p>
    {/if}

    <button class="button primary wide large" type="submit" disabled={working}>
      {#if working}<span class="spinner" aria-hidden="true"></span> Signing in…{:else}Sign in{/if}
    </button>

    <p class="note">
      This is a prototype. Sign in with username <strong>demo</strong> and password
      <strong>demo</strong>. Nothing is sent to a server and the password is never stored.
    </p>
  </form>
</main>

<style>
  .sign-in {
    position: relative;
    display: grid;
    place-items: center;
    height: 100%;
    padding: 24px;
    overflow: auto;
    background:
      radial-gradient(1200px 600px at 50% -10%, #dcebff 0%, transparent 60%),
      radial-gradient(900px 500px at 100% 100%, #e7e4ff 0%, transparent 60%), var(--surface-muted);
  }
  .backdrop {
    position: absolute;
    inset: 0;
    overflow: hidden;
    pointer-events: none;
  }
  .backdrop svg {
    display: block;
    width: 100%;
    height: 100%;
  }
  .card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    width: min(400px, 100%);
    padding: 40px 36px 28px;
    border-radius: var(--radius-xl);
    background: rgb(255 255 255 / 0.86);
    backdrop-filter: blur(24px) saturate(180%);
    -webkit-backdrop-filter: blur(24px) saturate(180%);
    box-shadow: var(--shadow-panel);
    animation: rise 0.5s var(--ease);
  }
  @keyframes rise {
    from {
      opacity: 0;
      transform: translateY(12px) scale(0.98);
    }
  }
  h1 {
    margin-top: 8px;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.022em;
    text-align: center;
  }
  .lead {
    margin: -8px 0 8px;
    color: var(--text-secondary);
    text-align: center;
  }
  .field {
    width: 100%;
  }
  .password {
    position: relative;
    display: block;
  }
  .password .text-input {
    padding-right: 72px;
  }
  .reveal {
    position: absolute;
    top: 50%;
    right: 6px;
    transform: translateY(-50%);
    height: 32px;
    padding: 0 10px;
    border: 0;
    border-radius: var(--radius-s);
    background: transparent;
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .reveal:hover {
    background: var(--accent-soft);
  }
  .error {
    display: block;
    margin-top: 6px;
    font-size: 13px;
    color: var(--danger);
  }
  .rejected {
    width: 100%;
    margin: 0;
    padding: 10px 12px;
    border-radius: var(--radius-m);
    background: var(--danger-soft);
    text-align: center;
  }
  .note strong {
    color: var(--text-secondary);
  }
  .card > .button {
    margin-top: 8px;
  }
  .note {
    margin-top: 4px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--text-tertiary);
    text-align: center;
  }
</style>
