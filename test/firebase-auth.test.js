'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
