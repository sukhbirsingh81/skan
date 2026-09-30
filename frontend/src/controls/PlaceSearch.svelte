<script lang="ts">
  /** Search for an address or landmark and fly the map there. */
  let {
    disabled = false,
    onSearch,
  }: { disabled?: boolean; onSearch: (query: string) => Promise<string | null> } = $props();

  let query = $state('');
  let searching = $state(false);
  let result = $state('');
  let error = $state('');

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const text = query.trim();
    if (!text || searching) return;
    searching = true;
    result = error = '';
    try {
      const found = await onSearch(text);
      if (found) result = found;
      else error = `Nothing found for “${text}”. Try a fuller address.`;
    } catch (failure) {
      error = failure instanceof Error ? failure.message : 'Search failed. Try again.';
    } finally {
      searching = false;
    }
  }
</script>

<form class="search" role="search" onsubmit={submit}>
  <span class="field">
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" stroke-width="2" />
      <path d="M13 13l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
    </svg>
    <input
      class="text-input"
      type="search"
      placeholder="Search for an address or place"
      aria-label="Search for an address or place"
      autocomplete="off"
      enterkeyhint="search"
      bind:value={query}
      {disabled}
    />
    {#if searching}<span class="spinner" aria-hidden="true"></span>{/if}
  </span>
  {#if result}<p class="found" role="status">Showing {result}</p>{/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</form>

<style>
  .field {
    position: relative;
    display: block;
  }
  svg {
    position: absolute;
    top: 50%;
    left: 13px;
    transform: translateY(-50%);
    color: var(--text-tertiary);
    pointer-events: none;
  }
  input {
    padding-left: 40px;
    padding-right: 40px;
    background: var(--surface-muted);
    border-color: transparent;
  }
  input::-webkit-search-cancel-button {
    display: none;
  }
  .spinner {
    position: absolute;
    top: 13px;
    right: 13px;
    color: var(--accent);
  }
  .found,
  .error {
    margin-top: 6px;
    font-size: 13px;
  }
  .found {
    color: var(--text-secondary);
  }
  .error {
    color: var(--danger);
  }
</style>
