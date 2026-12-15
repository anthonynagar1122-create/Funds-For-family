'use strict';
// Firebase Auth is loaded directly from Google's SDK CDN; the application no longer needs a Clerk proxy rewrite.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('vercel.json rewrites API requests but no longer has a Clerk proxy route', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  const rewrites = config.rewrites || [];
  assert.ok(rewrites.some((r) => r.source === '/api/:path*' && r.destination === '/api/index'));
  assert.equal(rewrites.some((r) => r.source.startsWith('/__clerk')), false);
});
