// Firebase ID-token verification (RS256 against Google's published keys), as in SafarSaathi.
import { createJwksCache } from './firebase-jwks.js';
import { ApiError } from './http.js';

const jwks = createJwksCache({ onUnavailable: () => new ApiError(503, 'auth_unavailable', 'Sign-in is unavailable. Try again shortly.') });

function b64urlBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}
function part(value) {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(value)));
}

export function checkClaims(header, claims, projectId, now = Math.floor(Date.now() / 1000)) {
  const bad = !header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid
    || !claims || claims.iss !== `https://securetoken.google.com/${projectId}` || claims.aud !== projectId
    || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128
    || !Number.isFinite(claims.exp) || claims.exp <= now
    || !Number.isFinite(claims.iat) || claims.iat > now + 60
    || !Number.isFinite(claims.auth_time) || claims.auth_time > now + 60
    || typeof claims.email !== 'string' || !claims.email.includes('@');
  if (bad) throw new ApiError(401, 'invalid_token', 'Sign in again.');
  if (claims.email_verified !== true) throw new ApiError(403, 'email_unverified', 'Verify your email address, then sign in again.');
}

export async function verifyIdToken(token, projectId) {
  if (!projectId) throw new ApiError(503, 'auth_unavailable', 'Sign-in is not set up yet.');
  const pieces = String(token ?? '').split('.');
  if (pieces.length !== 3) throw new ApiError(401, 'unauthenticated', 'Sign in to continue.');
  let header;
  let claims;
  try {
    header = part(pieces[0]);
    claims = part(pieces[1]);
  } catch {
    throw new ApiError(401, 'invalid_token', 'Sign in again.');
  }
  checkClaims(header, claims, projectId);
  const jwk = await jwks.findKey(header.kid);
  if (!jwk) throw new ApiError(401, 'invalid_token', 'Sign in again.');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(pieces[2]), new TextEncoder().encode(`${pieces[0]}.${pieces[1]}`));
  if (!ok) throw new ApiError(401, 'invalid_token', 'Sign in again.');
  return {
    uid: claims.sub,
    email: claims.email.toLowerCase(),
    name: (typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : claims.email.split('@')[0]).slice(0, 100),
  };
}

export function bearer(request) {
  const m = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(\S+)$/i);
  if (!m) throw new ApiError(401, 'unauthenticated', 'Sign in to continue.');
  return m[1];
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomToken(bytes = 24) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
