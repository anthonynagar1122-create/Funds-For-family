'use strict';
// Guards the shared member-card system and the page-to-model wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('shared design helpers load before the pages that consume them', () => {
  const html = read('public/app/index.html');
  const model = html.indexOf('/app/card-model.js');
  const cards = html.indexOf('/app/cards.js');
  const requests = html.indexOf('/app/pages/requests.js');
  const app = html.indexOf('/app.js');
  assert.ok(model >= 0, 'permission/action card model loaded');
  assert.ok(cards > model, 'shared card UI loaded after role model');
  assert.ok(requests > cards, 'member pages loaded after shared card UI');
  assert.ok(app > requests, 'application router loaded after page modules');
});

test('Requests uses the common request-card renderer and local filters', () => {
  const page = read('public/app/pages/requests.js');
  const cards = read('public/app/cards.js');
  assert.match(page, /CardUI\.requestCard\(/);
  assert.match(page, /data-filter/);
  assert.match(page, /requests-search/);
  assert.match(cards, /function requestCard\(/);
  assert.match(cards, /function status\(/);
  assert.match(cards, /function progress\(/);
  assert.match(cards, /Confirmed/);
  assert.match(cards, /Pending/);
  assert.match(cards, /Requested/);
});

test('request detail still uses the role-based card model for actions', () => {
  const page = read('public/app/pages/request.js');
  const model = read('public/app/card-model.js');
  assert.match(page, /CardModel\.requestCard\(/);
  assert.match(page, /can\('verify-approve'\)/);
  assert.match(page, /can\('contribute'\)/);
  assert.match(page, /can\('repay'\)/);
  assert.match(model, /function deriveActions\(/);
});

test('the member shell exposes an explicit receipt view and route', () => {
  const html = read('public/app/index.html');
  const app = read('public/app.js');
  assert.match(html, /id="view-receipt"/);
  assert.match(html, /\/app\/pages\/receipt\.js/);
  assert.match(app, /Router\.register\('receipt'/);
  assert.match(app, /'view-receipt'/);
});
