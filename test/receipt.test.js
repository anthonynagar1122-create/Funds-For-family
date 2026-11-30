'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/harness');
const { connect, startRequest, lend } = require('./helpers/lifecycle');

async function makeOpenRequest(ctx) {
  const ids = {};
  for (const name of ['ann', 'nat', 'lee', 'vee', 'wes', 'sam']) {
    ids[name] = (await ctx.call(name, 'GET', '/me')).body.user.id;
  }
  await ctx.repo.setVerifier(ids.vee, true);
  await ctx.repo.setVerifier(ids.wes, true);
  const id = await startRequest(ctx.call, 'ann', 'nat');
  await connect(ctx.call, 'lee', 'ann');
  await ctx.call('vee', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
  const last = await ctx.call('wes', 'POST', `/requests/${id}/verify`, { decision: 'approve' });
  assert.equal(last.body.request.status, 'open');
  return { ids, id };
}

test('receipt is available to borrower, trusted contact and contributor participants', async () => {
  const ctx = await setup();
  try {
    const { ids, id } = await makeOpenRequest(ctx);
    await lend(ctx.call, 'lee', 'ann', id, 150);
    for (const participant of ['ann', 'nat', 'lee']) {
      const r = await ctx.call(participant, 'GET', `/requests/${id}/receipt`);
      assert.equal(r.status, 200, `${participant}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.receipt.id, id);
      assert.equal(r.body.receipt.purpose, 'School fees for the second term at the local college');
      assert.equal(Object.hasOwn(r.body.receipt, 'payTo'), false, 'receipt does not expose payment-target UPI data');
      assert.equal(Object.hasOwn(r.body.receipt, 'verifications'), false, 'receipt omits private verifier notes');
    }
  } finally { await ctx.close(); }
});

test('a mutual-circle viewer who is not a transaction participant cannot access a receipt', async () => {
  const ctx = await setup();
  try {
    const { ids, id } = await makeOpenRequest(ctx);
    await connect(ctx.call, 'sam', 'ann');
    const detail = await ctx.call('sam', 'GET', `/requests/${id}`);
    assert.equal(detail.status, 200, 'the member can see the request through a mutual connection');
    const receipt = await ctx.call('sam', 'GET', `/requests/${id}/receipt`);
    assert.equal(receipt.status, 403);
    assert.match(receipt.body.error, /only to people who took part/i);
  } finally { await ctx.close(); }
});

test('receipt remains unavailable without a signed-in member', async () => {
  const ctx = await setup();
  try {
    const { id } = await makeOpenRequest(ctx);
    const r = await ctx.call(null, 'GET', `/requests/${id}/receipt`);
    assert.equal(r.status, 401);
  } finally { await ctx.close(); }
});
