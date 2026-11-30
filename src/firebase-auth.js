'use strict';

const crypto = require('node:crypto');

const FIREBASE_CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 60;

class FirebaseAuthError extends Error {
  constructor(message = 'Invalid Firebase ID token') {
    super(message);
    this.name = 'FirebaseAuthError';
    this.code = 'auth/invalid-id-token';
  }
}

function parseJsonSegment(segment) {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new FirebaseAuthError();
  }
}

function cacheLifetimeSeconds(headers) {
  const value = headers && typeof headers.get === 'function' ? headers.get('cache-control') || '' : '';
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(value);
  return match ? Math.max(0, Math.min(Number(match[1]), 86400)) : 300;
}

function createFirebaseTokenVerifier({ projectId, fetchImpl = globalThis.fetch, now = () => Math.floor(Date.now() / 1000) }) {
  if (!projectId || typeof fetchImpl !== 'function') throw new Error('Firebase token verifier requires a project ID and fetch');
  let cachedKeys = null;
  let cacheExpiresAt = 0;
  let keysRequest = null;
  let lastUnknownKidRefreshAt = 0;

  async function loadKeys(force = false) {
    const current = now();
    if (!force && cachedKeys && current < cacheExpiresAt) return cachedKeys;
    if (keysRequest) return keysRequest;
    keysRequest = (async () => {
      let response;
      try {
        response = await fetchImpl(FIREBASE_CERT_URL, {
          headers: { accept: 'application/json' },
          ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? { signal: AbortSignal.timeout(5000) } : {}),
        });
      } catch {
        throw new Error('Firebase signing-key service is unavailable');
      }
      if (!response || !response.ok) throw new Error('Firebase signing-key service is unavailable');
      let keys;
      try {
        keys = await response.json();
      } catch {
        throw new Error('Firebase signing-key service returned an invalid response');
      }
      if (!keys || typeof keys !== 'object' || Array.isArray(keys) || Object.keys(keys).length === 0) {
        throw new Error('Firebase signing-key service returned no keys');
      }
      cachedKeys = keys;
      cacheExpiresAt = now() + cacheLifetimeSeconds(response.headers);
      return cachedKeys;
    })();
    try {
      return await keysRequest;
    } finally {
      keysRequest = null;
    }
  }

  return async function verifyFirebaseIdToken(idToken) {
    if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 16384) throw new FirebaseAuthError();
    const parts = idToken.split('.');
    if (parts.length !== 3 || parts.some((part) => !part)) throw new FirebaseAuthError();

    const header = parseJsonSegment(parts[0]);
    const claims = parseJsonSegment(parts[1]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) throw new FirebaseAuthError();

    const current = now();
    if (claims.aud !== projectId
      || claims.iss !== 'https://securetoken.google.com/' + projectId
      || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128
      || !Number.isFinite(claims.exp) || !Number.isFinite(claims.iat) || !Number.isFinite(claims.auth_time)
      || claims.exp <= current
      || claims.iat > current + CLOCK_SKEW_SECONDS
      || claims.auth_time > current + CLOCK_SKEW_SECONDS
      || claims.exp <= claims.iat
      || claims.exp - claims.iat > 3600 + CLOCK_SKEW_SECONDS
      || claims.auth_time > claims.iat + CLOCK_SKEW_SECONDS
      || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > current + CLOCK_SKEW_SECONDS))) {
      throw new FirebaseAuthError();
    }

    let keys = await loadKeys();
    if (!keys[header.kid]) {
      // Unknown kid values are untrusted input. Throttle forced certificate refreshes to
      // prevent a stream of bogus JWTs from turning verification into an outbound-request DoS.
      if (current - lastUnknownKidRefreshAt >= 60) {
        lastUnknownKidRefreshAt = current;
        keys = await loadKeys(true);
      }
    }
    const pem = keys[header.kid];
    if (typeof pem !== 'string' || !pem.includes('-----BEGIN')) throw new FirebaseAuthError();

    let signatureValid = false;
    try {
      const publicKey = pem.includes('-----BEGIN CERTIFICATE-----')
        ? new crypto.X509Certificate(pem).publicKey
        : crypto.createPublicKey(pem);
      signatureValid = crypto.verify(
        'RSA-SHA256',
        Buffer.from(parts[0] + '.' + parts[1]),
        publicKey,
        Buffer.from(parts[2], 'base64url'),
      );
    } catch {
      throw new FirebaseAuthError();
    }
    if (!signatureValid) throw new FirebaseAuthError();

    // Email is trusted for linking/admission only when Firebase marks it as verified.
    return {
      ...claims,
      email: claims.email_verified === true && typeof claims.email === 'string' ? claims.email : null,
      emailVerified: claims.email_verified === true,
      name: typeof claims.name === 'string' ? claims.name : null,
      picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture : null,
    };
  };
}

function createFirebaseAccountStatusVerifier({ apiKey, fetchImpl = globalThis.fetch }) {
  if (!apiKey || typeof fetchImpl !== 'function') {
    throw new Error('Firebase account status verifier requires a Web API key and fetch');
  }
  return async function verifyFirebaseAccountStatus(idToken, claims) {
    let response;
    try {
      response = await fetchImpl(
        'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(apiKey),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ idToken }),
          ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? { signal: AbortSignal.timeout(5000) } : {}),
        },
      );
    } catch {
      throw new Error('Firebase account status service is unavailable');
    }

    let data = null;
    try { data = await response.json(); } catch { /* handled below */ }
    if (!response || !response.ok) {
      const code = String(data?.error?.message || '');
      if (/INVALID_ID_TOKEN|USER_NOT_FOUND|USER_DISABLED/.test(code)) throw new FirebaseAuthError();
      throw new Error('Firebase account status service is unavailable');
    }
    const users = data?.users;
    if (!Array.isArray(users) || users.length !== 1) throw new FirebaseAuthError();
    const user = users[0];
    const validSince = Number(user.validSince);
    const validSincePresent = (typeof user.validSince === 'string' && /^\\d+$/.test(user.validSince))
      || (typeof user.validSince === 'number' && Number.isInteger(user.validSince) && user.validSince >= 0);
    if (user.localId !== claims.sub
      || user.disabled !== false
      || user.emailVerified !== true
      || !validSincePresent
      || !Number.isFinite(validSince)
      || validSince > claims.auth_time
      || (claims.email && user.email !== claims.email)) {
      throw new FirebaseAuthError();
    }
    return user;
  };
}

function createFirebaseAccountDeleter({ apiKey, fetchImpl = globalThis.fetch }) {
  if (!apiKey || typeof fetchImpl !== 'function') throw new Error('Firebase account deletion requires a Web API key and fetch');
  return async function deleteFirebaseAccount(idToken) {
    if (typeof idToken !== 'string' || !idToken) throw new Error('Firebase account deletion requires the signed-in ID token');
    let response;
    try {
      response = await fetchImpl('https://identitytoolkit.googleapis.com/v1/accounts:delete?key=' + encodeURIComponent(apiKey), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idToken }),
      });
    } catch {
      throw new Error('Firebase account deletion request failed');
    }
    if (response && response.ok) return;
    let code = '';
    try {
      const data = await response.json();
      code = String(data?.error?.message || '');
    } catch { /* keep the public error generic */ }
    if (code.includes('USER_NOT_FOUND')) return;
    throw new Error('Firebase account deletion was not confirmed; the anonymised account remains blocked');
  };
}

module.exports = {
  FIREBASE_CERT_URL,
  FirebaseAuthError,
  createFirebaseTokenVerifier,
  createFirebaseAccountStatusVerifier,
  createFirebaseAccountDeleter,
};