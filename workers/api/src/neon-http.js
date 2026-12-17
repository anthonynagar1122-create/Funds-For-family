// A tiny client for Neon's HTTP SQL endpoint, the same protocol @neondatabase/serverless uses
// for its neon() function. It keeps the Worker small enough to upload directly.
// sql`select ... ${value}` runs one statement; sql.transaction([...], { isolationLevel }) runs a batch
// in one transaction. Values are always sent as parameters, never pasted into the SQL text.

const ARRAY_OF = { 1000: 16, 1005: 21, 1007: 23, 1016: 20, 1009: 25, 1015: 1043 };

function parseValue(text, typeId) {
  if (text === null) return null;
  switch (typeId) {
    case 16: return text === 't';
    case 21: case 23: case 26: return Number(text);
    case 700: case 701: return Number(text);
    case 114: case 3802: return JSON.parse(text);
    default:
      if (ARRAY_OF[typeId]) return parseArray(text, ARRAY_OF[typeId]);
      return text; // int8, numeric, text, date and timestamps stay strings
  }
}

function parseArray(text, elementType) {
  const inner = text.slice(1, -1);
  if (!inner) return [];
  const out = [];
  let cur = '';
  let quoted = false;
  let wasQuoted = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quoted) {
      if (ch === '\\') { cur += inner[++i]; continue; }
      if (ch === '"') { quoted = false; continue; }
      cur += ch;
    } else if (ch === '"') { quoted = true; wasQuoted = true; }
    else if (ch === ',') { out.push(!wasQuoted && cur === 'NULL' ? null : parseValue(cur, elementType)); cur = ''; wasQuoted = false; }
    else cur += ch;
  }
  out.push(!wasQuoted && cur === 'NULL' ? null : parseValue(cur, elementType));
  return out;
}

export function serialize(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return `{${value.map((v) => (v === null || v === undefined ? 'NULL' : `"${String(serialize(v)).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)).join(',')}}`;
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function toRows(result) {
  const fields = result.fields ?? [];
  return (result.rows ?? []).map((row) => {
    const obj = {};
    fields.forEach((f, i) => { obj[f.name] = parseValue(row[i], f.dataTypeID); });
    return obj;
  });
}

export class NeonError extends Error {
  constructor(body, status) {
    super(body?.message || `Database error (${status})`);
    this.code = body?.code;
    this.constraint = body?.constraint;
  }
}

export function neon(connectionString, { fetchImpl = (...a) => fetch(...a) } = {}) {
  const url = new URL(connectionString);
  const endpoint = `https://${url.hostname.replace(/^[^.]+\./, 'api.')}/sql`;

  async function post(body, extraHeaders = {}) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Neon-Connection-String': connectionString,
        'Neon-Raw-Text-Output': 'true',
        'Neon-Array-Mode': 'true',
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new NeonError(data, res.status);
    return data;
  }

  function sql(strings, ...values) {
    let query = strings[0];
    for (let i = 0; i < values.length; i += 1) query += `$${i + 1}${strings[i + 1]}`;
    const q = { query, params: values.map(serialize) };
    q.then = (resolve, reject) => post(q).then(toRows).then(resolve, reject);
    return q;
  }

  sql.transaction = async (queries, { isolationLevel = 'ReadCommitted' } = {}) => {
    const data = await post(
      { queries: queries.map((q) => ({ query: q.query, params: q.params })) },
      { 'Neon-Batch-Isolation-Level': isolationLevel, 'Neon-Batch-Read-Only': 'false' },
    );
    return (data.results ?? []).map(toRows);
  };

  return sql;
}
