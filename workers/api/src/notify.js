// Alerts (D-11): every alert is saved in the app, then sent by email and as a phone notification.
// Phone notifications carry no content (no encryption needed); the phone shows a fixed line
// and opens the app, where the member reads the alert after signing in.

const PUSH_TTL_SECONDS = 86400;

export async function notify(sql, { userId, kind, requestId = null, body, dedupeKey = null }) {
  const rows = await sql`
    insert into ff.notifications (user_id, kind, request_id, body, dedupe_key)
    values (${userId}, ${kind}, ${requestId}, ${body.slice(0, 300)}, ${dedupeKey})
    on conflict (dedupe_key) do nothing
    returning id`;
  return rows[0]?.id ?? null;
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The Worker makes its own phone-alert key pair once and keeps it in ff.app_settings. */
export async function vapidKeys(sql) {
  const existing = await sql`select value from ff.app_settings where key = 'vapid'`;
  if (existing[0]) return existing[0].value;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const value = {
    publicKey: b64url(await crypto.subtle.exportKey('raw', pair.publicKey)),
    privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
  await sql`insert into ff.app_settings (key, value) values ('vapid', ${JSON.stringify(value)}::jsonb) on conflict (key) do nothing`;
  const saved = await sql`select value from ff.app_settings where key = 'vapid'`;
  return saved[0].value;
}

async function vapidHeader(endpoint, keys, subject) {
  const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })}`;
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${keys.publicKey}`;
}

async function sendPush(sql, env, userId) {
  const subs = await sql`select id, endpoint from ff.push_subscriptions where user_id = ${userId}`;
  if (!subs.length) return false;
  const keys = await vapidKeys(sql);
  let sent = false;
  for (const s of subs) {
    try {
      const res = await fetch(s.endpoint, {
        method: 'POST',
        headers: { TTL: String(PUSH_TTL_SECONDS), Urgency: 'normal', Authorization: await vapidHeader(s.endpoint, keys, env.VAPID_SUBJECT || env.APP_URL) },
      });
      if (res.status === 404 || res.status === 410) await sql`delete from ff.push_subscriptions where id = ${s.id}`;
      else if (res.ok) sent = true;
    } catch {
      // A failed push is retried with the next alert; the alert stays in the app.
    }
  }
  return sent;
}

async function sendEmail(env, to, body) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return false;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [to],
      subject: 'Funds For Family: something needs you',
      text: `${body}\n\nOpen Funds For Family: ${env.APP_URL}/app/\n\nYou get these emails because you are a member of a Funds For Family circle.`,
    }),
  });
  return res.ok;
}

/** Send email and phone alerts for recent alerts that have not gone out yet. Safe to run often. */
export async function deliverPending(sql, env, limit = 25) {
  const rows = await sql`
    select n.id, n.user_id, n.body, n.emailed_at, n.pushed_at, u.email, u.blocked_at
    from ff.notifications n join ff.users u on u.id = n.user_id
    where (n.emailed_at is null or n.pushed_at is null) and n.created_at > now() - interval '2 days'
    order by n.created_at limit ${limit}`;
  const pushedUsers = new Set();
  for (const n of rows) {
    if (n.blocked_at) {
      await sql`update ff.notifications set emailed_at = coalesce(emailed_at, now()), pushed_at = coalesce(pushed_at, now()) where id = ${n.id}`;
      continue;
    }
    if (!n.emailed_at) {
      const ok = await sendEmail(env, n.email, n.body).catch(() => false);
      if (ok || !env.RESEND_API_KEY) await sql`update ff.notifications set emailed_at = now() where id = ${n.id}`;
    }
    if (!n.pushed_at) {
      // One phone alert per member per run is enough; it opens the app with every alert listed.
      if (!pushedUsers.has(n.user_id)) {
        pushedUsers.add(n.user_id);
        await sendPush(sql, env, n.user_id).catch(() => false);
      }
      await sql`update ff.notifications set pushed_at = now() where id = ${n.id}`;
    }
  }
  return rows.length;
}
