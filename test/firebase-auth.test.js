'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createFirebaseTokenVerifier, createFirebaseAccountStatusVerifier, createFirebaseAccountDeleter } = require('../src/firebase-auth');

const NOW = 1796040000;
const projectId = 'funds-for-family-test';
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function tokenFor(claims = {}, signingKey = pair.privateKey, kid = 'test-kid') {
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT', kid });
  const payload = encode({
    aud: projectId,
    iss: 'https://securetoken.google.com/' + projectId,
    sub: 'firebase-user-001',
    iat: NOW - 30,
    auth_time: NOW - 60,
    exp: NOW + 3300,
    email: 'member@example.com',
    email_verified: true,
    name: 'Test Member',
    ...claims,
  });
  const data = header + '.' + payload;
  return data + '.' + crypto.sign('RSA-SHA256', Buffer.from(data), signingKey).toString('base64url');
}

function responseWithKeys(keys) {
  return {
    ok: true,
    headers: { get: () => 'public, max-age=3600' },
    json: async () => keys,
  };
}

test('verifies Firebase RS256 signature, issuer, audience and time claims', async () => {
  let requests = 0;
  const verify = createFirebaseTokenVerifier({
    projectId, now: () => NOW,
    fetchImpl: async () => { requests += 1; return responseWithKeys({ 'test-kid': publicPem }); },
  });
  const result = await verify(tokenFor());
  assert.equal(result.sub, 'firebase-user-001');
  assert.equal(result.email, 'member@example.com');
  assert.equal(result.emailVerified, true);
  assert.equal(result.name, 'Test Member');
  assert.equal(requests, 1);
  await verify(tokenFor());
  assert.equal(requests, 1, 'signing certificates are cached using Cache-Control max-age');
});

test('does not trust unverified Firebase email claims', async () => {
  const verify = createFirebaseTokenVerifier({
    projectId, now: () => NOW,
    fetchImpl: async () => responseWithKeys({ 'test-kid': publicPem }),
  });
  const result = await verify(tokenFor({ email_verified: false }));
  assert.equal(result.email, null);
  assert.equal(result.emailVerified, false);
});

test('rejects wrong audience, wrong issuer, expired tokens and unsupported algorithms', async () => {
  const verify = createFirebaseTokenVerifier({
    projectId, now: () => NOW,
    fetchImpl: async () => responseWithKeys({ 'test-kid': publicPem }),
  });
  for (const claims of [
    { aud: 'another-project' },
    { iss: 'https://securetoken.google.com/another-project' },
    { exp: NOW - 1 },
    { iat: NOW + 1000 },
    { auth_time: NOW + 1000 },
    { sub: '' },
  ]) {
    await assert.rejects(() => verify(tokenFor(claims)), { code: 'auth/invalid-id-token' });
  }
  const data = tokenFor().split('.');
  const badHeader = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'test-kid' })).toString('base64url');
  await assert.rejects(() => verify(badHeader + '.' + data[1] + '.' + data[2]), { code: 'auth/invalid-id-token' });
});

test('rejects invalid signatures and unknown signing-key IDs', async () => {
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const verify = createFirebaseTokenVerifier({
    projectId, now: () => NOW,
    fetchImpl: async () => responseWithKeys({ 'test-kid': publicPem }),
  });
  await assert.rejects(() => verify(tokenFor({}, other.privateKey)), { code: 'auth/invalid-id-token' });
  await assert.rejects(() => verify(tokenFor({}, pair.privateKey, 'missing-kid')), { code: 'auth/invalid-id-token' });
});

test('fails closed when Firebase signing keys cannot be fetched', async () => {
  const verify = createFirebaseTokenVerifier({
    projectId, now: () => NOW,
    fetchImpl: async () => ({ ok: false, headers: { get: () => null }, json: async () => ({}) }),
  });
  await assert.rejects(() => verify(tokenFor()), /signing-key service is unavailable/);
});

test('Firebase account deletion uses the verified ID token and treats an already deleted user as complete', async () => {
  const calls = [];
  const remove = createFirebaseAccountDeleter({
    apiKey: 'public-web-key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
  });
  await remove('id-token-value');
  assert.match(calls[0].url, /accounts:delete\?key=public-web-key/);
  assert.deepEqual(JSON.parse(calls[0].options.body), { idToken: 'id-token-value' });

  const alreadyGone = createFirebaseAccountDeleter({
    apiKey: 'public-web-key',
    fetchImpl: async () => ({
      ok: false,
      json: async () => ({ error: { message: 'USER_NOT_FOUND' } }),
    }),
  });
  await assert.doesNotReject(() => alreadyGone('id-token-value'));
});

test('Firebase account deletion reports failures without treating them as success', async () => {
  const remove = createFirebaseAccountDeleter({
    apiKey: 'public-web-key',
    fetchImpl: async () => ({
      ok: false,
      json: async () => ({ error: { message: 'INVALID_ID_TOKEN' } }),
    }),
  });
  await assert.rejects(() => remove('id-token-value'), /was not confirmed/);
});

test('Firebase account status check confirms UID, verified email, enabled state and validSince', async () => {
  let request;
  const check = createFirebaseAccountStatusVerifier({
    apiKey: 'public-api-key',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        json: async () => ({
          users: [{
            localId: 'firebase-user-001',
            email: 'member@example.com',
            emailVerified: true,
            disabled: false,
            validSince: String(NOW - 120),
          }],
        }),
      };
    },
  });
  const claims = {
    sub: 'firebase-user-001',
    email: 'member@example.com',
    auth_time: NOW - 60,
  };
  await check('verified-id-token', claims);
  assert.match(request.url, /accounts:lookup\\?key=public-api-key/);
  assert.equal(JSON.parse(request.options.body).idToken, 'verified-id-token');
});

test('Firebase account status check rejects revoked tokens, disabled users and identity mismatches', async () => {
  const claims = {
    sub: 'firebase-user-001',
    email: 'member@example.com',
    auth_time: NOW - 60,
  };
  for (const user of [
    { localId: claims.sub, email: claims.email, emailVerified: true, disabled: false, validSince: String(NOW - 20) },
    { localId: claims.sub, email: claims.email, emailVerified: true, disabled: true, validSince: String(NOW - 120) },
    { localId: 'another-user', email: claims.email, emailVerified: true, disabled: false, validSince: String(NOW - 120) },
    { localId: claims.sub, email: claims.email, emailVerified: false, disabled: false, validSince: String(NOW - 120) },
  ]) {
    const check = createFirebaseAccountStatusVerifier({
      apiKey: 'public-api-key',
      fetchImpl: async () => ({ ok: true, json: async () => ({ users: [user] }) }),
    });
    await assert.rejects(() => check('verified-id-token', claims), { code: 'auth/invalid-id-token' });
  }
});

test('Firebase account status check fails closed when the account lookup is unavailable', async () => {
  const check = createFirebaseAccountStatusVerifier({
    apiKey: 'public-api-key',
    fetchImpl: async () => ({ ok: false, json: async () => ({ error: { message: 'INTERNAL_ERROR' } }) }),
  });
  await assert.rejects(
    () => check('verified-id-token', { sub: 'firebase-user-001', auth_time: NOW - 60 }),
    /account status service is unavailable/,
  );
});