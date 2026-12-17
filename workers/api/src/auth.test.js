import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaims } from './auth.js';
import { corsHeaders, ApiError } from './http.js';

const now = 1_800_000_000;
const header = { alg: 'RS256', kid: 'k1' };
const claims = { iss: 'https://securetoken.google.com/funds-for-family', aud: 'funds-for-family', sub: 'u1', exp: now + 600, iat: now - 10, auth_time: now - 10, email: 'a@b.in', email_verified: true };

test('accepts a well-formed token for this project', () => {
  assert.doesNotThrow(() => checkClaims(header, claims, 'funds-for-family', now));
});
test('rejects another project, expired tokens and unverified email', () => {
  assert.throws(() => checkClaims(header, { ...claims, aud: 'other' }, 'funds-for-family', now), ApiError);
  assert.throws(() => checkClaims(header, { ...claims, exp: now - 1 }, 'funds-for-family', now), ApiError);
  assert.throws(() => checkClaims(header, { ...claims, email_verified: false }, 'funds-for-family', now), /Verify your email/);
  assert.throws(() => checkClaims({ ...header, alg: 'none' }, claims, 'funds-for-family', now), ApiError);
});
test('CORS allows only listed origins', () => {
  const env = { ALLOWED_ORIGINS: 'https://funds-for-family.vercel.app' };
  const ok = corsHeaders(new Request('https://x', { headers: { origin: 'https://funds-for-family.vercel.app' } }), env);
  assert.equal(ok['access-control-allow-origin'], 'https://funds-for-family.vercel.app');
  assert.throws(() => corsHeaders(new Request('https://x', { headers: { origin: 'https://evil.example' } }), env), ApiError);
  assert.deepEqual(corsHeaders(new Request('https://x'), env), {});
});
