'use strict';
// Production wiring: Firebase Auth (identity), Resend (email), Supabase (data). Used by server.js and api/index.js.
const express = require('express');
const { createFirebaseAuth } = require('./firebase-auth');
const { Resend } = require('resend');
const { createApp } = require('./app');
const { createSupabaseRepo } = require('./supabase-repo');
const config = require('./config');

/**
 * Firebase token -> app identity. Only verified email addresses are trusted for owner admission,
 * existing-member account linking and email-matched invitations.
 */
function identityFromFirebaseClaims(claims) {
  const verified = claims.email_verified === true;
  return {
    firebaseUid: claims.uid,
    name: typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : 'Member',
    email: verified && typeof claims.email === 'string' ? claims.email : null,
    avatarUrl: typeof claims.picture === 'string' ? claims.picture : null,
  };
}

/**
 * Legacy Clerk identity adapter retained for the one-way account migration and unit tests.
 * Production requests are verified through Firebase Auth only.
 */
function identityFromClerkUser(u) {
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || 'Member';
  const primary = u.primaryEmailAddress;
  const verified = primary?.verification?.status === 'verified';
  const email = verified && primary.emailAddress ? primary.emailAddress : null;
  return { clerkId: u.id, name, email, avatarUrl: u.imageUrl || null };
}

function buildProductionApp(env = process.env) {
  // Every entry point (server.js and api/index.js) passes through here, so the same checks always run.
  const problems = [...config.validateServerConfig(env), ...config.isolationProblems(env)];
  if (problems.length) throw new Error(`Configuration incomplete: ${problems.join('; ')}`);
  const repo = createSupabaseRepo({ url: env.SUPABASE_URL, serviceRoleKey: config.resolveSupabaseKey(env).value });

  const firebase = createFirebaseAuth(env);

  const identify = async (req) => {
    const identity = await firebase.verifyAuthorizationHeader(req.get('authorization'));
    return identity;
  };

  const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
  const from = env.EMAIL_FROM || 'Funds For Family <no-reply@example.invalid>';
  const mailer = async ({ to, subject, html }) => {
    if (!resend) { console.warn('RESEND_API_KEY not set; email skipped:', subject); return; }
    const { error } = await resend.emails.send({ from, to, subject, html });
    if (error) throw new Error(error.message);
  };

  const api = createApp({
    repo,
    identify,
    mailer,
    deleteFirebaseUser: async (firebaseUid, idToken) => { await firebase.deleteUser(firebaseUid, idToken); },
    ownerEmail: env.OWNER_EMAIL || '',
    appUrl: env.APP_URL || 'http://localhost:3000',
    requiredApprovals: env.REQUIRED_APPROVALS ? Number(env.REQUIRED_APPROVALS) : undefined,
  });

  const root = express();
  root.disable('x-powered-by');
  root.get('/api/config', (_req, res) => res.json({
    firebaseConfig: {
      apiKey: env.FIREBASE_apiKey || null,
      authDomain: env.FIREBASE_authDomain || null,
      projectId: env.FIREBASE_projectId || null,
      storageBucket: env.FIREBASE_storageBucket || null,
      messagingSenderId: env.FIREBASE_messagingSenderId || null,
      appId: env.FIREBASE_appId || null,
      measurementId: env.FIREBASE_measurementId || null,
    },
  }));
  root.use(api);
  root.use(express.static(require('path').join(__dirname, '..', 'public')));
  return root;
}

module.exports = { buildProductionApp, identityFromFirebaseClaims, identityFromClerkUser };
