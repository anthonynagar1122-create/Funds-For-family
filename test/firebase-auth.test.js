'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { validateClaims, createFirebaseAuth } = require('../src/firebase-auth');

const projectId = 'funds-for-family-test';

test('accepts a Firebase ID token claim set for the configured project', () => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'test-user-uid',
    exp: now + 3600,
    iat: now,
    auth_time: now,
    email: 'member@example.com',
    email_verified: true,
  };
  assert.equal(validateClaims(claims, projectId), claims);
});

test('rejects Firebase tokens for a different project', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.throws(() => validateClaims({
    aud: 'another-project',
    iss: 'https://securetoken.google.com/another-project',
    sub: 'test-user-uid',
    exp: now + 3600,
    iat: now,
    auth_time: now,
  }, projectId), /issuer or audience/);
});

test('rejects expired, future-issued and malformed Firebase subjects', () => {
  const now = Math.floor(Date.now() / 1000);
  const base = {
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'test-user-uid',
    exp: now + 3600,
    iat: now,
    auth_time: now,
  };
  assert.throws(() => validateClaims({ ...base, exp: now - 1 }, projectId), /timestamps/);
  assert.throws(() => validateClaims({ ...base, iat: now + 600 }, projectId), /timestamps/);
  assert.throws(() => validateClaims({ ...base, sub: '' }, projectId), /subject/);
});

test('requires the Firebase project ID and Web API key', () => {
  assert.throws(() => createFirebaseAuth({}), /project configuration is incomplete/);
});

test('verifies an RSA-signed Firebase token and checks that the account is enabled', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'signed-test-uid',
    exp: now + 3600,
    iat: now,
    auth_time: now,
    email: 'member@example.com',
    email_verified: true,
  };
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${enc({ alg: 'RS256', kid: 'unit-test-kid', typ: 'JWT' })}.${enc(claims)}`;
  const token = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
  const fakeFetch = async (url) => {
    if (String(url).includes('securetoken@system.gserviceaccount.com')) {
      return { ok: true, headers: { get: () => 'public, max-age=3600' }, json: async () => ({ 'unit-test-kid': publicPem }) };
    }
    return { ok: true, json: async () => ({ users: [{ localId: 'signed-test-uid', email: 'member@example.com', emailVerified: true, displayName: 'Test Member' }] }) };
  };
  const auth = createFirebaseAuth({ FIREBASE_projectId: projectId, FIREBASE_apiKey: 'test-api-key' }, fakeFetch);
  const identity = await auth.verifyAuthorizationHeader(`Bearer ${token}`);
  assert.equal(identity.firebaseUid, 'signed-test-uid');
  assert.equal(identity.email, 'member@example.com');
  assert.equal(identity.name, 'Test Member');
  await assert.rejects(auth.verifyAuthorizationHeader(`Bearer ${unsigned}.${Buffer.alloc(256).toString('base64url')}`), /signature/);
});
