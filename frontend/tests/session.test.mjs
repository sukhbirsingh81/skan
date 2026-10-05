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
const { DEMO, initials, loadSession, signIn, signOut } = await import(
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

test('only the demo account signs in, and the password is never kept', () => {
  const store = storage();
  assert.deepEqual(DEMO, { username: 'demo', password: 'demo' });
  assert.equal(loadSession(store), null);
  assert.equal(signIn('demo', 'wrong', store), null);
  assert.equal(signIn('someone', 'demo', store), null);
  assert.equal(signIn('demo', 'Demo', store), null, 'passwords are case-sensitive');
  assert.equal(store.values.size, 0);
  const session = signIn('  Demo ', 'demo', store);
  assert.deepEqual(session, { name: 'Demo User', username: 'demo' });
  assert.deepEqual(loadSession(store), session);
  assert.equal([...store.values.values()][0].includes('"password"'), false);
  signOut(store);
  assert.equal(loadSession(store), null);
  store.setItem('drone-traj.session', '{broken');
  assert.equal(loadSession(store), null);
});

test('initials come from the display name', () => {
  assert.equal(initials('Demo User'), 'DU');
  assert.equal(initials(''), '?');
});
