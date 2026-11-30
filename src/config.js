'use strict';
// Environment configuration. Reports problems by variable NAME only; never prints or returns a value in a message.

// The production Supabase project reference. Preview deployments must never reach it.
const PRODUCTION_SUPABASE_REF = 'enqxchwiqfdqwrvuqlph';

// Preferred name first. The legacy name is accepted so existing deployments keep working.
function resolveSupabaseKey(env) {
  if (env.SUPABASE_SECRET_KEY) return { value: env.SUPABASE_SECRET_KEY, source: 'SUPABASE_SECRET_KEY' };
  if (env.SUPABASE_SERVICE_ROLE_KEY) return { value: env.SUPABASE_SERVICE_ROLE_KEY, source: 'SUPABASE_SERVICE_ROLE_KEY' };
  return { value: null, source: null };
}

function hasFirebaseWebConfig(env) {
  return ['FIREBASE_apiKey', 'FIREBASE_authDomain', 'FIREBASE_projectId', 'FIREBASE_appId']
    .every((key) => typeof env[key] === 'string' && env[key].trim().length > 0);
}

function resolveAuthProvider(env) {
  const requested = String(env.AUTH_PROVIDER || 'clerk').trim().toLowerCase();
  if (requested === 'firebase' || requested === 'clerk') return requested;
  // Auto mode enables Firebase only when the full browser config is present. This lets
  // Development/Preview migrate independently while Production continues using Clerk.
  if (requested !== 'auto') return 'invalid';
  return hasFirebaseWebConfig(env) ? 'firebase' : 'clerk';
}

function firebaseConfigProblems(env) {
  const required = ['FIREBASE_apiKey', 'FIREBASE_authDomain', 'FIREBASE_projectId', 'FIREBASE_appId'];
  return required.filter((key) => typeof env[key] !== 'string' || !env[key].trim())
    .map((key) => key + ' is missing');
}

function validateServerConfig(env) {
  const problems = [];
  if (!env.SUPABASE_URL) problems.push('SUPABASE_URL is missing');
  else if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(env.SUPABASE_URL)) problems.push('SUPABASE_URL must be an https://<project>.supabase.co address');
  if (!resolveSupabaseKey(env).value) problems.push('SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) is missing');

  const provider = resolveAuthProvider(env);
  if (provider === 'invalid') problems.push('AUTH_PROVIDER must be auto, firebase, or clerk');
  else if (provider === 'firebase') problems.push(...firebaseConfigProblems(env));
  else {
    if (!env.CLERK_PUBLISHABLE_KEY) problems.push('CLERK_PUBLISHABLE_KEY is missing');
    if (!env.CLERK_SECRET_KEY) problems.push('CLERK_SECRET_KEY is missing');
  }
  return problems;
}

// Preview deployments may not reach the production database, whatever the variables say.
function isolationProblems(env) {
  const problems = [];
  const url = (env.SUPABASE_URL || '').toLowerCase();
  if (String(env.VERCEL_ENV || '').toLowerCase() === 'preview' && url.includes(PRODUCTION_SUPABASE_REF)) {
    problems.push('a preview deployment must not use the production database');
  }
  return problems;
}

function firebaseWebConfig(env) {
  if (!hasFirebaseWebConfig(env)) return null;
  return {
    apiKey: env.FIREBASE_apiKey,
    authDomain: env.FIREBASE_authDomain,
    projectId: env.FIREBASE_projectId,
    appId: env.FIREBASE_appId,
    ...(env.FIREBASE_messagingSenderId ? { messagingSenderId: env.FIREBASE_messagingSenderId } : {}),
    ...(env.FIREBASE_storageBucket ? { storageBucket: env.FIREBASE_storageBucket } : {}),
    ...(env.FIREBASE_measurementId ? { measurementId: env.FIREBASE_measurementId } : {}),
  };
}

module.exports = {
  PRODUCTION_SUPABASE_REF,
  resolveSupabaseKey,
  resolveAuthProvider,
  hasFirebaseWebConfig,
  firebaseConfigProblems,
  firebaseWebConfig,
  validateServerConfig,
  isolationProblems,
};