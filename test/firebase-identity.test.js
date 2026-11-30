'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/harness');
const { createMemoryRepo } = require('../src/memory-repo');
const invites = require('../src/invites');

test('Firebase sign-in links an existing member by an exact verified email and preserves the numeric ID', async () => {
  const ctx = await setup();
  try {
    const legacy = await ctx.call('legacy', 'GET', '/me');
    assert.equal(legacy.status, 200);
    const originalId = legacy.body.user.id;

    const firebase = await ctx.call('firebase:uid-legacy-001', 'GET', '/me', undefined, undefined, {
      'x-test-email': 'LEGACY@example.com',
    });
    assert.equal(firebase.status, 200, JSON.stringify(firebase.body));
    assert.equal(firebase.body.user.id, originalId);
    const linked = await ctx.repo.findUserByFirebaseUid('uid-legacy-001');
    assert.equal(linked.id, originalId);
    assert.equal(linked.clerkId, 'clerk_legacy');
  } finally { await ctx.close(); }
});

test('Firebase-only account creation requires a verified email and an open invite', async () => {
  const ctx = await setup({ admitAll: false });
  try {
    const inviter = await ctx.repo.createUser({ clerkId: 'clerk_inviter', name: 'Inviter', email: 'inviter@example.com' });
    const rawToken = 'invite-token-for-firebase-member';
    const email = 'new-member@example.com';
    const invite = await ctx.repo.createInvite({
      inviterId: inviter.id,
      email,
      tokenHash: invites.hashToken(rawToken),
      expiresAt: '2026-11-21T12:00:00.000Z',
      createdAt: '2026-11-20T12:00:00.000Z',
    });
    assert.ok(invite.id);

    const noEmail = await ctx.call('firebase:new-user-001', 'GET', '/me', undefined, undefined, {
      'x-test-no-email': '1', 'x-invite-token': rawToken,
    });
    assert.equal(noEmail.status, 403);
    assert.equal(noEmail.body.code, 'email_unverified');

    const created = await ctx.call('firebase:new-user-001', 'GET', '/me', undefined, undefined, {
      'x-test-email': email, 'x-invite-token': rawToken,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const member = await ctx.repo.getUser(created.body.user.id);
    assert.equal(member.clerkId, null);
    assert.equal(member.firebaseUid, 'new-user-001');
    assert.equal(member.email, email);
    const accepted = await ctx.repo.findInviteByAcceptedUser(member.id);
    assert.equal(accepted.id, invite.id);
  } finally { await ctx.close(); }
});

test('a Firebase identity cannot claim a legacy member with a different email', async () => {
  const repo = createMemoryRepo();
  await repo.createUser({ clerkId: 'clerk_legacy', name: 'Legacy', email: 'legacy@example.com' });
  const ctx = await setup({ repo, admitAll: false });
  try {
    const result = await ctx.call('firebase:attacker-uid', 'GET', '/me', undefined, undefined, {
      'x-test-email': 'attacker@example.com',
    });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'invite_only');
    assert.equal(await repo.findUserByFirebaseUid('attacker-uid'), null);
    const legacy = await repo.findUserByClerkId('clerk_legacy');
    assert.equal(legacy.firebaseUid, null);
  } finally { await ctx.close(); }
});

test('a member already linked to one Firebase UID cannot be relinked to another', async () => {
  const ctx = await setup();
  try {
    const legacy = await ctx.call('legacy', 'GET', '/me');
    const first = await ctx.call('firebase:first-uid', 'GET', '/me', undefined, undefined, {
      'x-test-email': 'legacy@example.com',
    });
    assert.equal(first.status, 200);
    const second = await ctx.call('firebase:second-uid', 'GET', '/me', undefined, undefined, {
      'x-test-email': 'legacy@example.com',
    });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'identity_already_linked');
    assert.equal((await ctx.repo.getUser(legacy.body.user.id)).firebaseUid, 'first-uid');
  } finally { await ctx.close(); }
});

test('Firebase-created users are anonymised and their Firebase sign-in is deleted with the verified token', async () => {
  const deletedTokens = [];
  const ctx = await setup({ deleteFirebaseUser: async (token) => deletedTokens.push(token) });
  try {
    const profile = await ctx.call('firebase:delete-me-uid', 'GET', '/me', undefined, undefined, {
      'x-test-email': 'delete-me@example.com',
    });
    assert.equal(profile.status, 200);
    const id = profile.body.user.id;
    const deleted = await ctx.call('firebase:delete-me-uid', 'DELETE', '/me', { confirm: 'DELETE' });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.deepEqual(deletedTokens, ['test-firebase-id-token']);
    const stored = await ctx.repo.getUser(id);
    assert.equal(stored.deletedAt !== null, true);
    assert.equal(stored.firebaseUid, null);
    assert.equal(stored.name, 'Former member');
  } finally { await ctx.close(); }
});