import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['src/session.ts'],
  bundle: true,
  format: 'esm',
  write: false,
  platform: 'node',
});
const { initials, loadSession, nameFromEmail, signIn, signOut } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

function storage() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

test('the mock session keeps only a name and email, never the password', () => {
  const store = storage();
  assert.equal(loadSession(store), null);
  const session = signIn('  jane.doe@example.com ', store);
  assert.deepEqual(session, { name: 'Jane Doe', email: 'jane.doe@example.com' });
  assert.deepEqual(loadSession(store), session);
  assert.deepEqual(Object.keys(JSON.parse([...store.values.values()][0])), ['name', 'email']);
  signOut(store);
  assert.equal(loadSession(store), null);
  store.setItem('drone-traj.session', '{broken');
  assert.equal(loadSession(store), null);
});

test('names and initials come from the email address', () => {
  assert.equal(nameFromEmail('sam_lee-ops@example.com'), 'Sam Lee Ops');
  assert.equal(nameFromEmail('@example.com'), 'Operator');
  assert.equal(initials('Sam Lee Ops'), 'SL');
  assert.equal(initials(''), '?');
});
