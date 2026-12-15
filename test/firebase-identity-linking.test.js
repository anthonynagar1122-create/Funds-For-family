'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { createMemoryRepo } = require('../src/memory-repo');

async function withServer(app, fn) {
  const server = app.listen(0);
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const address = server.address();
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('links a verified Firebase identity to the existing member row without changing its ID', async () => {
  const repo = createMemoryRepo();
  const existing = await repo.createUser({
    clerkId: 'clerk_legacy_123',
    name: 'Existing Member',
    email: 'member@example.com',
  });
  const app = createApp({
    repo,
    identify: async () => ({
      firebaseUid: 'firebase_uid_123',
      name: 'Existing Member',
      email: 'member@example.com',
      idToken: 'verified-token',
    }),
  });

  await withServer(app, async (baseUrl) => {
    const response = await fetch(baseUrl + '/api/me');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.user.id, existing.id);
    const linked = await repo.findUserByFirebaseUid('firebase_uid_123');
    assert.equal(linked.id, existing.id);
    assert.equal(linked.clerkId, 'clerk_legacy_123');
  });
});

test('does not link or admit an unverified Firebase email', async () => {
  const repo = createMemoryRepo();
  await repo.createUser({
    clerkId: 'clerk_legacy_456',
    name: 'Existing Member',
    email: 'member@example.com',
  });
  const app = createApp({
    repo,
    identify: async () => ({
      firebaseUid: 'firebase_uid_unverified',
      name: 'Existing Member',
      email: null,
      idToken: 'unverified-token',
    }),
  });

  await withServer(app, async (baseUrl) => {
    const response = await fetch(baseUrl + '/api/me');
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'invite_only');
    assert.equal(await repo.findUserByFirebaseUid('firebase_uid_unverified'), null);
  });
});
