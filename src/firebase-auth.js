'use strict';

const admin = require('firebase-admin');

function createFirebaseAuth(env = process.env) {
  const projectId = env.FIREBASE_ADMIN_PROJECT_ID || env.FIREBASE_projectId;
  const clientEmail = env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = (env.FIREBASE_ADMIN_PRIVATE_KEY || '').replace(/\\n/g, '\n');

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('Firebase Admin configuration incomplete: FIREBASE_ADMIN_PROJECT_ID, FIREBASE_ADMIN_CLIENT_EMAIL and FIREBASE_ADMIN_PRIVATE_KEY are required');
  }

  const appName = 'funds-for-family';
  const existing = admin.apps.find((app) => app.name === appName);
  const app = existing || admin.initializeApp({
    credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
    projectId,
  }, appName);
  const auth = admin.auth(app);

  return {
    async verifyAuthorizationHeader(header) {
      const match = /^Bearer\s+(.+)$/i.exec(String(header || ''));
      if (!match) return null;
      const decoded = await auth.verifyIdToken(match[1], true);
      if (!decoded?.uid) return null;
      return {
        firebaseUid: decoded.uid,
        name: typeof decoded.name === 'string' && decoded.name.trim() ? decoded.name.trim() : 'Member',
        email: decoded.email_verified === true && typeof decoded.email === 'string' ? decoded.email : null,
        avatarUrl: typeof decoded.picture === 'string' ? decoded.picture : null,
      };
    },
    async deleteUser(firebaseUid) {
      if (!firebaseUid) return;
      await auth.deleteUser(firebaseUid);
    },
  };
}

module.exports = { createFirebaseAuth };
