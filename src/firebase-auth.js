'use strict';

const crypto = require('node:crypto');

const CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const IDENTITY_TOOLKIT_URL = 'https://identitytoolkit.googleapis.com/v1';
let certificateCache = { keys: null, expiresAt: 0 };

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function getCertificates(fetchImpl = fetch) {
  if (certificateCache.keys && certificateCache.expiresAt > Date.now()) return certificateCache.keys;
  const response = await fetchImpl(CERT_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('Firebase signing certificates are temporarily unavailable');
  const keys = await response.json();
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAge = Number(/max-age=(\d+)/i.exec(cacheControl)?.[1] || 300);
  certificateCache = { keys, expiresAt: Date.now() + Math.max(60, maxAge) * 1000 };
  return keys;
}

function validateClaims(claims, projectId) {
  const now = Math.floor(Date.now() / 1000);
  if (!claims || claims.aud !== projectId || claims.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Invalid Firebase ID token issuer or audience');
  }
  if (typeof claims.sub !== 'string' || claims.sub.length < 1 || claims.sub.length > 128 || claims.uid && claims.uid !== claims.sub) {
    throw new Error('Invalid Firebase ID token subject');
  }
  if (!Number.isFinite(claims.exp) || claims.exp <= now ||
      !Number.isFinite(claims.iat) || claims.iat > now + 300 ||
      !Number.isFinite(claims.auth_time) || claims.auth_time > now + 300) {
    throw new Error('Expired or invalid Firebase ID token timestamps');
  }
  return claims;
}

function createFirebaseAuth(env = process.env, fetchImpl = fetch) {
  const projectId = env.FIREBASE_projectId;
  const apiKey = env.FIREBASE_apiKey;
  if (!projectId || !apiKey) throw new Error('Firebase project configuration is incomplete');

  async function verifyIdToken(idToken) {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) throw new Error('Invalid Firebase ID token');
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = decodePart(encodedHeader);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported Firebase ID token signature');
    let keys = await getCertificates(fetchImpl);
    let certificate = keys[header.kid];
    if (!certificate) {
      certificateCache.expiresAt = 0;
      keys = await getCertificates(fetchImpl);
      certificate = keys[header.kid];
    }
    if (!certificate) throw new Error('Unknown Firebase signing key');
    const valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      certificate,
      Buffer.from(encodedSignature, 'base64url'),
    );
    if (!valid) throw new Error('Invalid Firebase ID token signature');
    const claims = validateClaims(decodePart(encodedPayload), projectId);

    // Ask Firebase Auth whether the account still exists and is enabled. This also catches disabled users
    // whose otherwise-valid ID token has not expired yet.
    const lookup = await fetchImpl(`${IDENTITY_TOOLKIT_URL}/accounts:lookup?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken }),
      signal: AbortSignal.timeout(5000),
    });
    if (!lookup.ok) throw new Error('Firebase account validation failed');
    const result = await lookup.json();
    const account = result.users?.[0];
    if (!account || account.localId !== claims.sub || account.disabled === true) {
      throw new Error('Firebase account is unavailable');
    }

    return {
      firebaseUid: claims.sub,
      name: account.displayName || claims.name || 'Member',
      email: claims.email_verified === true && typeof claims.email === 'string' ? claims.email : null,
      avatarUrl: account.photoUrl || claims.picture || null,
      idToken,
    };
  }

  return {
    async verifyAuthorizationHeader(header) {
      const match = /^Bearer\s+(.+)$/i.exec(String(header || ''));
      if (!match) return null;
      return verifyIdToken(match[1]);
    },
    async deleteUser(firebaseUid, idToken) {
      if (!firebaseUid || !idToken) return;
      const response = await fetchImpl(`${IDENTITY_TOOLKIT_URL}/accounts:delete?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('Firebase account deletion failed');
      const result = await response.json();
      if (result.localId && result.localId !== firebaseUid) throw new Error('Firebase account deletion identity mismatch');
    },
  };
}

module.exports = { createFirebaseAuth, validateClaims };
