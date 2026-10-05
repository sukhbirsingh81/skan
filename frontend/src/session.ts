/**
 * A mock sign-in for the prototype. The only account is the demo account,
 * checked in the browser: nothing is sent anywhere and the password is never
 * kept. The session only remembers who signed in, for this browser tab.
 */
export interface Session {
  name: string;
  username: string;
}

/** The prototype's single account. */
export const DEMO = { username: 'demo', password: 'demo' } as const;

const KEY = 'drone-traj.session';

export function loadSession(storage: Pick<Storage, 'getItem'> = sessionStorage): Session | null {
  try {
    const value = JSON.parse(storage.getItem(KEY) ?? 'null');
    return typeof value?.name === 'string' && typeof value?.username === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0].toUpperCase())
      .join('') || '?'
  );
}

/** Signs in with the demo account; returns null for anything else. */
export function signIn(
  username: string,
  password: string,
  storage: Pick<Storage, 'setItem'> = sessionStorage,
): Session | null {
  if (username.trim().toLowerCase() !== DEMO.username || password !== DEMO.password) return null;
  const session = { name: 'Demo User', username: DEMO.username };
  storage.setItem(KEY, JSON.stringify(session));
  return session;
}

export function signOut(storage: Pick<Storage, 'removeItem'> = sessionStorage): void {
  storage.removeItem(KEY);
}
