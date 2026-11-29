'use strict';
// Browser tests for the printable transaction receipt and its permission-denied state.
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
  async load(){} addListener(){} mountUserButton(){} openSignIn(){} };`;
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const user = { id: 9, name: 'Asha Rao', email: 'asha@example.com', welcomedAt: '2026-11-20T12:00:00.000Z', termsAcceptedAt: '2026-11-20T12:00:00.000Z' };
const receipt = {
  id: 23, borrowerId: 9, trustedContactId: 2, purpose: 'School fees', category: 'education',
  principalCents: 500000, repaymentDate: '2027-05-01', status: 'repaid',
  totals: { confirmedCents: 500000, pendingCents: 0 }, lenders: [{ userId: 3, lentCents: 500000, repaidCents: 500000, owedCents: 0 }],
  contributions: [{ id: 1, contributorId: 3, amountCents: 500000, utr: 'UTR123456', status: 'confirmed', createdAt: '2027-01-01T10:00:00.000Z', confirmedAt: '2027-01-01T11:00:00.000Z' }],
  repayments: [{ id: 2, payerId: 9, lenderId: 3, amountCents: 500000, utr: 'UTR654321', status: 'confirmed', createdAt: '2027-03-01T10:00:00.000Z', confirmedAt: '2027-03-01T11:00:00.000Z' }],
};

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

async function open({ status = 200, viewer = user } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.route('https://cdn.jsdelivr.net/**', (route) => route.fulfill({ contentType: 'text/javascript', body: CLERK_STUB }));
  await page.route('**/api/config', (route) => json(route, 200, { clerkPublishableKey: 'pk_test_mock' }));
  await page.route('**/api/me', (route) => json(route, 200, { user: viewer }));
  await page.route('**/api/requests/23/receipt', (route) => status === 200 ? json(route, 200, { receipt }) : json(route, status, { error: 'A receipt is available only to request participants' }));
  await page.route('**/api/users/*', (route) => {
    const id = Number(new URL(route.request().url()).pathname.split('/').pop());
    return json(route, 200, { user: { id, name: id === 9 ? 'Asha Rao' : id === 3 ? 'Meera Nair' : 'Ravi Kumar' } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/app/#/receipt/23`, { waitUntil: 'load' });
  return { page, ctx };
}

test('receipt has contribution and repayment details with confirming members', { skip }, async () => {
  const { page, ctx } = await open();
  try {
    await page.waitForSelector('#receipt-title');
    const text = await page.locator('#receipt-document').innerText();
    assert.match(text, /School fees/);
    assert.match(text, /Asha Rao/);
    assert.match(text, /Meera Nair/);
    assert.match(text, /UTR123456/);
    assert.match(text, /UTR654321/);
    assert.match(text, /Confirmed by Asha Rao/);
    assert.match(text, /Confirmed by Meera Nair/);
    assert.match(text, /Still owed to lenders/i);
    assert.equal(await page.locator('#receipt-print').count(), 1);
  } finally { await ctx.close(); }
});

test('a non-participant receives only the generic receipt-unavailable screen', { skip }, async () => {
  const { page, ctx } = await open({ status: 403, viewer: { ...user, id: 77 } });
  try {
    await page.waitForSelector('text=Receipt unavailable');
    const text = await page.locator('#receipt').innerText();
    assert.match(text, /only to people who took part/);
    assert.doesNotMatch(text, /School fees|UTR123456|Meera Nair|₹5,000/);
  } finally { await ctx.close(); }
});
