'use strict';
// Production wiring: Firebase or Clerk (identity), Resend (email), Supabase (data).
const express = require('express');
const { clerkMiddleware, getAuth, createClerkClient } = require('@clerk/express');
const { Resend } = require('resend');
const { createApp } = require('./app');
const { createSupabaseRepo } = require('./supabase-repo');
const { createFirebaseTokenVerifier, createFirebaseAccountStatusVerifier, createFirebaseAccountDeleter } = require('./firebase-auth');
const config = require('./config');

/**
 * Clerk user -> app identity. The email is trusted only when Clerk marks it verified.
 */
function identityFromClerkUser(u) {
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || 'Member';
  const primary = u.primaryEmailAddress;
  const verified = primary?.verification?.status === 'verified';
  const email = verified && primary.emailAddress ? primary.emailAddress : null;
  return { clerkId: u.id, name, email, avatarUrl: u.imageUrl || null };
}

function bearerToken(req) {
  const value = req.headers.authorization;
  const match = typeof value === 'string' && /^Bearer\s+(\S+)$/i.exec(value);
  return match ? match[1] : null;
}

function buildProductionApp(env = process.env) {
  // Every entry point (server.js and api/index.js) passes through here.
  const problems = [...config.validateServerConfig(env), ...config.isolationProblems(env)];
  if (problems.length) throw new Error(`Configuration incomplete: ${problems.join('; ')}`);
  const provider = config.resolveAuthProvider(env);
  const repo = createSupabaseRepo({ url: env.SUPABASE_URL, serviceRoleKey: config.resolveSupabaseKey(env).value });

  let identify;
  let deleteClerkUser = async () => {};
  let deleteFirebaseUser = async () => {};
  let clerk = null;
  if (provider === 'firebase') {
    const verifyIdToken = createFirebaseTokenVerifier({ projectId: env.FIREBASE_projectId });
    const firebaseServerApiKey = env.FIREBASE_SERVER_API_KEY || env.FIREBASE_apiKey;
    const verifyAccountStatus = createFirebaseAccountStatusVerifier({ apiKey: firebaseServerApiKey });
    deleteFirebaseUser = createFirebaseAccountDeleter({ apiKey: firebaseServerApiKey });
    identify = async (req) => {
      const idToken = bearerToken(req);
      if (!idToken) return null;
      let token;
      try {
        token = await verifyIdToken(idToken);
        await verifyAccountStatus(idToken, token);
      }
      catch (err) {
        if (err?.code === 'auth/invalid-id-token') return null;
        throw err;
      }
      return {
        firebaseUid: token.uid || token.sub,
        idToken,
        name: token.name || 'Member',
        email: token.email,
        avatarUrl: token.picture || null,
      };
    };
  } else {
    clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY, publishableKey: env.CLERK_PUBLISHABLE_KEY });
    identify = async (req) => {
      const { userId } = getAuth(req);
      if (!userId) return null;
      const u = await clerk.users.getUser(userId);
      return identityFromClerkUser(u);
    };
    deleteClerkUser = async (clerkId) => { await clerk.users.deleteUser(clerkId); };
  }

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
    deleteClerkUser,
    deleteFirebaseUser,
    ownerEmail: env.OWNER_EMAIL || '',
    appUrl: env.APP_URL || 'http://localhost:3000',
    requiredApprovals: env.REQUIRED_APPROVALS ? Number(env.REQUIRED_APPROVALS) : undefined,
  });

  const root = express();
  root.disable('x-powered-by');
  let clerkProxyUrl = null;
  if (provider === 'clerk') {
    // Clerk's built-in Frontend API proxy is enabled only for live keys.
    const isLive = /^pk_live_/.test(env.CLERK_PUBLISHABLE_KEY || '');
    root.use(clerkMiddleware({
      publishableKey: env.CLERK_PUBLISHABLE_KEY,
      secretKey: env.CLERK_SECRET_KEY,
      frontendApiProxy: { enabled: isLive },
    }));
    clerkProxyUrl = isLive ? '/__clerk' : null;
  }

  root.get('/api/config', (_req, res) => {
    if (provider === 'firebase') {
      return res.json({ authProvider: 'firebase', firebaseConfig: config.firebaseWebConfig(env) });
    }
    return res.json({
      authProvider: 'clerk',
      clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY || null,
      clerkProxyUrl,
    });
  });
  root.use(api);
  root.use(express.static(require('path').join(__dirname, '..', 'public')));
  return root;
}

module.exports = { buildProductionApp, identityFromClerkUser, bearerToken };