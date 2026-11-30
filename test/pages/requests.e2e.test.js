'use strict';
// Browser tests for the member Requests page using the production client modules and mocked APIs.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
let pw = null;
try { pw = require('playwright'); } catch { pw = null; }
const skip = pw ? false : 'playwright not available';
let server = null;
let browser = null;

const CLERK_STUB = `window.Clerk = class { constructor(){ this.user = { id: 'mock' }; }
  async load(){} addListener(fn){ this.listener = fn; } mountUserButton(){} openSignIn(){} };`;
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const USER = { id: 9, name: 'Asha Rao', email: 'asha@example.com', isAdmin: false, welcomedAt: '2026-11-20T12:00:00.000Z', termsAcceptedAt: '2026-11-20T12:00:00.000Z' };

test.before(async () => {
  if (!pw) return;
  server = http.createServer((req, res) => {
    let rel = req.url.split('?')[0];
    if (rel === '/app/' || rel === '/app') rel = '/app/index.html';
    const file = path.join(PUBLIC, path.normalize(rel));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  browser = await pw.chromium.launch({ args: ['--no-sandbox'] });
});
test.after(async () => { if (browser) await browser.close(); if (server) server.close(); });

const fixtures = [
  { id: 11, borrowerId: 3, purpose: 'School fees', category: 'education', principalCents: 1000000, repaymentDate: '2027-03-01', status: 'open', totals: { confirmedCents: 250000, pendingCents: 100000 } },
  { id: 12, borrowerId: 4, purpose: 'Medical appointment', category: 'medical', principalCents: 500000, repaymentDate: '2027-04-01', status: 'repaid', totals: { confirmedCents: 500000, pendingCents: 0 } },
];

async function open(requests = fixtures) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 850 }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.route('https://cdn.jsdelivr.net/**', (route) => route.fulfill({ contentType: 'text/javascript', body: CLERK_STUB }));
  await page.route('**/api/config', (route) => json(route, 200, { clerkPublishableKey: 'pk_test_mock' }));
  await page.route('**/api/me', (route) => json(route, 200, { user: USER }));
  await page.route('**/api/feed', (route) => json(route, 200, { requests }));
  await page.route('**/api/users/*', (route) => {
    const id = Number(new URL(route.request().url()).pathname.split('/').pop());
    const user = id === 3 ? { id, name: 'Meera Nair' } : { id, name: 'Ravi Kumar' };
    return json(route, 200, { user });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/app/#/requests`, { waitUntil: 'load' });
  await page.waitForSelector('#requests-list .request-card');
  return { page, ctx };
}

test('request cards explain amounts, state, due date and link to detail', { skip }, async () => {
  const { page, ctx } = await open();
  try {
    assert.equal(await page.locator('#requests-list .request-card').count(), 2);
    const first = page.locator('#requests-list .request-card').first();
    const text = await first.innerText();
    assert.match(text, /School fees/);
    assert.match(text, /From Meera Nair/);
    assert.match(text, /Open for funding/);
    assert.match(text, /₹2,500\.00/);
    assert.match(text, /₹1,000\.00/);
    assert.match(text, /₹10,000\.00/);
    assert.match(text, /Due 1 Mar 2027/);
    assert.equal(await first.locator('[role="progressbar"]').getAttribute('aria-valuenow'), '25');
    assert.equal(await first.locator('a').last().getAttribute('href'), '#/request/11');
  } finally { await ctx.close(); }
});

test('status filters and purpose search work locally', { skip }, async () => {
  const { page, ctx } = await open();
  try {
    await page.getByRole('button', { name: 'Open for funding' }).click();
    assert.equal(await page.locator('#requests-list .request-card').count(), 1);
    assert.match(await page.locator('#requests-list').innerText(), /School fees/);
    await page.getByRole('button', { name: 'Repaid' }).click();
    assert.equal(await page.locator('#requests-list .request-card').count(), 1);
    assert.match(await page.locator('#requests-list').innerText(), /Medical appointment/);
    await page.getByRole('button', { name: 'All requests' }).click();
    await page.getByLabel('Search requests').fill('meera');
    assert.equal(await page.locator('#requests-list .request-card').count(), 1);
    assert.match(await page.locator('#requests-list').innerText(), /School fees/);
    await page.getByLabel('Search requests').fill('not here');
    assert.equal(await page.locator('#requests-list .request-card').count(), 0);
    assert.equal(await page.locator('#requests-empty').isVisible(), true);
  } finally { await ctx.close(); }
});

test('hostile purpose and member names are escaped; cards do not leak email or UPI', { skip }, async () => {
  const hostile = '<img src=x onerror="window.__pwn=1">';
  const { page, ctx } = await open([{ ...fixtures[0], purpose: hostile }]);
  try {
    assert.equal(await page.locator('#requests-list img').count(), 0);
    assert.equal(await page.evaluate(() => window.__pwn), undefined);
    assert.ok((await page.locator('#requests-list').innerText()).includes(hostile));
    const html = await page.locator('#requests-list').innerHTML();
    assert.doesNotMatch(html, /asha@example|@okbank|secret/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  } finally { await ctx.close(); }
});
