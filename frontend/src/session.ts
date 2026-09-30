/**
 * A mock sign-in for the prototype. Nothing is sent anywhere and no password is
 * kept: the session only remembers who signed in, for this browser tab.
 */
export interface Session {
  name: string;
  email: string;
}

const KEY = 'drone-traj.session';

export function loadSession(storage: Pick<Storage, 'getItem'> = sessionStorage): Session | null {
  try {
    const value = JSON.parse(storage.getItem(KEY) ?? 'null');
    return typeof value?.name === 'string' && typeof value?.email === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** A display name from an email address: "jane.doe@example.com" becomes "Jane Doe". */
export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? '';
  const words = local.split(/[._-]+/).filter(Boolean);
  return words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ') || 'Operator';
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

export function signIn(email: string, storage: Pick<Storage, 'setItem'> = sessionStorage): Session {
  const session = { name: nameFromEmail(email.trim()), email: email.trim() };
  storage.setItem(KEY, JSON.stringify(session));
  return session;
}

export function signOut(storage: Pick<Storage, 'removeItem'> = sessionStorage): void {
  storage.removeItem(KEY);
}
