'use strict';
// Firebase web configuration endpoint: public client settings only, never database secrets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildProductionApp } = require('../src/services');

const SUPABASE_SECRET = 'sb_secret_TESTVALUE_0123456789';
const env = {
  SUPABASE_URL: 'https://stagingref0000000000.supabase.co',
  SUPABASE_SECRET_KEY: SUPABASE_SECRET,
  FIREBASE_apiKey: 'firebase-public-api-key',
  FIREBASE_authDomain: 'funds-for-family.firebaseapp.com',
  FIREBASE_projectId: 'funds-for-family',
  FIREBASE_appId: '1:123:web:test',
  VERCEL_ENV: 'production',
};

async function configFrom() {
  const app = buildProductionApp(env);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/config`);
    return { status: response.status, text: await response.text() };
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('the config endpoint returns Firebase web settings for the browser', async () => {
  const response = await configFrom();
  assert.equal(response.status, 200);
  const body = JSON.parse(response.text);
  assert.equal(body.firebaseConfig.projectId, 'funds-for-family');
  assert.equal(body.firebaseConfig.authDomain, 'funds-for-family.firebaseapp.com');
  assert.equal(body.firebaseConfig.apiKey, 'firebase-public-api-key');
});

test('the config endpoint never exposes Supabase secrets or Firebase signing credentials', async () => {
  const response = await configFrom();
  assert.doesNotMatch(response.text, /sb_secret_TESTVALUE/);
  assert.doesNotMatch(response.text, /FIREBASE_ADMIN_PRIVATE_KEY|SUPABASE_SECRET_KEY/);
});
