import test from 'node:test';
import assert from 'node:assert/strict';
import { neon, serialize } from './neon-http.js';

test('serialises arrays, dates, objects and nulls for Postgres', () => {
  assert.equal(serialize([1, 2]), '{"1","2"}');
  assert.equal(serialize(['a"b', null]), '{"a\\"b",NULL}');
  assert.equal(serialize({ a: 1 }), '{"a":1}');
  assert.equal(serialize(null), null);
  assert.equal(serialize(true), 'true');
});

test('sends parameters separately and parses typed rows', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, body: JSON.parse(init.body), headers: init.headers };
    return new Response(JSON.stringify({
      fields: [{ name: 'id', dataTypeID: 20 }, { name: 'n', dataTypeID: 23 }, { name: 'ok', dataTypeID: 16 }, { name: 'j', dataTypeID: 3802 }, { name: 'd', dataTypeID: 1082 }, { name: 'arr', dataTypeID: 1016 }],
      rows: [['7', '42', 't', '{"x":1}', '2027-01-20', '{1,2}']],
    }), { status: 200 });
  };
  const sql = neon('postgresql://u:p@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb', { fetchImpl });
  const rows = await sql`select ${5} as x where name = ${"O'Brien"}`;
  assert.equal(sent.url, 'https://api.ap-southeast-1.aws.neon.tech/sql');
  assert.deepEqual(sent.body, { query: 'select $1 as x where name = $2', params: ['5', "O'Brien"] });
  assert.deepEqual(rows, [{ id: '7', n: 42, ok: true, j: { x: 1 }, d: '2027-01-20', arr: ['1', '2'] }]);
});

test('transactions send one batch with the isolation level', async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = { body: JSON.parse(init.body), headers: init.headers }; return new Response(JSON.stringify({ results: [{ fields: [], rows: [] }, { fields: [{ name: 'a', dataTypeID: 23 }], rows: [['1']] }] })); };
  const sql = neon('postgresql://u:p@ep-x.neon.tech/db', { fetchImpl });
  const out = await sql.transaction([sql`update t set a = ${1}`, sql`select 1 as a`], { isolationLevel: 'Serializable' });
  assert.equal(sent.headers['Neon-Batch-Isolation-Level'], 'Serializable');
  assert.equal(sent.body.queries.length, 2);
  assert.deepEqual(out, [[], [{ a: 1 }]]);
});

test('errors carry the Postgres code', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: 'duplicate key value violates unique constraint "x"', code: '23505' }), { status: 400 });
  const sql = neon('postgresql://u:p@ep-x.neon.tech/db', { fetchImpl });
  await assert.rejects(async () => { await sql`insert into t values (1)`; }, (e) => e.code === '23505' && /duplicate/.test(e.message));
});
