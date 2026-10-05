<script lang="ts">
  import SignIn from './SignIn.svelte';
  import Workspace from './Workspace.svelte';
  import { loadSession, signIn, signOut } from './session';
  import type { Session } from './session';

  let session = $state<Session | null>(loadSession());
</script>

{#if session}
  <Workspace
    {session}
    onSignOut={() => {
      signOut();
      session = null;
    }}
  />
{:else}
  <SignIn
    onSignIn={(username, password) => {
      session = signIn(username, password);
      return session !== null;
    }}
  />
{/if}
