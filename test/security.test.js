'use strict';
// Security sweep, grouped by category: input and injection, auth and access, secrets, configuration and hygiene.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup } = require('./helpers/harness');
const { startRequest } = require('./helpers/lifecycle');

const ROOT = path.join(__dirname, '..');


const validRequest = (nomineeId, extra = {}) => ({
  amount: 500,
  purpose: 'School fees for the second term at the local college',
  repaymentDate: '2027-02-01',
  category: 'education',
  trustedContactId: nomineeId,
  ...extra,
});

// ---------- Input validation and injection ----------

test('input: a purpose longer than 2000 characters is rejected', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const nat = (await s.call('nat', 'GET', '/me')).body.user;
    const r = await s.call('ann', 'POST', '/requests', validRequest(nat.id, { purpose: 'x'.repeat(2001) }));
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'purpose');
  } finally { await s.close(); }
});

test('input: an amount above the storage ceiling is rejected (integer cents column)', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const nat = (await s.call('nat', 'GET', '/me')).body.user;
    const r = await s.call('ann', 'POST', '/requests', validRequest(nat.id, { amount: 1e12 }));
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'amount');
  } finally { await s.close(); }
});

test('input: malformed JSON returns 400, not a server error', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const r = await s.call('ann', 'POST', '/requests', null, '{"amount": ');
    assert.equal(r.status, 400, `got ${r.status}`);
  } finally { await s.close(); }
});

test('input: an oversized JSON body is refused with 413', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const big = JSON.stringify({ purpose: 'x'.repeat(40000) });
    const r = await s.call('ann', 'POST', '/requests', null, big);
    assert.equal(r.status, 413, `got ${r.status}`);
  } finally { await s.close(); }
});

test('injection: a member name containing HTML is escaped in invitation email', async () => {
  const s = await setup();
  try {
    await s.call('<img src=x onerror=alert(1)>', 'GET', '/me');
    await s.call('<img src=x onerror=alert(1)>', 'POST', '/invites', { email: 'friend@example.com' });
    const html = s.sent[0].html;
    assert.doesNotMatch(html, /<img/, 'no raw tag in the email');
    assert.match(html, /&lt;img/);
  } finally { await s.close(); }
});

test('injection: a verifier note is stored and returned as data, not markup', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const nat = (await s.call('nat', 'GET', '/me')).body.user;
    const vee = (await s.call('vee', 'GET', '/me')).body.user;
    const wes = (await s.call('wes', 'GET', '/me')).body.user;
    await s.repo.setVerifier(vee.id, true);
    await s.repo.setVerifier(wes.id, true);
    const id = await startRequest(s.call, 'ann', 'nat');
    const note = '<script>alert(1)</script>';
    const r = await s.call('vee', 'POST', `/requests/${id}/verify`, { decision: 'approve', note });
    assert.equal(r.status, 200);
    assert.equal(r.body.request.verifications[0].note, note, 'returned as plain text for the client to escape');
  } finally { await s.close(); }
});

test('input: a non-numeric request id returns 404, not a crash', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const r = await s.call('ann', 'GET', '/requests/1%20OR%201=1');
    assert.equal(r.status, 404);
  } finally { await s.close(); }
});

// ---------- Authentication and access control ----------

test('auth: every protected endpoint refuses an anonymous caller', async () => {
  const s = await setup();
  try {
    const routes = [
      ['GET', '/me'], ['GET', '/users?q=ab'], ['GET', '/connections'], ['GET', '/feed'],
      ['POST', '/requests'], ['GET', '/requests/1'], ['POST', '/requests/1/verify'],
      ['POST', '/requests/1/contributions'], ['POST', '/contributions/1/confirm'],
      ['POST', '/contributions/1/not-received'], ['PATCH', '/contributions/1'], ['DELETE', '/contributions/1'], ['POST', '/requests/1/repayments'],
      ['POST', '/follows'], ['POST', '/invites'],
    ];
    for (const [m, p] of routes) {
      const r = await s.call(null, m, p, {});
      assert.equal(r.status, 401, `${m} ${p} returned ${r.status}`);
    }
  } finally { await s.close(); }
});

test('access: the borrower cannot verify their own request', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const nat = (await s.call('nat', 'GET', '/me')).body.user;
    const ann = (await s.call('ann', 'GET', '/me')).body.user;
    await s.repo.setVerifier(ann.id, true);
    const id = await startRequest(s.call, 'ann', 'nat');
    const r = await s.call('ann', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
    assert.equal(r.status, 403);
  } finally { await s.close(); }
});

test('access: a stranger cannot record a repayment on someone else\'s loan', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const nat = (await s.call('nat', 'GET', '/me')).body.user;
    const id = await startRequest(s.call, 'ann', 'nat');
    const r = await s.call('zed', 'POST', `/requests/${id}/repayments`, { amount: 10 });
    assert.equal(r.status, 404, 'a request you cannot see reads as missing');
  } finally { await s.close(); }
});

test('access: member search does not expose email addresses to other members', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    await s.call('ben', 'GET', '/me');
    const r = await s.call('ann', 'GET', '/users?q=ben');
    assert.equal(r.status, 200);
    for (const u of r.body.users) assert.equal(u.email, undefined, 'email hidden from other members');
  } finally { await s.close(); }
});

test('access: a member profile lookup does not expose another member\'s email', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    const ben = (await s.call('ben', 'GET', '/me')).body.user;
    const r = await s.call('ann', 'GET', `/users/${ben.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.user.email, undefined);
  } finally { await s.close(); }
});

test('access: a member sees their own email on their own profile', async () => {
  const s = await setup();
  try {
    const me = await s.call('ann', 'GET', '/me');
    assert.equal(me.body.user.email, 'ann@example.com');
  } finally { await s.close(); }
});

// ---------- Secrets and tokens ----------

test('secrets: no live keys or tokens are committed to the repository', () => {
  const skipDirs = new Set(['node_modules', '.git', 'data']);
  const patterns = [
    /sk_live_[A-Za-z0-9]{8,}/,
    /sk_test_[A-Za-z0-9]{8,}/,
    /re_[A-Za-z0-9]{20,}/,
    /eyJhbGciOi[A-Za-z0-9_-]{20,}/,
    /SUPABASE_SERVICE_ROLE_KEY=[^\s'"]{8,}/,
  ];
  const hits = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      if (skipDirs.has(name)) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.(js|html|css|json|md|yml|yaml|txt|example)$/.test(name) || name.startsWith('.env')) {
        const text = fs.readFileSync(full, 'utf8');
        for (const p of patterns) if (p.test(text)) hits.push(full);
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(hits, []);
});

test('secrets: environment files are git-ignored', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /^\.env$/m);
});

test('secrets: the only Clerk key the browser receives is the publishable key', () => {
  const services = fs.readFileSync(path.join(ROOT, 'src', 'services.js'), 'utf8');
  assert.match(services, /clerkPublishableKey:\s*env\.CLERK_PUBLISHABLE_KEY/);
  assert.match(services, /firebaseConfig:\s*config\.firebaseWebConfig\(env\)/);
  assert.doesNotMatch(services.match(/root\.get\('\/api\/config'[\s\S]*?\n  \}\);/)[0], /CLERK_SECRET_KEY|SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY/);
});

// ---------- Configuration and hygiene ----------

test('hygiene: the framework fingerprint header is off', async () => {
  const s = await setup();
  try {
    const r = await fetch(`http://127.0.0.1:${s.port}/api/health`);
    assert.equal(r.headers.get('x-powered-by'), null);
  } finally { await s.close(); }
});

test('hygiene: a server failure returns a generic message and no stack trace', async () => {
  const s = await setup();
  try {
    await s.call('ann', 'GET', '/me');
    s.repo.listRequestsByBorrowers = async () => { throw new Error('db secret detail: connection string leaked'); };
    const r = await s.call('ann', 'GET', '/feed');
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'Something went wrong');
    assert.doesNotMatch(r.text, /connection string|stack|at /i);
  } finally { await s.close(); }
});

test('hygiene: public folder contains no environment, git or source files', () => {
  const pub = fs.readdirSync(path.join(ROOT, 'public'));
  for (const name of pub) assert.doesNotMatch(name, /^\.env|^\.git|\.(js\.map|ts)$/);
});

test('headers: HSTS and clickjacking protection on every page; CSP on the landing page', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const collect = (sources) => Object.fromEntries(cfg.headers
    .filter((h) => sources.includes(h.source))
    .flatMap((h) => h.headers.map((x) => [x.key, x.value])));
  const site = collect(['/(.*)']);
  assert.match(site['Strict-Transport-Security'] || '', /max-age=\d{7,}/);
  assert.match(site['Strict-Transport-Security'] || '', /includeSubDomains/);
  assert.equal(site['X-Frame-Options'], 'DENY');
  const landing = collect(['/']);
  assert.match(landing['Content-Security-Policy'] || '', /default-src 'self'/);
  assert.match(landing['Content-Security-Policy'] || '', /frame-ancestors 'none'/);
  assert.match(landing['Content-Security-Policy'] || '', /object-src 'none'/);
});

test('access: contribution routes check role (403) and visibility (404)', async () => {
  const { connect, startRequest, idOf } = require('./helpers/lifecycle');
  const s = await setup();
  try {
    for (const n of ['ann', 'nat', 'vee', 'wes', 'bea', 'cal', 'zed']) await s.call(n, 'GET', '/me');
    await s.repo.setVerifier(await idOf(s.call, 'vee'), true);
    await s.repo.setVerifier(await idOf(s.call, 'wes'), true);
    const id = await startRequest(s.call, 'ann', 'nat', { amount: 1000 });
    await s.call('vee', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
    await s.call('wes', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
    await connect(s.call, 'ann', 'bea');
    await connect(s.call, 'ann', 'cal');
    const sent = await s.call('bea', 'POST', `/requests/${id}/contributions`, { amount: 300 });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const cid = sent.body.contribution.id;
    const other = (await s.call('cal', 'POST', `/requests/${id}/contributions`, { amount: 100 })).body.contribution.id;

    assert.equal((await s.call('bea', 'POST', `/contributions/${cid}/confirm`)).status, 403, 'the lender cannot confirm their own');
    assert.equal((await s.call('nat', 'POST', `/contributions/${cid}/confirm`)).status, 403, 'the trusted contact is not the borrower');
    assert.equal((await s.call('cal', 'POST', `/contributions/${cid}/not-received`)).status, 403);
    assert.equal((await s.call('cal', 'PATCH', `/contributions/${cid}`, { amount: 100 })).status, 403, 'another lender cannot edit');
    assert.equal((await s.call('cal', 'DELETE', `/contributions/${cid}`)).status, 403);
    assert.equal((await s.call('ann', 'DELETE', `/contributions/${cid}`)).status, 403, 'the borrower cannot delete a lender entry');

    assert.equal((await s.call('zed', 'POST', `/contributions/${cid}/confirm`)).status, 404, 'a stranger sees nothing');
    assert.equal((await s.call('zed', 'PATCH', `/contributions/${cid}`, { amount: 100 })).status, 404);
    assert.equal((await s.call('zed', 'DELETE', `/contributions/${cid}`)).status, 404);
    assert.equal((await s.call('ann', 'POST', '/contributions/9999/confirm')).status, 404);
    assert.equal((await s.call('ann', 'POST', '/contributions/abc/confirm')).status, 404);
    assert.equal(other > 0, true);
    assert.equal((await s.repo.getContribution(cid)).status, 'sent', 'nothing changed');
  } finally { await s.close(); }
});

test('access: B cannot confirm A\'s repayment, and a stranger cannot touch it (IDOR)', async () => {
  const s = await setup();
  try {
    for (const n of ['ann', 'nat', 'vee', 'wes', 'bea', 'cal', 'zed']) await s.call(n, 'GET', '/me');
    await s.repo.setVerifier((await s.call('vee', 'GET', '/me')).body.user.id, true);
    await s.repo.setVerifier((await s.call('wes', 'GET', '/me')).body.user.id, true);
    const id = await startRequest(s.call, 'ann', 'nat', { amount: 1000 });
    await s.call('vee', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
    await s.call('wes', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
    const { connect, lend } = require('./helpers/lifecycle');
    await connect(s.call, 'ann', 'bea');
    await connect(s.call, 'ann', 'cal');
    await lend(s.call, 'bea', 'ann', id, 600);
    await lend(s.call, 'cal', 'ann', id, 400);
    const bea = (await s.call('bea', 'GET', '/me')).body.user.id;
    const rep = await s.call('ann', 'POST', `/requests/${id}/repayments`, { lenderId: bea, amount: 100 });
    assert.equal(rep.status, 201, JSON.stringify(rep.body));
    const rid = rep.body.repayment.id;
    assert.equal((await s.call('cal', 'POST', `/repayments/${rid}/confirm`)).status, 403, 'another lender');
    assert.equal((await s.call('cal', 'POST', `/repayments/${rid}/not-received`)).status, 403);
    assert.equal((await s.call('nat', 'POST', `/repayments/${rid}/confirm`)).status, 403, 'the payer cannot confirm their own');
    assert.equal((await s.call('cal', 'DELETE', `/repayments/${rid}`)).status, 403);
    assert.equal((await s.call('zed', 'POST', `/repayments/${rid}/confirm`)).status, 404, 'invisible request');
    assert.equal((await s.repo.getRepayment(rid)).status, 'sent');
  } finally { await s.close(); }
});
