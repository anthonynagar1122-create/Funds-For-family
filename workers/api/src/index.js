// Funds For Family API on Cloudflare Workers, backed by Neon. Sign-in is Firebase (Google or email).
// The app records loans between family members; money moves directly between them by UPI (D-6).
import { neon } from '@neondatabase/serverless';
import { ApiError, json, corsHeaders, readJson, onlyKeys, idParam, text } from './http.js';
import { verifyIdToken, bearer, sha256Hex, randomToken } from './auth.js';
import { notify, deliverPending, vapidKeys } from './notify.js';
import { runDailyJobs } from './jobs.js';
import {
  validateRequest, buildSchedule, shiftSchedule, fundingTotals, checkContribution, owedByLender, checkRepayment,
  repaymentStatus, upiLink, formatInr, todayIst, hoursSince, isIsoDate, dayNumber, addMonths, UPI_RE, UTR_RE,
  CONTACT_TIMEOUT_HOURS, MAX_MONTHS,
} from './rules.js';

const INVITE_DAYS = 7;

/** A Postgres date as 'YYYY-MM-DD', whether the driver returns a string or a Date. */
function isoDay(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}
const ACTIVE = ['awaiting_contact', 'open', 'funded'];

function db(env) {
  if (!env.DATABASE_URL) throw new ApiError(503, 'database_unavailable', 'The app database is not connected yet.');
  return neon(env.DATABASE_URL);
}

async function limit(env, binding, key) {
  const limiter = env[binding];
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw new ApiError(429, 'slow_down', 'Too many requests. Wait a minute and try again.');
}

async function audit(sql, actorId, action, entity, entityId, detail = {}) {
  await sql`insert into ff.audit_events (actor_id, action, entity, entity_id, detail)
            values (${actorId}, ${action}, ${entity}, ${entityId}, ${JSON.stringify(detail)}::jsonb)`;
}

async function signedIn(request, env, sql) {
  const identity = await verifyIdToken(bearer(request), env.FIREBASE_PROJECT_ID);
  const rows = await sql`select * from ff.users where firebase_uid = ${identity.uid}`;
  const user = rows[0];
  if (!user) throw new ApiError(403, 'not_joined', 'Open the invite link a family member sent you to join.');
  if (user.blocked_at) throw new ApiError(403, 'blocked', 'Your account is paused. Contact the person who invited you.');
  return { ...user, identity };
}

function publicUser(u) {
  return { id: u.id, name: u.name };
}

async function circleIdsOf(sql, userId) {
  const rows = await sql`select circle_id from ff.circle_members where user_id = ${userId}`;
  return rows.map((r) => Number(r.circle_id));
}

async function shareCircle(sql, a, b) {
  const rows = await sql`select 1 from ff.circle_members x join ff.circle_members y on y.circle_id = x.circle_id
                         where x.user_id = ${a} and y.user_id = ${b} limit 1`;
  return rows.length > 0;
}

// ---------- Session and profile ----------

async function startSession(request, env, sql) {
  const identity = await verifyIdToken(bearer(request), env.FIREBASE_PROJECT_ID);
  await limit(env, 'AUTH_RATE_LIMITER', identity.uid);
  const body = await readJson(request);
  onlyKeys(body, ['inviteToken']);
  const existing = await sql`select * from ff.users where firebase_uid = ${identity.uid}`;
  let user = existing[0];
  let joinedCircle = null;

  let invite = null;
  if (typeof body.inviteToken === 'string' && body.inviteToken.length >= 16 && body.inviteToken.length <= 64) {
    const hash = await sha256Hex(body.inviteToken);
    const rows = await sql`select i.*, c.name as circle_name from ff.invites i join ff.circles c on c.id = i.circle_id
                           where i.token_hash = ${hash} and i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses`;
    invite = rows[0] ?? null;
    if (!invite) throw new ApiError(410, 'invite_invalid', 'This invite link has expired or was used up. Ask for a new one.');
  }

  if (!user) {
    const isOwner = Boolean(env.OWNER_EMAIL) && identity.email === String(env.OWNER_EMAIL).toLowerCase();
    if (!invite && !isOwner) throw new ApiError(403, 'invite_required', 'Funds For Family is invite only. Open the invite link a family member sent you.');
    const taken = await sql`select 1 from ff.users where email = ${identity.email}`;
    if (taken.length) throw new ApiError(409, 'email_in_use', 'This email already has an account. Sign in the way you did before.');
    const created = await sql`insert into ff.users (firebase_uid, email, name, is_owner)
                              values (${identity.uid}, ${identity.email}, ${identity.name}, ${isOwner}) returning *`;
    user = created[0];
    await audit(sql, user.id, 'joined', 'user', user.id, { via: invite ? 'invite' : 'owner' });
  }
  if (user.blocked_at) throw new ApiError(403, 'blocked', 'Your account is paused. Contact the person who invited you.');

  if (invite) {
    const added = await sql`insert into ff.circle_members (circle_id, user_id) values (${invite.circle_id}, ${user.id})
                            on conflict do nothing returning circle_id`;
    if (added.length) {
      await sql`update ff.invites set uses = uses + 1 where id = ${invite.id}`;
      joinedCircle = { id: Number(invite.circle_id), name: invite.circle_name };
      const members = await sql`select user_id from ff.circle_members where circle_id = ${invite.circle_id} and user_id <> ${user.id}`;
      for (const m of members) {
        await notify(sql, { userId: m.user_id, kind: 'member_joined', body: `${user.name} joined ${invite.circle_name}.` });
      }
    }
  }
  return { user: meView(user), joinedCircle };
}

function meView(u) {
  return { id: u.id, name: u.name, email: u.email, upiId: u.upi_id, isOwner: u.is_owner, acceptedTerms: Boolean(u.accepted_terms_at) };
}

async function updateMe(request, sql, me) {
  const body = await readJson(request);
  onlyKeys(body, ['name', 'upiId', 'acceptTerms']);
  const name = body.name === undefined ? me.name : text(body.name, 'Name', 1, 100);
  let upi = me.upi_id;
  if (body.upiId !== undefined) {
    upi = body.upiId === null || body.upiId === '' ? null : String(body.upiId).trim();
    if (upi && !UPI_RE.test(upi)) throw new ApiError(400, 'invalid_upi', 'Enter a UPI ID like name@bank.', { upiId: true });
  }
  const accept = body.acceptTerms === true;
  const rows = await sql`update ff.users set name = ${name}, upi_id = ${upi},
                         accepted_terms_at = case when ${accept} then coalesce(accepted_terms_at, now()) else accepted_terms_at end
                         where id = ${me.id} returning *`;
  return { user: meView(rows[0]) };
}

// ---------- Circles and invites (D-2, D-3) ----------

async function listCircles(sql, me) {
  const rows = await sql`
    select c.id, c.name, m.role,
      (select count(*) from ff.circle_members x where x.circle_id = c.id)::int as member_count,
      (select count(*) from ff.request_circles rc join ff.requests r on r.id = rc.request_id
        where rc.circle_id = c.id and r.status = 'open' and r.borrower_id <> ${me.id})::int as open_requests
    from ff.circles c join ff.circle_members m on m.circle_id = c.id and m.user_id = ${me.id}
    order by c.name`;
  return { circles: rows.map((r) => ({ id: Number(r.id), name: r.name, role: r.role, memberCount: r.member_count, openRequests: r.open_requests })) };
}

async function createCircle(request, sql, me, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const body = await readJson(request);
  onlyKeys(body, ['name']);
  const name = text(body.name, 'Circle name', 2, 60);
  const count = await sql`select count(*)::int as n from ff.circles where created_by = ${me.id}`;
  if (count[0].n >= 5) throw new ApiError(400, 'too_many_circles', 'You can create up to 5 circles.');
  const rows = await sql`with c as (insert into ff.circles (name, created_by) values (${name}, ${me.id}) returning id)
        insert into ff.circle_members (circle_id, user_id, role) select id, ${me.id}, 'admin' from c returning circle_id`;
  return { circle: { id: Number(rows[0].circle_id), name } };
}

async function getCircle(sql, me, circleId) {
  const membership = await sql`select role from ff.circle_members where circle_id = ${circleId} and user_id = ${me.id}`;
  if (!membership.length) throw new ApiError(404, 'not_found', 'Circle not found.');
  const [circle] = await sql`select id, name from ff.circles where id = ${circleId}`;
  const members = await sql`select u.id, u.name, m.role from ff.circle_members m join ff.users u on u.id = m.user_id
                            where m.circle_id = ${circleId} and u.blocked_at is null order by u.name`;
  const requests = await sql`
    select r.id, r.amount_paise, r.purpose, r.final_due_date, r.plan, r.instalments, r.borrower_id, b.name as borrower_name,
      coalesce((select sum(c.amount_paise) from ff.contributions c where c.request_id = r.id and c.status in ('sent','confirmed')), 0)::int as committed
    from ff.request_circles rc join ff.requests r on r.id = rc.request_id join ff.users b on b.id = r.borrower_id
    where rc.circle_id = ${circleId} and r.status = 'open' order by r.created_at desc`;
  return {
    circle: { id: Number(circle.id), name: circle.name, myRole: membership[0].role },
    members: members.map((m) => ({ id: Number(m.id), name: m.name, role: m.role })),
    openRequests: requests.map((r) => ({
      id: Number(r.id), amountPaise: r.amount_paise, purpose: r.purpose, finalDueDate: isoDay(r.final_due_date),
      plan: r.plan, instalments: r.instalments, borrower: { id: Number(r.borrower_id), name: r.borrower_name },
      stillNeededPaise: Math.max(0, r.amount_paise - r.committed), mine: Number(r.borrower_id) === Number(me.id),
    })),
  };
}

async function createInvite(sql, me, circleId, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const membership = await sql`select 1 from ff.circle_members where circle_id = ${circleId} and user_id = ${me.id}`;
  if (!membership.length) throw new ApiError(404, 'not_found', 'Circle not found.');
  const recent = await sql`select count(*)::int as n from ff.invites where created_by = ${me.id} and created_at > now() - interval '1 day'`;
  if (recent[0].n >= 20) throw new ApiError(429, 'too_many_invites', 'You have made 20 invite links today. Try again tomorrow.');
  const token = randomToken(24);
  await sql`insert into ff.invites (circle_id, token_hash, created_by, expires_at)
            values (${circleId}, ${await sha256Hex(token)}, ${me.id}, now() + make_interval(days => ${INVITE_DAYS}))`;
  return { token, expiresInDays: INVITE_DAYS, maxUses: 10 };
}

async function leaveCircle(sql, me, circleId) {
  const active = await sql`
    select 1 from ff.request_circles rc join ff.requests r on r.id = rc.request_id
    where rc.circle_id = ${circleId} and r.status in ('awaiting_contact','open','funded')
      and (r.borrower_id = ${me.id} or r.trusted_contact_id = ${me.id}) limit 1`;
  if (active.length) throw new ApiError(409, 'active_request', 'You have an active request in this circle. Finish it before leaving.');
  await sql`delete from ff.circle_members where circle_id = ${circleId} and user_id = ${me.id}`;
  return { ok: true };
}

// ---------- Requests (D-1, D-4, D-5, D-8) ----------

async function createRequest(request, sql, me, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const body = await readJson(request);
  onlyKeys(body, ['amountPaise', 'purpose', 'plan', 'instalments', 'firstDueDate', 'trustedContactId', 'circleIds']);
  const { errors, value } = validateRequest(body);
  if (Object.keys(errors).length) throw new ApiError(400, 'invalid_request', Object.values(errors)[0], errors);
  if (!me.upi_id) throw new ApiError(400, 'upi_required', 'Add your UPI ID on Profile first, so lenders can pay you.', { upiId: true });
  if (!me.accepted_terms_at) throw new ApiError(400, 'terms_required', 'Accept the terms on Profile first.');
  const mine = await circleIdsOf(sql, me.id);
  if (!value.circleIds.every((c) => mine.includes(c))) throw new ApiError(400, 'invalid_request', 'You can only ask circles you belong to.', { circleIds: true });
  if (value.trustedContactId === Number(me.id)) throw new ApiError(400, 'invalid_request', 'Choose someone else as your trusted contact.', { trustedContactId: true });
  const contactOk = await sql`select 1 from ff.circle_members m join ff.users u on u.id = m.user_id
                              where m.user_id = ${value.trustedContactId} and u.blocked_at is null and m.circle_id = any(${value.circleIds}) limit 1`;
  if (!contactOk.length) throw new ApiError(400, 'invalid_request', 'Your trusted contact must be in one of the circles you ask.', { trustedContactId: true });
  const active = await sql`select 1 from ff.requests where borrower_id = ${me.id} and status = any(${ACTIVE}) limit 1`;
  if (active.length) throw new ApiError(409, 'one_active', 'You already have an active request. Finish it before asking again.');
  let created;
  try {
    const rows = await sql`
      with r as (
        insert into ff.requests (borrower_id, trusted_contact_id, amount_paise, purpose, plan, instalments, first_due_date, final_due_date)
        values (${me.id}, ${value.trustedContactId}, ${value.amountPaise}, ${value.purpose}, ${value.plan}, ${value.instalments},
                ${value.firstDueDate}, ${value.finalDueDate}) returning id),
      rc as (insert into ff.request_circles (request_id, circle_id) select r.id, unnest(${value.circleIds}::bigint[]) from r)
      select id from r`;
    created = rows[0];
  } catch (error) {
    if (String(error?.message ?? '').includes('requests_one_active_per_borrower')) throw new ApiError(409, 'one_active', 'You already have an active request.');
    throw error;
  }
  const id = Number(created.id);
  await notify(sql, {
    userId: value.trustedContactId, kind: 'contact_asked', requestId: id,
    body: `${me.name} named you as trusted contact for a ${formatInr(value.amountPaise)} request. Check what it is for and confirm it.`,
  });
  await audit(sql, me.id, 'request_created', 'request', id, { amountPaise: value.amountPaise });
  return { request: { id } };
}

async function loadRequest(sql, me, id) {
  const rows = await sql`
    select r.*, b.name as borrower_name, b.upi_id as borrower_upi, t.name as contact_name,
      exists(select 1 from ff.contributions c where c.request_id = r.id and c.lender_id = ${me.id}) as is_lender,
      exists(select 1 from ff.request_circles rc join ff.circle_members m on m.circle_id = rc.circle_id
             where rc.request_id = r.id and m.user_id = ${me.id}) as in_circle
    from ff.requests r join ff.users b on b.id = r.borrower_id join ff.users t on t.id = r.trusted_contact_id
    where r.id = ${id}`;
  const r = rows[0];
  if (!r) throw new ApiError(404, 'not_found', 'Request not found.');
  const role = {
    borrower: Number(r.borrower_id) === Number(me.id),
    contact: Number(r.trusted_contact_id) === Number(me.id),
    lender: r.is_lender,
    circle: r.in_circle && !['awaiting_contact', 'declined'].includes(r.status),
  };
  if (!role.borrower && !role.contact && !role.lender && !role.circle) throw new ApiError(404, 'not_found', 'Request not found.');
  return { r, role };
}

async function requestView(sql, me, id, env) {
  const { r, role } = await loadRequest(sql, me, id);
  const insider = role.borrower || role.contact || role.lender;
  const contributions = await sql`select c.id, c.lender_id, u.name as lender_name, u.upi_id as lender_upi, c.amount_paise, c.utr, c.status, c.sent_at
                                  from ff.contributions c join ff.users u on u.id = c.lender_id where c.request_id = ${id} order by c.sent_at`;
  const repayments = await sql`select p.id, p.lender_id, p.amount_paise, p.thank_you_paise, p.utr, p.status, p.sent_at
                               from ff.repayments p where p.request_id = ${id} order by p.sent_at`;
  const schedule = (await sql`select instalment, due_date, amount_paise from ff.schedule where request_id = ${id} order by instalment`)
    .map((s) => ({ instalment: s.instalment, dueDate: isoDay(s.due_date), amountPaise: s.amount_paise }));
  const circles = await sql`select c.id, c.name from ff.request_circles rc join ff.circles c on c.id = rc.circle_id where rc.request_id = ${id}`;
  const cs = contributions.map((c) => ({ id: Number(c.id), lenderId: Number(c.lender_id), lenderName: c.lender_name, lenderUpi: c.lender_upi, amountPaise: c.amount_paise, utr: c.utr, status: c.status, sentAt: c.sent_at }));
  const rs = repayments.map((p) => ({ id: Number(p.id), lenderId: Number(p.lender_id), amountPaise: p.amount_paise, thankYouPaise: p.thank_you_paise, utr: p.utr, status: p.status, sentAt: p.sent_at }));
  const totals = fundingTotals(cs);
  const owed = owedByLender(cs, rs);
  const repaid = rs.filter((p) => p.status === 'confirmed').reduce((s, p) => s + p.amountPaise, 0);
  const dateChange = (await sql`select id, new_final_date, reason, status, created_at,
                                  (select accept from ff.date_change_votes v where v.date_change_id = d.id and v.lender_id = ${me.id}) as my_vote
                                from ff.date_changes d where request_id = ${id} and status = 'pending'`)[0];

  const view = {
    id: Number(r.id), status: r.status, amountPaise: r.amount_paise, purpose: r.purpose, plan: r.plan, instalments: r.instalments,
    firstDueDate: isoDay(r.first_due_date), finalDueDate: isoDay(r.final_due_date), createdAt: r.created_at,
    borrower: { id: Number(r.borrower_id), name: r.borrower_name }, trustedContact: { id: Number(r.trusted_contact_id), name: r.contact_name },
    circles: circles.map((c) => ({ id: Number(c.id), name: c.name })), role,
    funding: { confirmedPaise: totals.confirmed, pendingPaise: totals.pending, stillNeededPaise: Math.max(0, r.amount_paise - totals.committed) },
    canChangeContact: role.borrower && r.status === 'awaiting_contact' && hoursSince(r.contact_asked_at) >= CONTACT_TIMEOUT_HOURS,
  };
  if (r.status === 'open' && !role.borrower && r.borrower_upi) {
    view.payBorrower = { upiId: r.borrower_upi, link: upiLink({ upiId: r.borrower_upi, name: r.borrower_name, amountPaise: view.funding.stillNeededPaise, note: `Funds For Family ${r.id}` }) };
  }
  if (insider) {
    view.contributions = role.borrower || role.contact ? cs.map(({ lenderUpi, ...c }) => c) : cs.filter((c) => c.lenderId === Number(me.id)).map(({ lenderUpi, ...c }) => c);
    view.schedule = schedule;
    view.repaidPaise = repaid;
    if (schedule.length) view.repayment = repaymentStatus(schedule, repaid, todayIst());
    view.dateChange = dateChange ? { id: Number(dateChange.id), newFinalDate: isoDay(dateChange.new_final_date), reason: dateChange.reason, myVote: dateChange.my_vote } : null;
  }
  if (role.borrower && r.status === 'funded') {
    const lenders = new Map(cs.filter((c) => c.status === 'confirmed').map((c) => [c.lenderId, c]));
    view.owedTo = [...owed.entries()].filter(([, amount]) => amount > 0).map(([lenderId, amount]) => {
      const c = lenders.get(lenderId);
      const share = Math.round((amount / Math.max(1, r.amount_paise - repaid)) * (view.repayment?.next?.amountPaise ?? amount));
      return {
        lenderId, name: c.lenderName, owedPaise: amount,
        payLink: upiLink({ upiId: c.lenderUpi, name: c.lenderName, amountPaise: Math.min(amount, Math.max(share, 100)), note: `Repay FFF ${r.id}` }),
        hasUpi: Boolean(c.lenderUpi),
      };
    });
    view.repayments = rs;
  } else if (role.lender) {
    view.repayments = rs.filter((p) => p.lenderId === Number(me.id));
    view.owedToMePaise = owed.get(Number(me.id)) ?? 0;
  }
  return { request: view };
}

async function contactDecision(request, sql, me, id) {
  const body = await readJson(request);
  onlyKeys(body, ['approve']);
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.contact) throw new ApiError(403, 'forbidden', 'Only the trusted contact can confirm this request.');
  if (r.status !== 'awaiting_contact') throw new ApiError(409, 'already_decided', 'This request has already been decided.');
  const approve = body.approve === true;
  const rows = await sql`update ff.requests set status = ${approve ? 'open' : 'declined'}, contact_decided_at = now(),
                         closed_at = case when ${approve} then null else now() end
                         where id = ${id} and status = 'awaiting_contact' and trusted_contact_id = ${me.id} returning id`;
  if (!rows.length) throw new ApiError(409, 'already_decided', 'This request has already been decided.');
  await notify(sql, {
    userId: r.borrower_id, kind: approve ? 'contact_approved' : 'contact_declined', requestId: id,
    body: approve ? `${me.name} confirmed your request. Your circles can now see it and lend.` : `${me.name} did not confirm your request. You can talk to them and ask again.`,
  });
  if (approve) {
    const members = await sql`select distinct m.user_id from ff.request_circles rc join ff.circle_members m on m.circle_id = rc.circle_id
                              join ff.users u on u.id = m.user_id
                              where rc.request_id = ${id} and m.user_id not in (${r.borrower_id}, ${me.id}) and u.blocked_at is null`;
    for (const m of members) {
      await notify(sql, { userId: m.user_id, kind: 'new_request', requestId: id, body: `${r.borrower_name} is asking for ${formatInr(r.amount_paise)}, confirmed by ${me.name}.` });
    }
  }
  await audit(sql, me.id, approve ? 'contact_approved' : 'contact_declined', 'request', id);
  return { ok: true };
}

async function changeContact(request, sql, me, id) {
  const body = await readJson(request);
  onlyKeys(body, ['trustedContactId']);
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.borrower) throw new ApiError(403, 'forbidden', 'Only the borrower can change the trusted contact.');
  if (r.status !== 'awaiting_contact' || hoursSince(r.contact_asked_at) < CONTACT_TIMEOUT_HOURS) {
    throw new ApiError(409, 'too_soon', 'You can choose someone else 48 hours after asking.');
  }
  const next = body.trustedContactId;
  if (!Number.isInteger(next) || next === Number(me.id) || next === Number(r.trusted_contact_id)) throw new ApiError(400, 'invalid_request', 'Choose a different person.');
  const ok = await sql`select 1 from ff.request_circles rc join ff.circle_members m on m.circle_id = rc.circle_id join ff.users u on u.id = m.user_id
                       where rc.request_id = ${id} and m.user_id = ${next} and u.blocked_at is null limit 1`;
  if (!ok.length) throw new ApiError(400, 'invalid_request', 'Your trusted contact must be in one of the circles you asked.');
  await sql`update ff.requests set trusted_contact_id = ${next}, contact_asked_at = now() where id = ${id} and status = 'awaiting_contact'`;
  await notify(sql, { userId: next, kind: 'contact_asked', requestId: id, body: `${me.name} named you as trusted contact for a ${formatInr(r.amount_paise)} request. Check what it is for and confirm it.` });
  return { ok: true };
}

async function withdraw(sql, me, id) {
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.borrower) throw new ApiError(403, 'forbidden', 'Only the borrower can withdraw this request.');
  const anyMoney = await sql`select 1 from ff.contributions where request_id = ${id} and status in ('sent','confirmed') limit 1`;
  if (!['awaiting_contact', 'open'].includes(r.status) || anyMoney.length) {
    throw new ApiError(409, 'cannot_withdraw', 'Someone has already sent money, so this request cannot be withdrawn.');
  }
  await sql`update ff.requests set status = 'withdrawn', closed_at = now() where id = ${id} and status in ('awaiting_contact','open')`;
  return { ok: true };
}

// ---------- Contributions (D-6, D-7) ----------

async function contribute(request, sql, me, id, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const body = await readJson(request);
  onlyKeys(body, ['amountPaise', 'utr']);
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.circle && !role.lender) throw new ApiError(404, 'not_found', 'Request not found.');
  const totals = fundingTotals((await sql`select status, amount_paise from ff.contributions where request_id = ${id}`).map((c) => ({ status: c.status, amountPaise: c.amount_paise })));
  const problem = checkContribution({ amountPaise: body.amountPaise, utr: body.utr, request: { status: r.status, borrowerId: Number(r.borrower_id), amountPaise: r.amount_paise }, lenderId: Number(me.id), committed: totals.committed });
  if (problem) throw new ApiError(400, 'invalid_contribution', problem);
  const utr = body.utr.trim().toUpperCase();
  let rows;
  try {
    // Serializable: two lenders at once can never take the total past the amount asked.
    [rows] = await sql.transaction([
      sql`insert into ff.contributions (request_id, lender_id, amount_paise, utr)
          select ${id}, ${me.id}, ${body.amountPaise}, ${utr}
          where (select status from ff.requests where id = ${id}) = 'open'
            and (select coalesce(sum(amount_paise), 0) from ff.contributions where request_id = ${id} and status in ('sent','confirmed')) + ${body.amountPaise}
                <= (select amount_paise from ff.requests where id = ${id})
          returning id`,
    ], { isolationLevel: 'Serializable' });
  } catch (error) {
    const m = String(error?.message ?? '');
    if (m.includes('contributions_request_id_utr_key')) throw new ApiError(409, 'duplicate_utr', 'That UPI reference number is already recorded on this request.');
    if (error?.code === '40001' || m.includes('could not serialize')) throw new ApiError(409, 'busy', 'Someone else lent at the same moment. Check the amount still needed and try again.');
    throw error;
  }
  if (!rows.length) throw new ApiError(409, 'amount_changed', 'The amount still needed changed. Refresh and try again.');
  await notify(sql, { userId: r.borrower_id, kind: 'contribution_sent', requestId: id, body: `${me.name} says they sent you ${formatInr(body.amountPaise)}. Check your bank and confirm whether it arrived.` });
  await audit(sql, me.id, 'contribution_sent', 'contribution', Number(rows[0].id), { requestId: id, amountPaise: body.amountPaise });
  return { contribution: { id: Number(rows[0].id) } };
}

async function decideContribution(request, sql, me, contributionId) {
  const body = await readJson(request);
  onlyKeys(body, ['received']);
  const rows = await sql`select c.*, r.borrower_id, r.amount_paise as request_amount, r.plan, r.instalments, r.first_due_date, r.id as rid
                         from ff.contributions c join ff.requests r on r.id = c.request_id where c.id = ${contributionId}`;
  const c = rows[0];
  if (!c || Number(c.borrower_id) !== Number(me.id)) throw new ApiError(404, 'not_found', 'Payment not found.');
  if (c.status !== 'sent') throw new ApiError(409, 'already_decided', 'This payment has already been answered.');
  const received = body.received === true;
  const schedule = buildSchedule({ amountPaise: c.request_amount, instalments: c.instalments, firstDueDate: isoDay(c.first_due_date) });
  const rid = Number(c.rid);
  const results = await sql.transaction([
    sql`update ff.contributions set status = ${received ? 'confirmed' : 'not_received'}, decided_at = now() where id = ${contributionId} and status = 'sent' returning id`,
    sql`update ff.requests set status = 'funded', funded_at = now()
        where id = ${rid} and status = 'open'
          and (select coalesce(sum(amount_paise), 0) from ff.contributions where request_id = ${rid} and status = 'confirmed') = amount_paise
        returning id`,
    sql`insert into ff.schedule (request_id, instalment, due_date, amount_paise)
        select ${rid}, x.instalment, x.due_date, x.amount_paise
        from json_to_recordset(${JSON.stringify(schedule.map((s) => ({ instalment: s.instalment, due_date: s.dueDate, amount_paise: s.amountPaise })))}::json)
             as x(instalment int, due_date date, amount_paise int)
        where exists (select 1 from ff.requests where id = ${rid} and status = 'funded' and funded_at = now())
        on conflict do nothing`,
  ], { isolationLevel: 'Serializable' });
  if (!results[0].length) throw new ApiError(409, 'already_decided', 'This payment has already been answered.');
  const funded = results[1].length > 0;
  await notify(sql, {
    userId: c.lender_id, kind: received ? 'contribution_confirmed' : 'contribution_not_received', requestId: rid,
    body: received ? `${me.name} confirmed your ${formatInr(c.amount_paise)} arrived.` : `${me.name} says your ${formatInr(c.amount_paise)} has not arrived. Check the UPI reference ${c.utr} with your bank.`,
  });
  if (funded) {
    const lenders = await sql`select distinct lender_id from ff.contributions where request_id = ${rid} and status = 'confirmed'`;
    for (const l of lenders) await notify(sql, { userId: l.lender_id, kind: 'funded', requestId: rid, body: `${me.name}'s request is fully funded. Repayments start on ${schedule[0].dueDate}.` });
    await notify(sql, { userId: me.id, kind: 'funded', requestId: rid, body: `Your request is fully funded. Your first repayment is due on ${schedule[0].dueDate}.` });
  }
  await audit(sql, me.id, received ? 'contribution_confirmed' : 'contribution_not_received', 'contribution', contributionId);
  return { ok: true, funded };
}

// ---------- Repayments (D-8, D-9) ----------

async function repay(request, sql, me, id, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const body = await readJson(request);
  onlyKeys(body, ['lenderId', 'amountPaise', 'thankYouPaise', 'utr']);
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.borrower) throw new ApiError(403, 'forbidden', 'Only the borrower records repayments.');
  const cs = (await sql`select lender_id, status, amount_paise from ff.contributions where request_id = ${id}`).map((c) => ({ lenderId: Number(c.lender_id), status: c.status, amountPaise: c.amount_paise }));
  const rs = (await sql`select lender_id, status, amount_paise from ff.repayments where request_id = ${id}`).map((p) => ({ lenderId: Number(p.lender_id), status: p.status, amountPaise: p.amount_paise }));
  const owed = owedByLender(cs, rs);
  const pending = rs.filter((p) => p.status === 'sent' && p.lenderId === body.lenderId).reduce((s, p) => s + p.amountPaise, 0);
  const thankYou = body.thankYouPaise ?? 0;
  const problem = checkRepayment({ amountPaise: body.amountPaise, thankYouPaise: thankYou, utr: body.utr, request: { status: r.status }, lenderId: body.lenderId, owed, pendingToLender: pending });
  if (problem) throw new ApiError(400, 'invalid_repayment', problem);
  let rows;
  try {
    rows = await sql`insert into ff.repayments (request_id, lender_id, amount_paise, thank_you_paise, utr)
                     values (${id}, ${body.lenderId}, ${body.amountPaise}, ${thankYou}, ${body.utr.trim().toUpperCase()}) returning id`;
  } catch (error) {
    if (String(error?.message ?? '').includes('repayments_request_id_utr_key')) throw new ApiError(409, 'duplicate_utr', 'That UPI reference number is already recorded on this loan.');
    throw error;
  }
  const extra = thankYou ? `, plus a thank-you of ${formatInr(thankYou)}` : '';
  await notify(sql, { userId: body.lenderId, kind: 'repayment_sent', requestId: id, body: `${me.name} says they repaid you ${formatInr(body.amountPaise)}${extra}. Check your bank and confirm whether it arrived.` });
  await audit(sql, me.id, 'repayment_sent', 'repayment', Number(rows[0].id), { requestId: id, amountPaise: body.amountPaise, thankYouPaise: thankYou });
  return { repayment: { id: Number(rows[0].id) } };
}

async function decideRepayment(request, sql, me, repaymentId) {
  const body = await readJson(request);
  onlyKeys(body, ['received']);
  const rows = await sql`select p.*, r.borrower_id from ff.repayments p join ff.requests r on r.id = p.request_id where p.id = ${repaymentId}`;
  const p = rows[0];
  if (!p || Number(p.lender_id) !== Number(me.id)) throw new ApiError(404, 'not_found', 'Repayment not found.');
  if (p.status !== 'sent') throw new ApiError(409, 'already_decided', 'This repayment has already been answered.');
  const received = body.received === true;
  const rid = Number(p.request_id);
  const results = await sql.transaction([
    sql`update ff.repayments set status = ${received ? 'confirmed' : 'not_received'}, decided_at = now() where id = ${repaymentId} and status = 'sent' returning id`,
    sql`update ff.requests set status = 'repaid', closed_at = now()
        where id = ${rid} and status = 'funded'
          and (select coalesce(sum(amount_paise), 0) from ff.repayments where request_id = ${rid} and status = 'confirmed') >= amount_paise
        returning id`,
  ], { isolationLevel: 'Serializable' });
  if (!results[0].length) throw new ApiError(409, 'already_decided', 'This repayment has already been answered.');
  await notify(sql, {
    userId: p.borrower_id, kind: received ? 'repayment_confirmed' : 'repayment_not_received', requestId: rid,
    body: received ? `${me.name} confirmed your repayment of ${formatInr(p.amount_paise)}.` : `${me.name} says your repayment of ${formatInr(p.amount_paise)} has not arrived. Check the UPI reference ${p.utr} with your bank.`,
  });
  if (results[1].length) await notify(sql, { userId: p.borrower_id, kind: 'repaid', requestId: rid, body: 'Your loan is fully repaid. Well done.' });
  await audit(sql, me.id, received ? 'repayment_confirmed' : 'repayment_not_received', 'repayment', repaymentId);
  return { ok: true, repaid: results[1].length > 0 };
}

// ---------- New date (D-10) ----------

async function proposeDate(request, sql, me, id) {
  const body = await readJson(request);
  onlyKeys(body, ['newFinalDate', 'reason']);
  const { r, role } = await loadRequest(sql, me, id);
  if (!role.borrower || r.status !== 'funded') throw new ApiError(403, 'forbidden', 'Only the borrower of a funded loan can propose a new date.');
  const reason = text(body.reason, 'Reason', 5, 300);
  const current = isoDay(r.final_due_date);
  if (!isIsoDate(body.newFinalDate) || dayNumber(body.newFinalDate) <= dayNumber(current)) throw new ApiError(400, 'invalid_date', 'Choose a date after the current final date.');
  if (dayNumber(body.newFinalDate) > dayNumber(addMonths(isoDay(r.funded_at ?? r.created_at), MAX_MONTHS + 6))) {
    throw new ApiError(400, 'invalid_date', 'Choose a date within 18 months of when the loan was funded.');
  }
  let rows;
  try {
    rows = await sql`insert into ff.date_changes (request_id, new_final_date, reason) values (${id}, ${body.newFinalDate}, ${reason}) returning id`;
  } catch (error) {
    if (String(error?.message ?? '').includes('date_changes_one_pending')) throw new ApiError(409, 'pending', 'You already have a new date waiting for your lenders.');
    throw error;
  }
  const lenders = await sql`select distinct lender_id from ff.contributions where request_id = ${id} and status = 'confirmed'`;
  for (const l of lenders) await notify(sql, { userId: l.lender_id, kind: 'date_change', requestId: id, body: `${me.name} asks to move the final repayment date to ${body.newFinalDate}. Accept or decline on the loan.` });
  return { dateChange: { id: Number(rows[0].id) } };
}

async function voteDate(request, sql, me, changeId) {
  const body = await readJson(request);
  onlyKeys(body, ['accept']);
  const rows = await sql`select d.*, r.borrower_id from ff.date_changes d join ff.requests r on r.id = d.request_id where d.id = ${changeId}`;
  const d = rows[0];
  if (!d || d.status !== 'pending') throw new ApiError(404, 'not_found', 'There is no date change waiting.');
  const rid = Number(d.request_id);
  const isLender = await sql`select 1 from ff.contributions where request_id = ${rid} and lender_id = ${me.id} and status = 'confirmed' limit 1`;
  if (!isLender.length) throw new ApiError(403, 'forbidden', 'Only lenders on this loan can answer.');
  const accept = body.accept === true;
  await sql`insert into ff.date_change_votes (date_change_id, lender_id, accept) values (${changeId}, ${me.id}, ${accept})
            on conflict (date_change_id, lender_id) do update set accept = excluded.accept, voted_at = now()`;
  if (!accept) {
    await sql`update ff.date_changes set status = 'declined', decided_at = now() where id = ${changeId} and status = 'pending'`;
    await notify(sql, { userId: d.borrower_id, kind: 'date_declined', requestId: rid, body: `${me.name} declined the new date. You can talk to them and propose another.` });
    return { ok: true, status: 'declined' };
  }
  const tally = await sql`select
      (select count(distinct lender_id) from ff.contributions where request_id = ${rid} and status = 'confirmed')::int as lenders,
      (select count(*) from ff.date_change_votes where date_change_id = ${changeId} and accept)::int as yes`;
  if (tally[0].yes < tally[0].lenders) return { ok: true, status: 'pending' };
  const schedule = (await sql`select instalment, due_date, amount_paise from ff.schedule where request_id = ${rid} order by instalment`)
    .map((s) => ({ instalment: s.instalment, dueDate: isoDay(s.due_date), amountPaise: s.amount_paise }));
  const shifted = shiftSchedule(schedule, isoDay(d.new_final_date));
  await sql.transaction([
    sql`update ff.date_changes set status = 'accepted', decided_at = now() where id = ${changeId} and status = 'pending'`,
    sql`update ff.schedule s set due_date = x.due_date
        from json_to_recordset(${JSON.stringify(shifted.map((s) => ({ instalment: s.instalment, due_date: s.dueDate })))}::json) as x(instalment int, due_date date)
        where s.request_id = ${rid} and s.instalment = x.instalment`,
    sql`update ff.requests set final_due_date = ${isoDay(d.new_final_date)} where id = ${rid}`,
  ]);
  await notify(sql, { userId: d.borrower_id, kind: 'date_accepted', requestId: rid, body: `Your lenders accepted the new final date, ${isoDay(d.new_final_date)}.` });
  return { ok: true, status: 'accepted' };
}

// ---------- Home (D-12) ----------

async function home(sql, me) {
  const todos = [];
  const asContact = await sql`select r.id, r.amount_paise, b.name from ff.requests r join ff.users b on b.id = r.borrower_id
                              where r.trusted_contact_id = ${me.id} and r.status = 'awaiting_contact'`;
  for (const r of asContact) todos.push({ kind: 'confirm_request', requestId: Number(r.id), text: `${r.name} asked you to confirm a ${formatInr(r.amount_paise)} request` });
  const toConfirm = await sql`select c.id, c.amount_paise, c.request_id, u.name from ff.contributions c join ff.requests r on r.id = c.request_id
                              join ff.users u on u.id = c.lender_id where r.borrower_id = ${me.id} and c.status = 'sent'`;
  for (const c of toConfirm) todos.push({ kind: 'confirm_contribution', requestId: Number(c.request_id), contributionId: Number(c.id), text: `Did ${formatInr(c.amount_paise)} from ${c.name} arrive?` });
  const repayConfirm = await sql`select p.id, p.amount_paise, p.request_id, b.name from ff.repayments p join ff.requests r on r.id = p.request_id
                                 join ff.users b on b.id = r.borrower_id where p.lender_id = ${me.id} and p.status = 'sent'`;
  for (const p of repayConfirm) todos.push({ kind: 'confirm_repayment', requestId: Number(p.request_id), repaymentId: Number(p.id), text: `Did ${p.name} repay you ${formatInr(p.amount_paise)}?` });
  const votes = await sql`select d.id, d.request_id, d.new_final_date, b.name from ff.date_changes d join ff.requests r on r.id = d.request_id
                          join ff.users b on b.id = r.borrower_id
                          where d.status = 'pending' and exists (select 1 from ff.contributions c where c.request_id = d.request_id and c.lender_id = ${me.id} and c.status = 'confirmed')
                            and not exists (select 1 from ff.date_change_votes v where v.date_change_id = d.id and v.lender_id = ${me.id})`;
  for (const v of votes) todos.push({ kind: 'vote_date', requestId: Number(v.request_id), dateChangeId: Number(v.id), text: `${v.name} asks to move the final date to ${isoDay(v.new_final_date)}` });

  const mineRows = await sql`select id from ff.requests where borrower_id = ${me.id} and status = any(${ACTIVE}) limit 1`;
  let myRequest = null;
  if (mineRows.length) {
    myRequest = (await requestView(sql, me, Number(mineRows[0].id))).request;
    if (myRequest.repayment?.behind > 0) todos.unshift({ kind: 'overdue', requestId: myRequest.id, text: `${formatInr(myRequest.repayment.behind)} was due on ${myRequest.repayment.overdueSince}` });
    else if (myRequest.repayment?.next) todos.push({ kind: 'due_next', requestId: myRequest.id, text: `Next repayment ${formatInr(myRequest.repayment.next.amountPaise)} on ${myRequest.repayment.next.dueDate}` });
    if (myRequest.canChangeContact) todos.push({ kind: 'change_contact', requestId: myRequest.id, text: 'Your trusted contact has not answered. You can choose someone else.' });
  }
  if (!me.upi_id) todos.push({ kind: 'add_upi', text: 'Add your UPI ID so family can pay you' });
  if (!me.accepted_terms_at) todos.push({ kind: 'accept_terms', text: 'Read and accept the terms' });

  const lending = await sql`
    select r.id, r.status, b.name as borrower_name,
      coalesce(sum(c.amount_paise) filter (where c.status = 'confirmed'), 0)::int as lent,
      coalesce((select sum(p.amount_paise) from ff.repayments p where p.request_id = r.id and p.lender_id = ${me.id} and p.status = 'confirmed'), 0)::int as repaid
    from ff.contributions c join ff.requests r on r.id = c.request_id join ff.users b on b.id = r.borrower_id
    where c.lender_id = ${me.id} and r.status in ('open','funded')
    group by r.id, r.status, b.name order by r.id desc`;
  const unread = await sql`select count(*)::int as n from ff.notifications where user_id = ${me.id} and read_at is null`;
  const circles = await sql`select count(*)::int as n from ff.circle_members where user_id = ${me.id}`;
  return {
    me: meView(me), todos, myRequest,
    lending: lending.map((l) => ({ requestId: Number(l.id), status: l.status, borrowerName: l.borrower_name, lentPaise: l.lent, owedToMePaise: l.lent - l.repaid })),
    unreadAlerts: unread[0].n, circleCount: circles[0].n,
  };
}

async function contactOptions(sql, me) {
  const rows = await sql`select distinct u.id, u.name, m2.circle_id from ff.circle_members m1
                         join ff.circle_members m2 on m2.circle_id = m1.circle_id join ff.users u on u.id = m2.user_id
                         where m1.user_id = ${me.id} and u.id <> ${me.id} and u.blocked_at is null order by u.name`;
  return { people: rows.map((r) => ({ id: Number(r.id), name: r.name, circleId: Number(r.circle_id) })) };
}

// ---------- Alerts, push, reports ----------

async function listAlerts(sql, me) {
  const rows = await sql`select id, kind, request_id, body, read_at, created_at from ff.notifications where user_id = ${me.id} order by created_at desc limit 50`;
  return { alerts: rows.map((n) => ({ id: Number(n.id), kind: n.kind, requestId: n.request_id ? Number(n.request_id) : null, body: n.body, read: Boolean(n.read_at), createdAt: n.created_at })) };
}

async function savePush(request, sql, me) {
  const body = await readJson(request);
  onlyKeys(body, ['endpoint', 'keys', 'expirationTime']);
  const endpoint = String(body.endpoint ?? '');
  if (!/^https:\/\/[^\s]{10,500}$/.test(endpoint) || typeof body.keys?.p256dh !== 'string' || typeof body.keys?.auth !== 'string') {
    throw new ApiError(400, 'invalid_subscription', 'Phone alerts could not be turned on.');
  }
  await sql`insert into ff.push_subscriptions (user_id, endpoint, p256dh, auth) values (${me.id}, ${endpoint}, ${body.keys.p256dh.slice(0, 200)}, ${body.keys.auth.slice(0, 100)})
            on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth`;
  return { ok: true };
}

async function report(request, sql, me, env) {
  await limit(env, 'WRITE_RATE_LIMITER', `u${me.id}`);
  const body = await readJson(request);
  onlyKeys(body, ['requestId', 'reason']);
  const reason = text(body.reason, 'Reason', 10, 500);
  let requestId = null;
  if (body.requestId !== undefined && body.requestId !== null) {
    requestId = idParam(body.requestId);
    await loadRequest(sql, me, requestId);
  }
  const rows = await sql`insert into ff.reports (reporter_id, request_id, reason) values (${me.id}, ${requestId}, ${reason}) returning id`;
  const owners = await sql`select id from ff.users where is_owner and blocked_at is null`;
  for (const o of owners) await notify(sql, { userId: o.id, kind: 'report', body: 'A member reported a problem. Open the owner screen to look at it.' });
  return { report: { id: Number(rows[0].id) } };
}

// ---------- Owner screen (D-13): counts and reports only ----------

function requireOwner(me) {
  if (!me.is_owner) throw new ApiError(404, 'not_found', 'Not found.');
}

async function ownerSummary(sql, me) {
  requireOwner(me);
  const [counts] = await sql`select
      (select count(*) from ff.users where blocked_at is null)::int as members,
      (select count(*) from ff.circles)::int as circles,
      (select count(*) from ff.requests where status = 'awaiting_contact')::int as awaiting_contact,
      (select count(*) from ff.requests where status = 'open')::int as open,
      (select count(*) from ff.requests where status = 'funded')::int as repaying,
      (select count(*) from ff.requests where status = 'repaid')::int as repaid,
      (select coalesce(sum(amount_paise), 0) from ff.contributions where status = 'confirmed')::bigint as lent_paise,
      (select count(*) from ff.contributions where status = 'sent' and sent_at < now() - interval '5 days')::int as stuck_contributions,
      (select count(*) from ff.repayments where status = 'sent' and sent_at < now() - interval '5 days')::int as stuck_repayments,
      (select count(*) from ff.contributions where status = 'not_received')::int as not_received`;
  const funded = await sql`select r.id,
      coalesce((select json_agg(json_build_object('instalment', s.instalment, 'dueDate', s.due_date, 'amountPaise', s.amount_paise) order by s.instalment) from ff.schedule s where s.request_id = r.id), '[]'::json) as schedule,
      coalesce((select sum(p.amount_paise) from ff.repayments p where p.request_id = r.id and p.status = 'confirmed'), 0)::int as repaid
    from ff.requests r where r.status = 'funded'`;
  const today = todayIst();
  const overdue = funded.filter((l) => repaymentStatus(l.schedule.map((s) => ({ ...s, dueDate: isoDay(s.dueDate) })), l.repaid, today).behind > 0).length;
  const reports = await sql`select p.id, p.reason, p.status, p.created_at, p.request_id, u.name as reporter from ff.reports p join ff.users u on u.id = p.reporter_id
                            order by (p.status = 'open') desc, p.created_at desc limit 50`;
  return {
    counts: { ...counts, lent_paise: Number(counts.lent_paise), overdue },
    reports: reports.map((p) => ({ id: Number(p.id), reason: p.reason, status: p.status, createdAt: p.created_at, requestId: p.request_id ? Number(p.request_id) : null, reporter: p.reporter })),
  };
}

async function ownerReport(sql, me, reportId) {
  requireOwner(me);
  const rows = await sql`select * from ff.reports where id = ${reportId}`;
  const p = rows[0];
  if (!p) throw new ApiError(404, 'not_found', 'Report not found.');
  let loan = null;
  if (p.request_id) {
    const [r] = await sql`select r.id, r.status, r.amount_paise, r.purpose, r.final_due_date, b.id as borrower_id, b.name as borrower, t.name as contact
                          from ff.requests r join ff.users b on b.id = r.borrower_id join ff.users t on t.id = r.trusted_contact_id where r.id = ${p.request_id}`;
    const people = await sql`select u.id, u.name, c.amount_paise, c.status from ff.contributions c join ff.users u on u.id = c.lender_id where c.request_id = ${p.request_id}`;
    loan = { ...r, id: Number(r.id), borrower_id: Number(r.borrower_id), lenders: people.map((x) => ({ id: Number(x.id), name: x.name, amountPaise: x.amount_paise, status: x.status })) };
  }
  await audit(sql, me.id, 'owner_viewed_report', 'report', reportId);
  return { report: { id: Number(p.id), reason: p.reason, status: p.status, reporterId: Number(p.reporter_id) }, loan };
}

async function ownerResolve(sql, me, reportId) {
  requireOwner(me);
  await sql`update ff.reports set status = 'resolved', resolved_at = now() where id = ${reportId}`;
  await audit(sql, me.id, 'owner_resolved_report', 'report', reportId);
  return { ok: true };
}

async function ownerBlock(request, sql, me, userId) {
  requireOwner(me);
  const body = await readJson(request);
  onlyKeys(body, ['blocked']);
  if (userId === Number(me.id)) throw new ApiError(400, 'invalid', 'You cannot pause your own account.');
  await sql`update ff.users set blocked_at = case when ${body.blocked === true} then now() else null end where id = ${userId}`;
  await audit(sql, me.id, body.blocked === true ? 'owner_blocked' : 'owner_unblocked', 'user', userId);
  return { ok: true };
}

// ---------- Router ----------

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  if (path === '/healthz') return json({ ok: true, service: 'funds-for-family-api' });
  if (path === '/v1/config' && method === 'GET') {
    let vapidPublicKey = null;
    if (env.DATABASE_URL) vapidPublicKey = (await vapidKeys(db(env)).catch(() => null))?.publicKey ?? null;
    return json({
      firebase: { apiKey: env.FIREBASE_API_KEY || null, authDomain: env.FIREBASE_AUTH_DOMAIN || null, projectId: env.FIREBASE_PROJECT_ID || null, appId: env.FIREBASE_APP_ID || null },
      vapidPublicKey,
    });
  }

  const sql = db(env);
  if (path === '/v1/session' && method === 'POST') return json(await startSession(request, env, sql));

  const me = await signedIn(request, env, sql);
  await limit(env, 'READ_RATE_LIMITER', `u${me.id}`);
  let m;
  const out = await (async () => {
    if (path === '/v1/me' && method === 'GET') return { user: meView(me) };
    if (path === '/v1/me' && method === 'PATCH') return updateMe(request, sql, me);
    if (path === '/v1/home' && method === 'GET') return home(sql, me);
    if (path === '/v1/people' && method === 'GET') return contactOptions(sql, me);
    if (path === '/v1/circles' && method === 'GET') return listCircles(sql, me);
    if (path === '/v1/circles' && method === 'POST') return createCircle(request, sql, me, env);
    if ((m = path.match(/^\/v1\/circles\/(\d+)$/)) && method === 'GET') return getCircle(sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/circles\/(\d+)\/invites$/)) && method === 'POST') return createInvite(sql, me, idParam(m[1]), env);
    if ((m = path.match(/^\/v1\/circles\/(\d+)\/leave$/)) && method === 'POST') return leaveCircle(sql, me, idParam(m[1]));
    if (path === '/v1/requests' && method === 'POST') return createRequest(request, sql, me, env);
    if ((m = path.match(/^\/v1\/requests\/(\d+)$/)) && method === 'GET') return requestView(sql, me, idParam(m[1]), env);
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/contact-decision$/)) && method === 'POST') return contactDecision(request, sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/contact$/)) && method === 'POST') return changeContact(request, sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/withdraw$/)) && method === 'POST') return withdraw(sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/contributions$/)) && method === 'POST') return contribute(request, sql, me, idParam(m[1]), env);
    if ((m = path.match(/^\/v1\/contributions\/(\d+)\/decision$/)) && method === 'POST') return decideContribution(request, sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/repayments$/)) && method === 'POST') return repay(request, sql, me, idParam(m[1]), env);
    if ((m = path.match(/^\/v1\/repayments\/(\d+)\/decision$/)) && method === 'POST') return decideRepayment(request, sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/requests\/(\d+)\/date-changes$/)) && method === 'POST') return proposeDate(request, sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/date-changes\/(\d+)\/vote$/)) && method === 'POST') return voteDate(request, sql, me, idParam(m[1]));
    if (path === '/v1/alerts' && method === 'GET') return listAlerts(sql, me);
    if (path === '/v1/alerts/read' && method === 'POST') { await sql`update ff.notifications set read_at = now() where user_id = ${me.id} and read_at is null`; return { ok: true }; }
    if (path === '/v1/push-subscriptions' && method === 'POST') return savePush(request, sql, me);
    if (path === '/v1/reports' && method === 'POST') return report(request, sql, me, env);
    if (path === '/v1/owner/summary' && method === 'GET') return ownerSummary(sql, me);
    if ((m = path.match(/^\/v1\/owner\/reports\/(\d+)$/)) && method === 'GET') return ownerReport(sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/owner\/reports\/(\d+)\/resolve$/)) && method === 'POST') return ownerResolve(sql, me, idParam(m[1]));
    if ((m = path.match(/^\/v1\/owner\/users\/(\d+)\/block$/)) && method === 'POST') return ownerBlock(request, sql, me, idParam(m[1]));
    throw new ApiError(404, 'not_found', 'Not found.');
  })();
  if (method !== 'GET' && ctx) ctx.waitUntil(deliverPending(sql, env).catch(() => 0));
  return json(out);
}

const worker = {
  async fetch(request, env, ctx) {
    let cors = {};
    try {
      cors = corsHeaders(request, env);
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
      const res = await route(request, env, ctx);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (error) {
      if (error instanceof ApiError) return json({ error: { code: error.code, message: error.message, fields: error.fields } }, error.status, cors);
      console.error(JSON.stringify({ msg: 'unhandled', error: String(error?.message ?? error).slice(0, 300) }));
      return json({ error: { code: 'internal_error', message: 'Something went wrong. Try again.' } }, 500, cors);
    }
  },
  async scheduled(event, env, ctx) {
    if (!env.DATABASE_URL) return;
    ctx.waitUntil(runDailyJobs(neon(env.DATABASE_URL), env).then((r) => console.log(JSON.stringify({ job: 'daily', cron: event.cron, r }))));
  },
};

export default worker;
