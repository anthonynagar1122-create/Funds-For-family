'use strict';
const express = require('express');
const { randomUUID } = require('node:crypto');
const rules = require('./rules');
const invites = require('./invites');
const { formatInr, parseRupees } = require('../public/app/money');

const UPI_PATTERN = /^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/;

// Path ids must be plain digits that fit a safe integer. Anything else is "not found", never a database error.
function parseId(raw) {
  const text = String(raw ?? '');
  if (!/^\d{1,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

const INVITE_ONLY = {
  error: 'Funds For Family is invite only. Ask someone who uses it to send you an invite.',
  code: 'invite_only',
};

/**
 * Build the Express API.
 * deps:
 *   repo        data access (see src/memory-repo.js for the contract; src/supabase-repo.js in production)
 *   identify    async (req) => { clerkId, name, email } | null   (Clerk in production)
 *   mailer      async ({ to, subject, html }) => void            (Resend in production)
 *   now         () => Date
 *   appUrl      string, used in email links
 *   ownerEmail  string; the member with this email is admitted as admin and verifier
 *   deleteClerkUser async (clerkId) => void; removes the sign-in account after deletion, default no-op
 *   admit       async (identity) => boolean; extra admission rule, default none (invite only)
 *   requiredApprovals number, default rules.DEFAULT_REQUIRED_APPROVALS
 */
function createApp({ repo, identify, mailer = async () => {}, now = () => new Date(), appUrl = 'http://localhost:3000',
  requiredApprovals = rules.DEFAULT_REQUIRED_APPROVALS, logger = console, ownerEmail = '', admit = async () => false,
  deleteClerkUser = async () => {}, cronSecret = '' }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));

  const fail = (res, status, error, field) => res.status(status).json(field ? { error, field } : { error });

  const safeMail = async (msg) => {
    try { await mailer(msg); } catch (err) { logger.error('mail failed', err?.message); }
  };

  const appLink = () => `<a href="${escapeHtml(appUrl.replace(/\/+$/, '') + '/app/')}">open Funds For Family</a>`;

  // Why a new person may join, or null. Never trusts the repo for expiry: inviteState uses the injected clock.
  async function admissionFor(req, identity) {
    const email = String(identity.email ?? '').trim().toLowerCase();
    if (ownerEmail && email && email === ownerEmail.trim().toLowerCase()) return { via: 'owner' };
    const asOf = now();
    const raw = req.get('x-invite-token');
    if (raw) {
      const byToken = await repo.findInviteByHash(invites.hashToken(raw));
      if (byToken && invites.inviteState(byToken, asOf) === 'open') return { via: 'invite', invite: byToken };
    }
    if (email) {
      const usable = (await repo.findOpenInvitesByEmail(email)).filter((i) => invites.inviteState(i, asOf) === 'open');
      if (usable.length) return { via: 'invite', invite: usable.sort((x, y) => x.id - y.id)[0] };
    }
    if (await admit(identity)) return { via: 'admit' };
    return null;
  }

  // Runs only when a NEW member was created by an invite (the invite itself was claimed before the member was made).
  async function acceptInvite(invite, user, email) {
    const asOf = now();
    await repo.updateInvite(invite.id, { acceptedUserId: user.id });
    if (await repo.getUser(invite.inviterId)) {
      await repo.addFollow(invite.inviterId, user.id);
      await repo.addFollow(user.id, invite.inviterId);
    }
    if (email) {
      for (const other of await repo.findOpenInvitesByEmail(email)) {
        if (other.id !== invite.id && invites.inviteState(other, asOf) === 'open') {
          await repo.updateInvite(other.id, { supersededAt: asOf.toISOString() });
        }
      }
    }
  }

  // Resolve the signed-in user. Joining is invite only: a new person is created only when admissionFor allows it.
  async function requireUser(req, res, next) {
    try {
      const identity = await identify(req);
      if (!identity?.clerkId) return fail(res, 401, 'Sign in required');
      const verifiedEmail = String(identity.email ?? '').trim().toLowerCase();
      const isOwnerEmail = Boolean(ownerEmail && verifiedEmail && verifiedEmail === ownerEmail.trim().toLowerCase());
      let user = await repo.findUserByClerkId(identity.clerkId);
      if (user && isOwnerEmail && !user.isAdmin) {
        user = (await repo.updateUser(user.id, { isAdmin: true, isVerifier: true })) ?? user;
      }
      if (!user) {
        const admission = await admissionFor(req, identity);
        if (!admission) return res.status(403).json(INVITE_ONLY);
        // The users table needs an email, and only a verified one is trusted.
        if (!verifiedEmail) {
          return res.status(403).json({ error: 'Verify your email address, then try again.', code: 'email_unverified' });
        }
        const owner = admission.via === 'owner';
        if (admission.via === 'invite') {
          const claimed = await repo.claimInvite(admission.invite.id, { acceptedAt: now().toISOString() });
          if (!claimed) {
            // Lost the claim. If the same person's first request already created the row, carry on as that member.
            user = await repo.findUserByClerkId(identity.clerkId);
            if (!user) return res.status(403).json(INVITE_ONLY);
          }
        }
        if (!user) {
          let created = true;
          try {
            user = await repo.createUser({
              clerkId: identity.clerkId, name: identity.name || 'Member', email: identity.email,
              avatarUrl: identity.avatarUrl ?? null, isAdmin: owner, isVerifier: owner,
            });
          } catch (err) {
            // A concurrent first request may have created the row (unique clerk_id). Use it if it is there.
            user = await repo.findUserByClerkId(identity.clerkId);
            if (!user) {
              // Nobody was created: give the claimed invite back so it can still be used.
              if (admission.via === 'invite') await repo.updateInvite(admission.invite.id, { acceptedAt: null }).catch(() => {});
              throw err;
            }
            created = false;
          }
          if (created && admission.via === 'invite') await acceptInvite(admission.invite, user, verifiedEmail);
        }
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  }

  const api = express.Router();

  // Express 4 does not catch promise rejections from async handlers. Route them to the error handler,
  // so a failing dependency returns a generic 500 instead of hanging the request.
  const wrapAsync = (fn) => (req, res, next) => { Promise.resolve().then(() => fn(req, res, next)).catch(next); };
  for (const method of ['get', 'post', 'patch', 'delete']) {
    const original = api[method].bind(api);
    api[method] = (routePath, ...handlers) => original(routePath, ...handlers.map((h) =>
      h.constructor.name === 'AsyncFunction' ? wrapAsync(h) : h));
  }
  api.get('/health', (_req, res) => res.json({ ok: true }));

  // Publicly reachable only with the Vercel Cron bearer secret. The operation is idempotent:
  // only open requests are selected, and each is transitioned once after its due date.
  api.get('/cron/daily', async (req, res) => {
    if (!cronSecret || req.get('authorization') !== `Bearer ${cronSecret}`) return fail(res, 401, 'Invalid cron authorization');
    const today = rules.todayIst(now());
    const due = (await repo.listRequestsByStatus('open')).filter((r) => r.repaymentDate <= today);
    let funded = 0;
    let withdrawn = 0;
    for (const r of due) {
      const current = await repo.getRequest(r.id);
      if (!current || current.status !== 'open' || current.repaymentDate > today) continue;
      const totals = rules.fundingTotals(await repo.listContributions(current.id));
      if (totals.confirmedCents > 0) {
        await repo.updateRequest(current.id, { status: 'funded', fundedCents: totals.confirmedCents, fundedAt: now().toISOString() });
        await mailSentLenders(current, 'closed at its due date');
        funded++;
      } else {
        await repo.updateRequest(current.id, { status: 'withdrawn', withdrawnAt: now().toISOString() });
        await mailSentLenders(current, 'withdrawn at its due date');
        withdrawn++;
      }
    }
    res.json({ ok: true, date: today, funded, withdrawn });
  });
  api.use(requireUser);

  // Admin-only routes sit behind this. requireUser has already run, so an anonymous caller got 401 first.
  function requireAdmin(req, res, next) {
    if (!req.user?.isAdmin) return fail(res, 403, 'Admins only');
    next();
  }

  api.get('/me', async (req, res) => {
    const user = publicUser(req.user, req.user.id);
    const invite = await repo.findInviteByAcceptedUser(req.user.id);
    const inviter = invite ? await repo.getUser(invite.inviterId) : null;
    user.inviterName = inviter ? inviter.name : null;
    res.json({ user });
  });

  api.patch('/me', async (req, res) => {
    const patch = {};
    if (req.body?.name !== undefined) {
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (name.length < 1 || name.length > 120) return fail(res, 400, 'Your name must be 1 to 120 characters', 'name');
      patch.name = name;
    }
    if (req.body?.upiId !== undefined) {
      // null and an empty string both clear the UPI ID.
      const raw = req.body.upiId;
      const upi = raw === null ? '' : (typeof raw === 'string' ? raw.trim() : null);
      if (upi === null || (upi !== '' && !UPI_PATTERN.test(upi))) {
        return fail(res, 400, 'Enter a valid UPI ID, like name@bank', 'upiId');
      }
      patch.upiId = upi === '' ? null : upi;
    }
    const updated = Object.keys(patch).length ? await repo.updateUser(req.user.id, patch) : req.user;
    res.json({ user: publicUser(updated, req.user.id) });
  });

  // Only the two optional kinds can be switched. Essential emails (money asked, received, changed) are always sent.
  api.patch('/me/email-preferences', async (req, res) => {
    const { reminders, thanks } = req.body ?? {};
    if (typeof reminders !== 'boolean' || typeof thanks !== 'boolean') {
      return fail(res, 400, 'Choose on or off for reminders and thank-you emails', 'reminders');
    }
    const updated = await repo.updateUser(req.user.id, { emailReminders: reminders, emailThanks: thanks });
    res.json({ user: publicUser(updated, req.user.id) });
  });

  // Everything the member borrowed and lent, for the profile statement. A member sees only their own entries
  // (as borrower: every entry on their request; as lender: their own contributions and repayments paid to them).
  api.get('/me/statement', async (req, res) => {
    const me = req.user.id;
    const asOf = now();
    const out = { member: { id: me, name: req.user.name }, generatedAt: asOf.toISOString(), requests: [], loans: [] };
    // The UPI reference follows the request page rule: a contribution's contributor and borrower, a repayment's payer and lender.
    const entry = (kind, e, r) => ({ kind, id: e.id, amountCents: e.amountCents, status: e.status,
      utr: (kind === 'contribution' ? (me === e.contributorId || me === r.borrowerId) : (me === e.payerId || me === e.lenderId)) ? (e.utr ?? null) : null,
      createdAt: e.createdAt ?? null, confirmedAt: e.confirmedAt ?? null });
    for (const r of (await repo.listRequestsForMember(me)).sort((a, b) => a.id - b.id)) {
      const [contribs, repays] = await Promise.all([repo.listContributions(r.id), repo.listRepayments(r.id)]);
      const base = { requestId: r.id, purpose: r.purpose, status: rules.effectiveStatus(r, asOf), principalCents: r.principalCents,
        repaymentDate: r.repaymentDate, createdAt: r.createdAt, repaidAt: r.repaidAt ?? null };
      if (r.borrowerId === me) {
        out.requests.push({ ...base, raisedCents: rules.fundingTotals(contribs).confirmedCents,
          paidBackCents: repays.filter((p) => p.status === 'confirmed').reduce((t, p) => t + p.amountCents, 0),
          entries: [...contribs.map((c) => entry('contribution', c, r)), ...repays.map((p) => entry('repayment', p, r))] });
      }
      const mine = contribs.filter((c) => c.contributorId === me);
      // Repayments the member received as lender, or made as payer (a trusted contact paying on a borrower's behalf).
      const theirRepays = repays.filter((p) => p.lenderId === me || (p.payerId === me && r.borrowerId !== me));
      if (mine.length || theirRepays.some((p) => p.payerId === me)) {
        const owed = rules.owedByLender(contribs.map((c) => ({ ...c, lenderId: c.contributorId })), repays).get(me)
          ?? { lentCents: 0, repaidCents: 0, owedCents: 0 };
        out.loans.push({ ...base, borrowerId: r.borrowerId, myLentCents: owed.lentCents, myRepaidCents: owed.repaidCents, myOwedCents: owed.owedCents,
          entries: [...mine.map((c) => entry('contribution', c, r)), ...theirRepays.map((p) => entry('repayment', p, r))] });
      }
    }
    res.json(out);
  });

  // Delete the account. The row stays (anonymised) because ledger rows point at it; nothing in the ledger is touched.
  api.delete('/me', async (req, res) => {
    if (req.body?.confirm !== 'DELETE') return fail(res, 400, 'Type DELETE to confirm', 'confirm');
    const me = req.user.id;
    let activeCount = 0;
    let owedToMeCents = 0;
    let unsettledCount = 0;
    for (const r of await repo.listRequestsForMember(me)) {
      if (r.borrowerId === me && rules.ACTIVE_STATUSES.includes(r.status)) activeCount++;
      const [contribs, repays] = await Promise.all([repo.listContributions(r.id), repo.listRepayments(r.id)]);
      const owed = rules.owedByLender(contribs.map((c) => ({ ...c, lenderId: c.contributorId })), repays).get(me);
      if (owed && owed.owedCents > 0) owedToMeCents += owed.owedCents;
      const open = (e) => e.status === 'sent' || (e.status === 'not_received' && !e.settledAt);
      unsettledCount += contribs.filter((c) => open(c) && (c.contributorId === me || r.borrowerId === me)).length
        + repays.filter((p) => open(p) && (p.payerId === me || p.lenderId === me)).length;
    }
    const reason = rules.deletionBlock({ activeCount, contactActiveCount: await repo.countActiveAsContact(me), owedToMeCents, unsettledCount });
    if (reason) return fail(res, 409, reason);
    await repo.deleteAccount(me);
    // After the data is anonymised: remove the sign-in too. A failure must not undo or fail the deletion; log the message only.
    try { await deleteClerkUser(req.user.clerkId); } catch (err) { logger.error('clerk user delete failed', err?.message); }
    res.json({ ok: true });
  });

  // Help requests. A member writes to the owner; nothing here sends email (that is Phase C).
  api.post('/help', async (req, res) => {
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (body.length < 10 || body.length > 2000) return fail(res, 400, 'Your message must be 10 to 2,000 characters', 'body');
    await repo.addHelpMessage({ userId: req.user.id, body });
    res.status(201).json({ ok: true });
  });

  api.get('/help/mine', async (req, res) => {
    const rows = await repo.listHelpMessagesByUser(req.user.id);
    res.json({ messages: rows.map((m) => ({ body: m.body, createdAt: m.createdAt, resolvedAt: m.resolvedAt ?? null })) });
  });

  // The owner's own view, so it is the one place a sender's email is shown.
  const helpView = (m, sender, assignee) => ({ id: m.id, body: m.body, createdAt: m.createdAt, resolvedAt: m.resolvedAt ?? null,
    assignedToId:m.assignedToId ?? null, assignedAt:m.assignedAt ?? null, assignedToName:assignee?.name ?? null,
    userId: m.userId, name: sender?.name ?? 'Former member', email: sender?.email ?? null });

  api.get('/admin/help-messages', requireAdmin, async (_req, res) => {
    const rows = await repo.listHelpMessages();
    const ids = [...new Set(rows.flatMap((m) => [m.userId,m.assignedToId]).filter(Boolean))];
    const people = new Map((await repo.getUsers(ids)).map((u) => [u.id, u]));
    res.json({ messages: rows.map((m) => helpView(m, people.get(m.userId), people.get(m.assignedToId))) });
  });

  api.post('/admin/help-messages/:id/resolve', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return fail(res, 404, 'Message not found');
    try {
      const m = await repo.resolveHelpMessage(id, now().toISOString(), req.user.id);
      if (!m) return fail(res, 404, 'Message not found');
      res.json({ message: helpView(m, await repo.getUser(m.userId), m.assignedToId ? await repo.getUser(m.assignedToId) : null) });
    } catch (err) {
      if (['42501','P0002'].includes(err?.code)) return fail(res, err.code === '42501' ? 403 : 404, String(err.message || 'Message not found'));
      throw err;
    }
  });

  api.post('/admin/help-messages/:id/assign', requireAdmin, async (req,res) => {
    const id=parseId(req.params.id);
    if (id===null) return fail(res,404,'Message not found');
    const assigneeId=req.body?.assigneeId===null ? null : parseId(req.body?.assigneeId);
    if (req.body?.assigneeId!==null && assigneeId===null) return fail(res,400,'Choose an active administrator or verifier','assigneeId');
    try {
      const m=await repo.assignHelpMessage({id,actorId:req.user.id,assigneeId});
      res.json({message:helpView(m,await repo.getUser(m.userId),m.assignedToId?await repo.getUser(m.assignedToId):null)});
    } catch(err) {
      if (['42501','P0002','23514'].includes(err?.code)) return fail(res,err.code==='42501'?403:err.code==='P0002'?404:400,String(err.message||'Assignment rejected'));
      throw err;
    }
  });

  // Restricted administration: member roles are changed through one audited database transaction.
  api.patch('/admin/members/:id/roles', requireAdmin, async (req, res) => {
    const targetUserId = parseId(req.params.id);
    if (targetUserId === null) return fail(res, 404, 'Member not found');
    if (typeof req.body?.isAdmin !== 'boolean' || typeof req.body?.isVerifier !== 'boolean') {
      return fail(res, 400, 'Choose both administrator and verifier roles', 'roles');
    }
    try {
      const member = await repo.setMemberRoles({ actorId:req.user.id, targetUserId,
        isAdmin:req.body.isAdmin, isVerifier:req.body.isVerifier });
      if (!member) return fail(res, 404, 'Member not found');
      res.json({ member });
    } catch (err) {
      if (['42501','P0002','23514'].includes(err?.code)) return fail(res, err.code === '42501' ? 403 : err.code === 'P0002' ? 404 : 409,
        String(err.message || 'Role update rejected').replace(/^Supabase:\s*/, ''));
      throw err;
    }
  });

  api.get('/admin/audit-events', requireAdmin, async (_req, res) => {
    const [roles,support] = await Promise.all([
      repo.listAdminAuditEvents({limit:100}), repo.listSupportAuditEvents({limit:100}),
    ]);
    const events=[...roles,...support].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)).slice(0,100);
    const ids=[...new Set(events.flatMap((e)=>[e.actorId,e.targetUserId]).filter(Boolean))];
    const names=new Map((await repo.getUsers(ids)).map((u)=>[u.id,u.name]));
    res.json({events:events.map((e)=>({...e,actorName:names.get(e.actorId)??'Former member',
      targetName:e.targetUserId?names.get(e.targetUserId)??'Former member':(e.helpMessageId?'Support message #'+e.helpMessageId:'—')}))});
  });

  api.get('/admin/operations', requireAdmin, async (_req, res) => {
    const statuses = ['awaiting_contact','contact_declined','pending_verification','rejected','open','funded','repaid','withdrawn'];
    // Counts come from count queries, not the 200-row member list (06-merge-review-fixes).
    const [members, admins, verifiers, requests, messages, events] = await Promise.all([
      repo.countUsers(), repo.countUsers({ role:'admin' }), repo.countUsers({ role:'verifier' }),
      Promise.all(statuses.map((status) => repo.listRequestsByStatus(status))),
      repo.listHelpMessages(),
      repo.listAdminAuditEvents({ limit:10 }),
    ]);
    const rows = requests.flat();
    res.json({ metrics:{ members, admins, verifiers, requests:rows.length,
      awaitingContact:rows.filter((r)=>r.status==='awaiting_contact').length,
      pendingVerification:rows.filter((r)=>r.status==='pending_verification').length,
      openFunding:rows.filter((r)=>r.status==='open').length, funded:rows.filter((r)=>r.status==='funded').length,
      supportOpen:messages.filter((m)=>!m.resolvedAt).length }, recentAuditEvents:events.length });
  });

  // ---- Owner admin. Every route sits behind requireAdmin. Nothing here sends email (that is Phase C). ----
  // One member view for the merged admin workspace: role fields (security branch) and invite controls (owner admin).
  const memberView = (u, invitesThisMonth = 0) => ({ id: u.id, name: u.name, email: u.email, isAdmin: !!u.isAdmin,
    isVerifier: !!u.isVerifier, inviteLimit: u.inviteLimit ?? null, invitesThisMonth, createdAt: u.createdAt ?? null,
    deletedAt: u.deletedAt ?? null });

  async function invitesThisMonthByInviter() {
    const from = new Date(invites.monthStartIst(now())).getTime();
    const counts = new Map();
    for (const i of await repo.listInvites()) {
      if (i.revokedAt || i.supersededAt || new Date(i.createdAt).getTime() < from) continue;
      counts.set(i.inviterId, (counts.get(i.inviterId) ?? 0) + 1);
    }
    return counts;
  }

  // The single GET /admin/members (merge of both branches): optional ?q= search (name or email), newest first,
  // at most 200 rows, carrying both the role flags and the invite-limit fields.
  api.get('/admin/members', requireAdmin, async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    const [users, counts] = await Promise.all([repo.listUsers({ query, limit: 200 }), invitesThisMonthByInviter()]);
    res.json({ members: users.map((u) => memberView(u, counts.get(u.id) ?? 0)) });
  });

  // Verifier toggle kept for the owner admin page; it writes through the audited role RPC (setMemberRoles), so
  // there is one role writer and every change lands in admin_audit_events.
  api.post('/admin/members/:id/verifier', requireAdmin, async (req, res) => {
    const id = parseId(req.params.id);
    const member = id === null ? null : await repo.getUser(id);
    if (!member || member.deletedAt) return fail(res, 404, 'Member not found');
    const on = req.body?.on;
    if (typeof on !== 'boolean') return fail(res, 400, 'Send on as true or false', 'on');
    if (!on && id === req.user.id) return fail(res, 409, 'You cannot remove your own verifier status');
    try {
      await repo.setMemberRoles({ actorId: req.user.id, targetUserId: id, isAdmin: !!member.isAdmin, isVerifier: on });
    } catch (err) {
      if (['42501','P0002','23514'].includes(err?.code)) return fail(res, err.code === '42501' ? 403 : err.code === 'P0002' ? 404 : 409,
        String(err.message || 'Role update rejected').replace(/^Supabase:\s*/, ''));
      throw err;
    }
    res.json({ member: memberView(await repo.getUser(id)) });
  });

  api.post('/admin/members/:id/invite-limit', requireAdmin, async (req, res) => {
    const id = parseId(req.params.id);
    const member = id === null ? null : await repo.getUser(id);
    if (!member || member.deletedAt) return fail(res, 404, 'Member not found');
    const limit = req.body?.limit;
    if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= 50)) {
      return fail(res, 400, 'The invite limit must be a whole number from 0 to 50, or empty for the default', 'limit');
    }
    res.json({ member: memberView(await repo.setInviteLimit(id, limit)) });
  });

  const adminInviteView = (i, inviter, joined = null) => ({ id: i.id, email: i.email, inviterName: inviter?.name ?? 'Former member',
    joinedEmail: i.acceptedAt ? (joined?.email ?? null) : null, state: invites.inviteState(i, now()), createdAt: i.createdAt, expiresAt: i.expiresAt, acceptedAt: i.acceptedAt ?? null });

  api.get('/admin/invites', requireAdmin, async (_req, res) => {
    const all = await repo.listInvites();
    const inviters = new Map((await repo.getUsers([...new Set(all.map((i) => i.inviterId))])).map((u) => [u.id, u]));
    const joiners = new Map((await repo.getUsers([...new Set(all.map((i) => i.acceptedUserId).filter((x) => x !== null && x !== undefined))])).map((u) => [u.id, u]));
    res.json({ invites: all.map((i) => adminInviteView(i, inviters.get(i.inviterId), joiners.get(i.acceptedUserId))) });
  });

  api.delete('/admin/invites/:id', requireAdmin, async (req, res) => {
    const id = parseId(req.params.id);
    let invite = id === null ? null : await repo.getInvite(id);
    if (!invite) return fail(res, 404, 'Invite not found');
    if (invite.acceptedAt) return fail(res, 409, 'This invite has already been used');
    if (!invite.revokedAt) invite = await repo.updateInvite(invite.id, { revokedAt: now().toISOString() });
    res.json({ invite: adminInviteView(invite, await repo.getUser(invite.inviterId)) });
  });

  api.get('/admin/stats', requireAdmin, async (_req, res) => {
    const all = await repo.listInvites();
    const accepted = all.filter((i) => i.acceptedAt);
    // Activity counts only after the person joined: a request made, or a confirmed contribution.
    const since = new Map();
    for (const i of accepted) if (i.acceptedUserId !== null && i.acceptedUserId !== undefined) since.set(i.acceptedUserId, i.acceptedAt);
    res.json({ invitesSent: all.length, invitesAccepted: accepted.length,
      acceptedWhoMadeOrFunded: (await repo.membersWhoActed([...since].map(([id, at]) => ({ id, since: at })))).length });
  });

  // Requests waiting for verification that cannot reach the approvals they need: eligible verifiers are
  // verifiers other than the borrower and the trusted contact.
  api.get('/admin/verification-gaps', requireAdmin, async (_req, res) => {
    const verifiers = (await repo.listUsers()).filter((u) => u.isVerifier);
    const out = [];
    for (const r of await repo.listRequestsByStatus('pending_verification')) {
      const eligible = verifiers.filter((v) => v.id !== r.borrowerId && v.id !== r.trustedContactId).length;
      if (eligible >= requiredApprovals) continue;
      const borrower = await repo.getUser(r.borrowerId).catch(() => null);
      out.push({ requestId: r.id, borrowerName: borrower?.name ?? 'Former member', purpose: r.purpose,
        eligibleVerifiers: eligible, needed: requiredApprovals });
    }
    res.json({ requests: out });
  });

  // Settle queue (P-34): a payment still waiting (sent or not_received) with no change for 7 IST days.
  const STUCK_DAYS = 7;
  const dayNum = (date) => Math.floor(Date.parse(`${rules.todayIst(date)}T00:00:00Z`) / 864e5);
  const idleDays = (e) => dayNum(now()) - dayNum(new Date(e.updatedAt ?? e.createdAt));
  const isStuck = (e) => (e.status === 'sent' || e.status === 'not_received') && idleDays(e) >= STUCK_DAYS;

  api.get('/admin/stuck', requireAdmin, async (req, res) => {
    const me = req.user.id;
    const requestCache = new Map();
    const requestOf = async (id) => {
      if (!requestCache.has(id)) requestCache.set(id, await repo.getRequest(id));
      return requestCache.get(id);
    };
    const rows = [];
    for (const c of (await repo.listContributionsByStatus(['sent', 'not_received'])).filter(isStuck)) {
      const r = await requestOf(c.requestId);
      if (r) rows.push({ kind: 'contribution', e: c, payerId: c.contributorId, receiverId: r.borrowerId });
    }
    for (const p of (await repo.listRepaymentsByStatus(['sent', 'not_received'])).filter(isStuck)) {
      rows.push({ kind: 'repayment', e: p, payerId: p.payerId, receiverId: p.lenderId });
    }
    const names = new Map((await repo.getUsers([...new Set(rows.flatMap((x) => [x.payerId, x.receiverId]))])).map((u) => [u.id, u.name]));
    const entries = rows.map(({ kind, e, payerId, receiverId }) => ({
      kind, id: e.id, requestId: e.requestId, amountCents: e.amountCents, status: e.status, createdAt: e.createdAt,
      updatedAt: e.updatedAt ?? null, daysWaiting: idleDays(e),
      payerName: names.get(payerId) ?? 'Former member', receiverName: names.get(receiverId) ?? 'Former member',
      isYours: payerId === me || receiverId === me,
    })).sort((a, b) => b.daysWaiting - a.daysWaiting);
    res.json({ entries });
  });

  // Owner settles a stuck entry. confirm marks it received; remove keeps it as status 'removed'. Both need a note.
  // No email in this phase. The write goes through repo.settle* (Supabase: settle_contribution / settle_repayment,
  // migration 0012), which locks the request row and re-checks status, the actor and the cap; the checks here give
  // the friendly messages and the 7-day rule. Settle errors: 42501 -> 403, P0002 -> 404, 23514/55000 -> 409.
  const SETTLE_ERRORS = { '42501': 403, P0002: 404, '23514': 409, '55000': 409, '22023': 400 };
  async function adminSettle(req, res, { getter, settler, label, sides, finish, overCap }) {
    const id = parseId(req.params.id);
    const entry = id === null ? null : await getter(id);
    if (!entry) return fail(res, 404, `${label} not found`);
    const action = req.body?.action;
    if (action !== 'confirm' && action !== 'remove') return fail(res, 400, 'Choose confirm or remove', 'action');
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
    if (note.length < 5 || note.length > 500) return fail(res, 400, 'Write a note of 5 to 500 characters', 'note');
    if (!isStuck(entry)) return fail(res, 409, 'Only a payment still waiting after 7 days can be settled here');
    const r = await repo.getRequest(entry.requestId);
    if (!r) return fail(res, 404, 'Request not found');
    const { payerId, receiverId } = sides(entry, r);
    if (payerId === req.user.id || receiverId === req.user.id) return fail(res, 409, 'You are part of this payment, so someone else must settle it');
    if (action === 'confirm') {
      const blocked = await overCap(r, entry);
      if (blocked) return fail(res, 409, blocked);
    }
    let updated;
    try {
      updated = await settler({ entryId: entry.id, actorId: req.user.id, action, note, at: now().toISOString() });
    } catch (err) {
      const status = SETTLE_ERRORS[err?.code];
      if (!status) throw err;
      const capMsg = err.code === '23514' ? await overCap(r, entry).catch(() => null) : null;
      return fail(res, status, capMsg || String(err.message || `${label} could not be settled`).replace(/^Supabase:\s*/, ''));
    }
    // Removal keeps the row as an audit record (status removed). Every list, total and owed figure leaves it out.
    if (action === 'remove') return res.json({ ok: true, removed: true, id: entry.id });
    await finish(r);
    res.json({ ok: true, removed: false, id: updated.id, status: updated.status, request: { id: r.id, status: (await repo.getRequest(r.id)).status } });
  }

  api.post('/admin/contributions/:id/settle', requireAdmin, async (req, res) => adminSettle(req, res, {
    getter: repo.getContribution, settler: (a) => repo.settleContribution(a), label: 'Contribution',
    sides: (c, r) => ({ payerId: c.contributorId, receiverId: r.borrowerId }),
    finish: (r) => settleFunded(r.id),
    // A not_received entry is not in the totals, so confirming it counts as new money.
    overCap: async (r, c) => {
      const others = rules.fundingTotals((await repo.listContributions(r.id)).filter((x) => x.id !== c.id));
      const room = r.principalCents - others.confirmedCents - others.pendingCents;
      return c.amountCents > room ? `Only ${formatInr(Math.max(0, room))} is still needed` : null;
    },
  }));

  api.post('/admin/repayments/:id/settle', requireAdmin, async (req, res) => adminSettle(req, res, {
    getter: repo.getRepayment, settler: (a) => repo.settleRepayment(a), label: 'Repayment',
    sides: (p) => ({ payerId: p.payerId, receiverId: p.lenderId }),
    finish: (r) => settleRepaid(r.id),
    overCap: async (r, p) => {
      const lent = (await owedFor(r.id)).get(p.lenderId)?.lentCents ?? 0;
      const others = (await repo.listRepayments(r.id)).filter((x) => x.lenderId === p.lenderId && x.id !== p.id && (x.status === 'sent' || x.status === 'confirmed'))
        .reduce((t, x) => t + x.amountCents, 0);
      return p.amountCents > lent - others ? `Only ${formatInr(Math.max(0, lent - others))} can still be repaid to this lender` : null;
    },
  }));

  api.post('/me/accept-terms', async (req, res) => {
    // Idempotent: a second call keeps the first timestamp.
    const updated = req.user.termsAcceptedAt ? req.user : await repo.updateUser(req.user.id, { termsAcceptedAt: now().toISOString() });
    res.json({ user: publicUser(updated, req.user.id) });
  });

  api.post('/me/welcomed', async (req, res) => {
    const updated = req.user.welcomedAt ? req.user : await repo.updateUser(req.user.id, { welcomedAt: now().toISOString() });
    res.json({ user: publicUser(updated, req.user.id) });
  });

  // Empty query returns your mutual connections (used for the trusted-contact picker). Two or more characters searches all members.
  api.get('/users', async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (q.length === 0) {
      const conn = await repo.connections(req.user.id);
      const ids = conn.following.filter((id) => rules.isMutual(conn, id));
      const users = (await repo.getUsers(ids)).filter((u) => !u.deletedAt);
      return res.json({ users: users.map((u) => publicUser(u, req.user.id)) });
    }
    if (q.length < 2) return res.json({ users: [] });
    const users = (await repo.searchUsers(q, req.user.id)).filter((u) => !u.deletedAt);
    res.json({ users: users.slice(0, 20).map((u) => publicUser(u, req.user.id)) });
  });

  api.get('/users/:id', async (req, res) => {
    const uid = parseId(req.params.id);
    const u = uid === null ? null : await repo.getUser(uid);
    if (!u) return fail(res, 404, 'User not found');
    const out = publicUser(u, req.user.id);
    // Trust history is for the member and their mutual connections only.
    if (!u.deletedAt && (u.id === req.user.id || rules.isMutual(await repo.connections(req.user.id), u.id))) out.trust = await trustOf(u);
    res.json({ user: out });
  });

  api.post('/follows', async (req, res) => {
    const followeeId = Number(req.body?.userId);
    if (!Number.isInteger(followeeId)) return fail(res, 400, 'userId is required', 'userId');
    if (followeeId === req.user.id) return fail(res, 400, 'You cannot follow yourself', 'userId');
    const target = await repo.getUser(followeeId);
    if (!target || target.deletedAt) return fail(res, 404, 'User not found');
    await repo.addFollow(req.user.id, followeeId);
    res.status(201).json({ ok: true });
  });

  api.delete('/follows/:userId', async (req, res) => {
    const followeeId = parseId(req.params.userId);
    if (followeeId === null) return fail(res, 404, 'User not found');
    await repo.removeFollow(req.user.id, followeeId);
    res.json({ ok: true });
  });

  api.get('/connections', async (req, res) => {
    const { following, followers } = await repo.connections(req.user.id);
    const followingSet = new Set(following);
    const mutualIds = followers.filter((id) => followingSet.has(id));
    const load = async (ids) => (await Promise.all(ids.map((id) => repo.getUser(id))))
      .filter((u) => u && !u.deletedAt).map((u) => publicUser(u, req.user.id));
    res.json({ following: await load(following), followers: await load(followers), mutual: await load(mutualIds) });
  });

  api.post('/invites', async (req, res) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Enter a valid email', 'email');
    if (email === String(req.user.email ?? '').toLowerCase() || (await repo.findUserByEmail(email))) {
      return fail(res, 409, 'This person is already a member', 'email');
    }
    const limit = req.user.inviteLimit ?? invites.DEFAULT_MONTHLY_INVITES;
    const used = await repo.countInvitesSince(req.user.id, invites.monthStartIst(now()));
    if (used >= limit) return fail(res, 429, 'You have used all your invites this month');
    const { token, tokenHash } = invites.newToken();
    const created = await repo.createInvite({
      inviterId: req.user.id, email, tokenHash,
      expiresAt: new Date(now().getTime() + invites.INVITE_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      createdAt: now().toISOString(),
    });
    const link = `${appUrl.replace(/\/+$/, '')}/app/#join=${token}`;
    const whatsappUrl = `https://wa.me/?text=${encodeURIComponent(`${req.user.name} invited you to join Funds For Family: ${link}`)}`;
    await safeMail({
      to: email,
      subject: `${req.user.name} invited you to Funds For Family`,
      html: `<p>${escapeHtml(req.user.name)} invited you to join Funds For Family.</p><p><a href="${escapeHtml(link)}">Accept the invitation</a></p>`,
    });
    res.status(201).json({
      invite: { id: created.id, email, expiresAt: created.expiresAt },
      link, whatsappUrl, remainingThisMonth: limit - used - 1,
    });
  });

  api.get('/invites', async (req, res) => {
    const asOf = now();
    const mine = await repo.listInvitesByInviter(req.user.id);
    res.json({ invites: mine.map((i) => ({
      id: i.id, email: i.email, createdAt: i.createdAt, expiresAt: i.expiresAt, state: invites.inviteState(i, asOf),
    })) });
  });

  api.delete('/invites/:id', async (req, res) => {
    const inviteId = parseId(req.params.id);
    const invite = inviteId === null ? null : await repo.getInvite(inviteId);
    if (!invite || invite.inviterId !== req.user.id) return fail(res, 404, 'Invite not found');
    if (invite.acceptedAt) return fail(res, 409, 'This invite has already been used');
    if (!invite.revokedAt) await repo.updateInvite(invite.id, { revokedAt: now().toISOString() });
    res.json({ ok: true });
  });

  // Your own requests (any status) plus those of mutual connections once open, funded or repaid.
  api.get('/feed', async (req, res) => {
    const conn = await repo.connections(req.user.id);
    const mutualIds = conn.following.filter((id) => rules.isMutual(conn, id));
    const [own, theirs] = await Promise.all([
      repo.listRequestsByBorrowers([req.user.id]),
      repo.listRequestsByBorrowers(mutualIds, { statuses: ['open', 'funded', 'repaid'] }),
    ]);
    const rows = [...own, ...theirs].sort((a, b) => b.id - a.id);
    const items = await Promise.all(rows.map(async (r) => {
      const contributions = await repo.listContributions(r.id);
      const totals = rules.fundingTotals(contributions);
      const isLender = contributions.some((c) => c.contributorId === req.user.id);
      return { ...summarise(r, now(), req.user.id, isLender), totals, raisedCents: totals.confirmedCents };
    }));
    res.json({ requests: items });
  });

  // What needs the caller's attention, plus their requests and their lending.
  api.get('/home', async (req, res) => {
    const me = req.user.id;
    const asOf = now();
    const mine = await repo.listRequestsForMember(me);
    const seen = new Set(mine.map((r) => r.id));
    const needsYou = [];
    const myRequests = [];
    const myLending = [];
    const myTrustedContactRequests = [];
    for (const r of mine) {
      const [contribs, repays, verifs] = await Promise.all([repo.listContributions(r.id), repo.listRepayments(r.id), repo.listVerifications(r.id)]);
      const totals = rules.fundingTotals(contribs);
      const need = (kind, extra = {}) => needsYou.push({ kind, requestId: r.id, ...extra });
      if (r.borrowerId === me) {
        myRequests.push({ ...summarise(r, asOf, me, contribs.some((c) => c.contributorId === me)), totals, raisedCents: totals.confirmedCents });
        if (r.status === 'contact_declined') need('repick_contact', { otherUserId: r.trustedContactId });
        if (r.status === 'open') {
          for (const c of contribs.filter((x) => x.status === 'sent')) {
            need('confirm_contribution', { entryId: c.id, amountCents: c.amountCents, fromUserId: c.contributorId, otherUserId: c.contributorId });
          }
        }
      }
      if (r.trustedContactId === me && r.status === 'awaiting_contact') need('contact_decision', { otherUserId: r.borrowerId });
      const daysUntilDue = Math.floor((Date.parse(`${r.repaymentDate}T00:00:00Z`) - Date.parse(`${rules.todayIst(asOf)}T00:00:00Z`)) / 86400000);
      if ((r.borrowerId === me || r.trustedContactId === me) && ['open', 'funded'].includes(r.status) && [7, 1].includes(daysUntilDue)) {
        need('due_reminder', { dueInDays: daysUntilDue, otherUserId: r.borrowerId === me ? r.trustedContactId : r.borrowerId });
      }
      if (r.trustedContactId === me && ['pending_verification', 'open', 'funded', 'repaid'].includes(r.status)) {
        myTrustedContactRequests.push({ ...summarise(r, asOf, me, contribs.some((c) => c.contributorId === me)), totals, raisedCents: totals.confirmedCents });
      }
      if (r.borrowerId === me && r.status === 'awaiting_contact' && Number.isFinite(Date.parse(r.createdAt)) && asOf.getTime() - Date.parse(r.createdAt) >= 7 * 24 * 60 * 60 * 1000) need('repick_contact', { otherUserId: r.trustedContactId, reason: 'no_response' });
      if (r.status === 'pending_verification' && req.user.isVerifier && r.borrowerId !== me && r.trustedContactId !== me
        && !verifs.some((v) => v.verifierId === me)) need('verify', { otherUserId: r.borrowerId });
      for (const c of contribs.filter((x) => x.contributorId === me && x.status === 'not_received')) {
        need('fix_contribution', { entryId: c.id, amountCents: c.amountCents, otherUserId: r.borrowerId });
      }
      for (const p of repays) {
        if (p.lenderId === me && p.status === 'sent') need('confirm_repayment', { entryId: p.id, amountCents: p.amountCents, fromUserId: p.payerId, otherUserId: p.payerId });
        if (p.payerId === me && p.status === 'not_received') need('fix_repayment', { entryId: p.id, amountCents: p.amountCents, otherUserId: p.lenderId });
      }
      if (contribs.some((c) => c.contributorId === me)) {
        const owed = rules.owedByLender(contribs.map((c) => ({ ...c, lenderId: c.contributorId })), repays).get(me)
          ?? { lentCents: 0, repaidCents: 0, pendingRepayCents: 0, owedCents: 0 };
        myLending.push({ ...summarise(r, asOf, me, true), totals, myLentCents: owed.lentCents, myRepaidCents: owed.repaidCents, myOwedCents: owed.owedCents });
      }
    }
    // A verifier also sees requests waiting for a decision they have not made.
    if (req.user.isVerifier) {
      for (const r of await repo.listRequestsByStatus('pending_verification')) {
        if (seen.has(r.id) || r.borrowerId === me || r.trustedContactId === me) continue;
        needsYou.push({ kind: 'verify', requestId: r.id, otherUserId: r.borrowerId });
      }
    }
    // The counterparty's display name only (otherUserId is who the item is about), so the home page can say who. No email or UPI.
    const nameCache = new Map();
    const nameOf = async (id) => {
      if (id === null || id === undefined) return null;
      if (!nameCache.has(id)) nameCache.set(id, (await repo.getUser(id).catch(() => null))?.name ?? null);
      return nameCache.get(id);
    };
    for (const n of needsYou) n.otherName = await nameOf(n.otherUserId);
    res.json({ needsYou, myRequests, myLending, myTrustedContactRequests });
  });

  // The member's ledger. Built from every request they take part in (listRequestsForMember): as borrower, trusted
  // contact, lender, repayment payer or lender, or verifier.
  api.get('/activity', async (req, res) => {
    const me = req.user.id;
    const asOf = now();
    const requests = await repo.listRequestsForMember(me);
    const details = await Promise.all(requests.map(async (r) => ({
      r,
      verifs: await repo.listVerifications(r.id),
      contribs: await repo.listContributions(r.id),
      repays: await repo.listRepayments(r.id),
    })));
    const total = (list) => list.reduce((s, x) => s + x.amountCents, 0);
    const row = (r, myRole, myAmountCents, contribs = []) => ({
      requestId: r.id,
      purpose: r.purpose,
      status: (() => { const status = rules.effectiveStatus(r, asOf); const involved = r.borrowerId === me || r.trustedContactId === me || contribs.some((c) => c.contributorId === me); return status === 'overdue' && !involved ? 'funded' : status; })(),
      principalCents: r.principalCents,
      repaymentDate: r.repaymentDate,
      myRole,
      myAmountCents,
    });
    const out = { borrowing: [], lending: [], repayments: { made: [], received: [] }, roles: { trustedContact: [], verifier: [] } };
    for (const { r, verifs, contribs, repays } of details) {
      const confirmedRepays = repays.filter((p) => p.status === 'confirmed');
      const myPaid = total(confirmedRepays.filter((p) => p.payerId === me));
      const myLent = total(contribs.filter((c) => c.contributorId === me && c.status === 'confirmed'));
      const myReceived = total(confirmedRepays.filter((p) => p.lenderId === me));
      if (r.borrowerId === me) out.borrowing.push(row(r, 'borrower', myPaid, contribs));
      if (myLent > 0) {
        out.lending.push(row(r, 'lender', myLent, contribs));
        if (myReceived > 0) out.repayments.received.push(row(r, 'lender', myReceived, contribs));
      }
      if (myPaid > 0) out.repayments.made.push(row(r, 'payer', myPaid, contribs));
      if (r.trustedContactId === me) out.roles.trustedContact.push(row(r, 'trustedContact', 0, contribs));
      if (verifs.some((v) => v.verifierId === me)) out.roles.verifier.push(row(r, 'verifier', 0, contribs));
    }
    res.json(out);
  });

  // Load a request and refuse (404) unless the caller may see it. Returns null after responding.
  async function visibleRequest(req, res, rawId = req.params.id) {
    const id = parseId(rawId);
    const r = id !== null ? await repo.getRequest(id) : null;
    if (!r) { fail(res, 404, 'Request not found'); return null; }
    const me = req.user;
    const [conn, contribs] = await Promise.all([repo.connections(me.id), repo.listContributions(r.id)]);
    const seen = rules.canSeeRequest({
      viewerId: me.id, request: r,
      isMutualWithBorrower: rules.isMutual(conn, r.borrowerId),
      isLender: contribs.some((c) => c.contributorId === me.id),
      viewerIsVerifier: !!me.isVerifier,
    });
    if (!seen) { fail(res, 404, 'Request not found'); return null; }
    return r;
  }

  // Checks for naming a trusted contact. Returns an error { status, error, field } or null.
  async function contactProblem(borrowerId, contactId) {
    if (!Number.isInteger(contactId) || !(await repo.getUser(contactId))) {
      return { status: 400, error: 'Choose a trusted contact', field: 'trustedContactId' };
    }
    const check = rules.checkTrustedContact({
      borrowerId, contactId,
      isMutual: rules.isMutual(await repo.connections(borrowerId), contactId),
      contactActiveCount: await repo.countActiveAsContact(contactId),
    });
    return check.ok ? null : { status: 409, error: check.reason, field: 'trustedContactId' };
  }

  async function mailTrustedContact(borrower, contactId, r) {
    const contact = await repo.getUser(contactId);
    if (!contact?.email) return;
    const link = `${appUrl.replace(/\/+$/, '')}/app/`;
    await safeMail({
      to: contact.email,
      subject: `${borrower.name} named you as their trusted contact`,
      html: `<p>${escapeHtml(borrower.name)} asked for ${formatInr(r.principalCents)} and named you as their trusted contact.</p>`
        + `<p>Your role is to stay informed and decide whether you are comfortable being named. You are not a guarantor and have no obligation to repay this request.</p>`
        + `<p>Please accept or decline in the app: <a href="${escapeHtml(link)}">open Funds For Family</a>.</p>`,
    });
  }

  api.post('/requests', async (req, res) => {
    const { errors, value } = rules.validateRequest(req.body, { borrowerId: req.user.id, now: now() });
    const first = Object.keys(errors)[0];
    if (first) return fail(res, 400, errors[first], first);
    const active = rules.checkCanCreateRequest({ borrowerActiveCount: await repo.countActiveByBorrower(req.user.id) });
    if (!active.ok) return fail(res, 409, active.reason);
    const problem = await contactProblem(req.user.id, value.trustedContactId);
    if (problem) return fail(res, problem.status, problem.error, problem.field);
    let created;
    try {
      created = await repo.createRequest({
        borrowerId: req.user.id,
        trustedContactId: value.trustedContactId,
        purpose: value.purpose,
        category: value.category,
        principalCents: value.principalCents,
        repaymentDate: value.repaymentDate,
        status: 'awaiting_contact',
        createdAt: now().toISOString(),
      });
    } catch (err) {
      // The one-active-request unique index fired: a double submit. Answer as the normal rule would.
      if (err?.code === '23505') return fail(res, 409, rules.checkCanCreateRequest({ borrowerActiveCount: 1 }).reason);
      throw err;
    }
    await mailTrustedContact(req.user, value.trustedContactId, created);
    res.status(201).json({ request: summarise(created, now(), req.user.id) });
  });

  api.get('/requests/:id', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (r) res.json({ request: await detail(r, req.user.id) });
  });

  api.post('/requests/:id/contact-decision', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    if (r.trustedContactId !== req.user.id) return fail(res, 403, 'Only the trusted contact can answer this');
    const decision = req.body?.decision;
    if (decision !== 'accept' && decision !== 'decline') return fail(res, 400, 'decision must be accept or decline', 'decision');
    if (r.status !== 'awaiting_contact') return fail(res, 409, 'This request is not waiting for your answer');
    await repo.updateRequest(r.id, {
      status: decision === 'accept' ? 'pending_verification' : 'contact_declined',
      contactDecidedAt: now().toISOString(),
    });
    res.json({ request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/requests/:id/trusted-contact', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    if (r.borrowerId !== req.user.id) return fail(res, 403, 'Only the borrower can choose a trusted contact');
    const noResponseForSevenDays = r.status === 'awaiting_contact' && Number.isFinite(Date.parse(r.createdAt))
      && now().getTime() - Date.parse(r.createdAt) >= 7 * 24 * 60 * 60 * 1000;
    if (r.status !== 'contact_declined' && !noResponseForSevenDays) return fail(res, 409, 'Choose a new trusted contact after a decline or 7 days without a response');
    const contactId = Number(req.body?.userId);
    if (contactId === r.trustedContactId) {
      return fail(res, 409, 'Choose someone other than the person who declined', 'trustedContactId');
    }
    const problem = await contactProblem(req.user.id, contactId);
    if (problem) return fail(res, problem.status, problem.error, problem.field);
    const updated = await repo.updateRequest(r.id, { trustedContactId: contactId, status: 'awaiting_contact', contactDecidedAt: null });
    await mailTrustedContact(req.user, contactId, updated);
    res.json({ request: await detail(updated, req.user.id) });
  });

  api.post('/requests/:id/verify', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    const { errors, value } = rules.validateVerification({ decision: req.body?.decision, reason: req.body?.reason ?? req.body?.note });
    const first = Object.keys(errors)[0];
    if (first) return fail(res, 400, errors[first], first);
    const check = rules.canVerify({ verifier: req.user, borrowerId: r.borrowerId, trustedContactId: r.trustedContactId, status: r.status });
    if (!check.ok) return fail(res, 403, check.reason);
    await repo.addVerification({ requestId: r.id, verifierId: req.user.id, decision: value.decision, note: value.reason ?? '', createdAt: now().toISOString() });
    const outcome = rules.verificationOutcome(await repo.listVerifications(r.id), requiredApprovals);
    if (outcome !== 'pending') {
      const approved = outcome === 'approved';
      const patch = { status: approved ? 'open' : 'rejected', decidedAt: now().toISOString() };
      let reason = '';
      if (!approved) {
        reason = value.reason ?? (await repo.listVerifications(r.id)).find((v) => v.decision === 'reject')?.note ?? '';
        patch.rejectionReason = reason;
      }
      await repo.updateRequest(r.id, patch);
      // The decision is saved. A failed lookup or email must not turn it into a 500.
      await mailLender(r.borrowerId,
        approved ? 'Your Funds For Family request was approved' : 'Your Funds For Family request was not approved',
        approved
          ? `<p>Your request for ${formatInr(r.principalCents)} was <strong>approved and is open for funding</strong>.</p>`
          : `<p>Your request for ${formatInr(r.principalCents)} was <strong>not approved</strong> by the verification team.</p><p>Reason: ${escapeHtml(reason)}</p>`);
    }
    res.json({ request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/requests/:id/withdraw', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    if (r.borrowerId !== req.user.id) return fail(res, 403, 'Only the borrower can withdraw this request');
    if (!['awaiting_contact', 'contact_declined', 'pending_verification', 'open'].includes(r.status)) {
      return fail(res, 409, 'This request can no longer be withdrawn');
    }
    const { confirmedCents } = rules.fundingTotals(await repo.listContributions(r.id));
    if (confirmedCents > 0) return fail(res, 409, 'Someone has already lent money on this request, so it cannot be withdrawn');
    await repo.updateRequest(r.id, { status: 'withdrawn', withdrawnAt: now().toISOString() });
    await mailSentLenders(r, 'withdrawn');
    res.json({ request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/requests/:id/close', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    if (r.borrowerId !== req.user.id) return fail(res, 403, 'Only the borrower can close this request');
    if (r.status !== 'open') return fail(res, 409, 'Only an open request can be closed');
    const { confirmedCents } = rules.fundingTotals(await repo.listContributions(r.id));
    if (confirmedCents <= 0) return fail(res, 409, 'Nothing has been lent yet. Withdraw the request instead.');
    await repo.updateRequest(r.id, { status: 'funded', fundedCents: confirmedCents, fundedAt: now().toISOString() });
    await mailSentLenders(r, 'closed');
    res.json({ request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  // ---- Contributions: the lender marks "sent", the borrower confirms "received" ----
  const contributionJson = (c) => ({
    id: c.id, requestId: c.requestId, contributorId: c.contributorId, amountCents: c.amountCents,
    utr: c.utr ?? null, status: c.status, createdAt: c.createdAt, confirmedAt: c.confirmedAt ?? null,
  });

  // P-46 (owner, 2026-11-27): a UTR is optional when marking money sent (P-22 stands), but a UTR that is given is
  // recorded at most once per request. Empty or null means "no UTR".
  const UTR_TAKEN_MSG = 'This UPI reference is already recorded on this request';

  // Parses an optional UTR from a body. Returns { utr } (null when absent or empty) or { error }.
  function readUtr(body) {
    const raw = body?.utr;
    const text = typeof raw === 'string' ? raw.trim() : raw;
    if (raw === undefined || raw === null || text === '') return { utr: null };
    return rules.validateUtr(text) ? { utr: text } : { error: 'A UPI reference is 6 to 35 letters or digits' };
  }

  // A UTR identifies one bank transfer, so it is recorded at most once per request (case-insensitive).
  // `except` names the entry being corrected, which may keep its own UTR.
  async function utrTakenOnRequest(requestId, utr, except = null) {
    const want = utr.toUpperCase();
    const [contribs, repays] = await Promise.all([repo.listContributions(requestId), repo.listRepayments(requestId)]);
    const same = (kind) => (x) => x.utr && x.utr.toUpperCase() === want
      && !(except && except.kind === kind && except.id === x.id);
    return contribs.some(same('contribution')) || repays.some(same('repayment'));
  }

  // Load an entry (contribution or repayment) on a request the caller can see (404 otherwise).
  // Returns { entry, r } or null after responding.
  async function loadEntry(req, res, getter, label) {
    const id = parseId(req.params.id);
    const entry = id !== null ? await getter(id) : null;
    if (!entry || entry.status === 'removed') { fail(res, 404, `${label} not found`); return null; }
    const r = await visibleRequest(req, res, entry.requestId);
    if (!r) return null;
    return { entry, r };
  }

  // Parses a correction body: a new amount and/or UPI reference. Returns { patch, amountCents } or { error, field }.
  function readEntryPatch(body, currentCents) {
    const hasAmount = body?.amount !== undefined;
    const hasUtr = body?.utr !== undefined;
    if (!hasAmount && !hasUtr) return { error: 'Give a new amount or UPI reference', field: 'amount' };
    const patch = { status: 'sent', updatedAt: now().toISOString() };
    let amountCents = currentCents;
    if (hasAmount) {
      const parsed = parseRupees(body.amount);
      if (parsed.error) return { error: parsed.error, field: 'amount' };
      amountCents = parsed.paise;
      patch.amountCents = amountCents;
    }
    if (hasUtr) {
      const u = readUtr(body);
      if (u.error) return { error: u.error, field: 'utr' };
      patch.utr = u.utr;
    }
    return { patch, amountCents };
  }

  // Never lets an email problem fail a change that is already saved.
  async function mailLender(lenderId, subject, html) {
    try {
      const lender = await repo.getUser(lenderId);
      if (lender?.email) await safeMail({ to: lender.email, subject, html });
    } catch (err) { logger.error('mail failed', err?.message); }
  }

  // Tell every lender with a "sent" entry that it is not counted (request withdrawn or closed).
  async function mailSentLenders(r, verb) {
    let sentRows = [];
    try { sentRows = (await repo.listContributions(r.id)).filter((c) => c.status === 'sent'); } catch (err) { logger.error('mail failed', err?.message); }
    for (const c of sentRows) {
      await mailLender(c.contributorId, `A request you sent money to was ${verb}`,
        `<p>The request you sent ${formatInr(c.amountCents)} to was ${verb}. Your ${formatInr(c.amountCents)} marked as sent is not counted.</p>`
        + `<p>You can remove it in the app: ${appLink()}.</p>`);
    }
  }

  // Race guard. Two requests can both pass the cap check before either writes. After writing, re-read the rows in
  // id order (first come, first served); if our own row now sits over the cap it loses. Returns the 409 message or null.
  async function contributionOverCap(r, rowId) {
    const rows = await repo.listContributions(r.id);
    if (!rules.exceedsCapAtRow(rows, rowId, r.principalCents)) return null;
    const others = rules.fundingTotals(rows.filter((x) => x.id !== rowId));
    return `Only ${formatInr(Math.max(0, r.principalCents - others.confirmedCents - others.pendingCents))} is still needed`;
  }

  async function repaymentOverCap(r, lenderId, rowId) {
    const owed = (await owedFor(r.id)).get(lenderId);
    const rows = (await repo.listRepayments(r.id)).filter((x) => x.lenderId === lenderId);
    if (!rules.exceedsCapAtRow(rows, rowId, owed?.lentCents ?? 0)) return null;
    const others = rows.filter((x) => x.id !== rowId && (x.status === 'sent' || x.status === 'confirmed')).reduce((t, x) => t + x.amountCents, 0);
    return `Only ${formatInr(Math.max(0, (owed?.lentCents ?? 0) - others))} can still be repaid to this lender`;
  }

  // Idempotent create (I-1, 06-merge-review-fixes): with an Idempotency-Key header, a key this member already used is
  // looked up BEFORE the UTR and cap pre-checks, because a committed first call makes those fail on a retry. Same body
  // -> { entry } to replay as the first success; different body -> the refusal the record RPC gives (409). Without a
  // header a fresh key is generated and nothing is replayed. Returns { idempotencyKey, entry?, error?, status? }.
  async function idempotentReplay(req, operation, sameBody) {
    const header = req.get('idempotency-key');
    const idempotencyKey = header || randomUUID();
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) return { idempotencyKey, status: 400, error: 'Invalid idempotency key' };
    if (!header) return { idempotencyKey };
    const saved = await repo.findIdempotentEntry({ operation, actorId: req.user.id, idempotencyKey });
    if (!saved) return { idempotencyKey };
    if (sameBody(saved)) return { idempotencyKey, entry: saved };
    const kind = operation === 'repayment.create' ? 'repayment' : 'contribution';
    return { idempotencyKey, status: 409, error: `This idempotency key was already used for a different ${kind}` };
  }

  // A confirmation can be retried after the request update failed, so every confirm re-checks the transition.
  async function settleFunded(requestId) {
    const { confirmedCents } = rules.fundingTotals(await repo.listContributions(requestId));
    const current = await repo.getRequest(requestId);
    if (confirmedCents >= current.principalCents && current.status === 'open') {
      await repo.updateRequest(requestId, { status: 'funded', fundedCents: current.principalCents, fundedAt: now().toISOString() });
    }
  }

  async function settleRepaid(requestId) {
    const current = await repo.getRequest(requestId);
    if (current.status === 'funded' && rules.isFullyRepaid(await owedFor(requestId))) {
      await repo.updateRequest(requestId, { status: 'repaid', repaidAt: now().toISOString() });
    }
  }

  api.post('/requests/:id/contributions', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    const mutual = rules.isMutual(await repo.connections(req.user.id), r.borrowerId);
    const parsed = parseRupees(req.body?.amount);
    if (parsed.error) return fail(res, 400, parsed.error, 'amount');
    const u = readUtr(req.body);
    if (u.error) return fail(res, 400, u.error, 'utr');
    const idem = await idempotentReplay(req, 'contribution.create',
      (e) => e.requestId === r.id && e.amountCents === parsed.paise && (e.utr ?? null) === u.utr);
    if (idem.error) return fail(res, idem.status, idem.error);
    if (idem.entry) {
      return res.status(201).json({ contribution: contributionJson(idem.entry), request: await detail(await repo.getRequest(r.id), req.user.id) });
    }
    if (u.utr && await utrTakenOnRequest(r.id, u.utr)) return fail(res, 409, UTR_TAKEN_MSG, 'utr');
    const totals = rules.fundingTotals(await repo.listContributions(r.id));
    const check = rules.checkContribution({
      amountCents: parsed.paise, principalCents: r.principalCents, totals,
      contributorId: req.user.id, borrowerId: r.borrowerId, isMutual: mutual, status: r.status,
      repaymentDate: r.repaymentDate, now: now(),
    });
    if (!check.ok) return fail(res, 409, check.reason);
    const { idempotencyKey } = idem;
    let created;
    try {
      created = await repo.recordContribution({
        requestId: r.id, contributorId: req.user.id, amountCents: parsed.paise, utr: u.utr, idempotencyKey, at: now().toISOString(),
      });
    } catch (err) {
      if (err?.code === '23505') return fail(res, 409, UTR_TAKEN_MSG, 'utr');
      if (['P0001', '22023'].includes(err?.code)) return fail(res, 409, String(err.message || 'Contribution could not be recorded').replace(/^Supabase:\s*/, ''));
      throw err;
    }
    const borrower = await repo.getUser(r.borrowerId).catch(() => null);
    if (borrower?.email) {
      await safeMail({
        to: borrower.email,
        subject: `${req.user.name} says they sent ${formatInr(parsed.paise)}. Please confirm.`,
        html: `<p>${escapeHtml(req.user.name)} says they sent you ${formatInr(parsed.paise)}.</p>`
          + `<p>Once the money reaches you, please confirm it in the app: ${appLink()}.</p>`,
      });
    }
    res.status(201).json({ contribution: contributionJson(created), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/contributions/:id/confirm', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getContribution, 'Contribution');
    if (!loaded) return;
    const { entry: c, r } = loaded;
    if (r.borrowerId !== req.user.id) return fail(res, 403, 'Only the borrower can confirm that money arrived');
    if (c.status === 'confirmed') {
      await settleFunded(r.id);
      return res.json({ contribution: contributionJson(c), request: await detail(await repo.getRequest(r.id), req.user.id) });
    }
    if (c.status !== 'sent') return fail(res, 409, 'Only an entry marked as sent can be confirmed');
    if (r.status !== 'open') return fail(res, 409, 'This request is no longer open');
    const updated = await repo.updateContribution(c.id, { status: 'confirmed', confirmedAt: now().toISOString(), updatedAt: now().toISOString() });
    // Recompute from fresh rows so two quick confirmations cannot both miss the total.
    await settleFunded(r.id);
    await mailLender(c.contributorId, `${req.user.name} confirmed your ${formatInr(c.amountCents)}`,
      `<p>${escapeHtml(req.user.name)} confirmed they received your ${formatInr(c.amountCents)}. Thank you for helping.</p>`);
    res.json({ contribution: contributionJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/contributions/:id/not-received', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getContribution, 'Contribution');
    if (!loaded) return;
    const { entry: c, r } = loaded;
    if (r.borrowerId !== req.user.id) return fail(res, 403, 'Only the borrower can say money did not arrive');
    if (c.status !== 'sent') return fail(res, 409, 'Only an entry marked as sent can be marked not received');
    const updated = await repo.updateContribution(c.id, { status: 'not_received', updatedAt: now().toISOString() });
    await mailLender(c.contributorId, `${req.user.name} has not received your ${formatInr(c.amountCents)}`,
      `<p>${escapeHtml(req.user.name)} says your ${formatInr(c.amountCents)} has not arrived.</p>`
      + `<p>Please check the amount and UPI reference and correct them in the app, or remove the entry: ${appLink()}.</p>`);
    res.json({ contribution: contributionJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.patch('/contributions/:id', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getContribution, 'Contribution');
    if (!loaded) return;
    const { entry: c, r } = loaded;
    if (c.contributorId !== req.user.id) return fail(res, 403, 'Only the person who sent this can change it');
    if (c.status !== 'not_received') return fail(res, 409, 'You can correct an entry only after the borrower marked it not received');
    const edit = readEntryPatch(req.body, c.amountCents);
    if (edit.error) return fail(res, 400, edit.error, edit.field);
    const { patch, amountCents } = edit;
    const check = rules.checkContribution({
      amountCents, principalCents: r.principalCents, totals: rules.fundingTotals(await repo.listContributions(r.id)),
      contributorId: req.user.id, borrowerId: r.borrowerId,
      isMutual: rules.isMutual(await repo.connections(req.user.id), r.borrowerId), status: r.status,
    });
    if (!check.ok) return fail(res, 409, check.reason);
    // A corrected entry is "sent" again. Its UTR stays optional (P-46): a body utr of null/"" clears it, an omitted utr
    // keeps the old one, and a UTR that is present must not be used by another entry on this request.
    const utr = 'utr' in patch ? patch.utr : (c.utr ?? null);
    if (utr && await utrTakenOnRequest(r.id, utr, { kind: 'contribution', id: c.id })) return fail(res, 409, UTR_TAKEN_MSG, 'utr');
    let updated;
    try {
      updated = await repo.reviseContribution({ entryId: c.id, actorId: req.user.id, amountCents, utr, at: now().toISOString() });
    } catch (err) {
      if (err?.code === '23505') return fail(res, 409, UTR_TAKEN_MSG, 'utr');
      if (['P0001', '22023'].includes(err?.code)) return fail(res, 409, String(err.message || 'Contribution could not be corrected').replace(/^Supabase:\s*/, ''));
      throw err;
    }
    res.json({ contribution: contributionJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.delete('/contributions/:id', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getContribution, 'Contribution');
    if (!loaded) return;
    const { entry: c, r } = loaded;
    if (c.contributorId !== req.user.id) return fail(res, 403, 'Only the person who sent this can remove it');
    if (c.status === 'confirmed') return fail(res, 409, 'The borrower already confirmed this, so it cannot be removed');
    await repo.deleteContribution(c.id);
    res.json({ ok: true, request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  // ---- Repayments: the payer marks "sent" to one lender, that lender confirms "received" ----
  const repaymentJson = (p) => ({
    id: p.id, requestId: p.requestId, payerId: p.payerId, lenderId: p.lenderId, amountCents: p.amountCents,
    utr: p.utr ?? null, status: p.status, createdAt: p.createdAt, confirmedAt: p.confirmedAt ?? null,
  });

  // What each lender is still owed. Contributions name their lender as contributorId.
  async function owedFor(requestId) {
    const [contribs, repays] = await Promise.all([repo.listContributions(requestId), repo.listRepayments(requestId)]);
    return rules.owedByLender(contribs.map((c) => ({ ...c, lenderId: c.contributorId })), repays);
  }

  api.post('/requests/:id/repayments', async (req, res) => {
    const r = await visibleRequest(req, res);
    if (!r) return;
    if (req.user.id !== r.borrowerId && req.user.id !== r.trustedContactId) {
      return fail(res, 403, 'Only the borrower or trusted contact can record a repayment');
    }
    const rawLender = req.body?.lenderId;
    const lenderId = Number(rawLender);
    if (!(typeof rawLender === 'number' || /^\d+$/.test(rawLender ?? '')) || !Number.isInteger(lenderId)) {
      return fail(res, 400, 'Choose who you are repaying', 'lenderId');
    }
    const parsed = parseRupees(req.body?.amount);
    if (parsed.error) return fail(res, 400, parsed.error, 'amount');
    const u = readUtr(req.body);
    if (u.error) return fail(res, 400, u.error, 'utr');
    // A retry of a committed repayment replays it, even once the request is repaid or the lender's cap is full.
    const idem = await idempotentReplay(req, 'repayment.create',
      (e) => e.requestId === r.id && e.lenderId === lenderId && e.amountCents === parsed.paise && (e.utr ?? null) === u.utr);
    if (idem.error) return fail(res, idem.status, idem.error);
    if (idem.entry) {
      return res.status(201).json({ repayment: repaymentJson(idem.entry), request: await detail(await repo.getRequest(r.id), req.user.id) });
    }
    if (r.status !== 'funded') return fail(res, 409, 'Repayments can be recorded only for funded requests');
    if (u.utr && await utrTakenOnRequest(r.id, u.utr)) return fail(res, 409, UTR_TAKEN_MSG, 'utr');
    const check = rules.checkRepayment({
      amountCents: parsed.paise, payerId: req.user.id, borrowerId: r.borrowerId, trustedContactId: r.trustedContactId,
      lenderId, owed: (await owedFor(r.id)).get(lenderId), status: r.status,
    });
    if (!check.ok) return fail(res, 409, check.reason);
    const { idempotencyKey } = idem;
    let created;
    try {
      created = await repo.recordRepayment({
        requestId: r.id, payerId: req.user.id, lenderId, amountCents: parsed.paise, utr: u.utr, idempotencyKey, at: now().toISOString(),
      });
    } catch (err) {
      if (err?.code === '23505') return fail(res, 409, UTR_TAKEN_MSG, 'utr');
      if (['P0001', '22023'].includes(err?.code)) return fail(res, 409, String(err.message || 'Repayment could not be recorded').replace(/^Supabase:\s*/, ''));
      throw err;
    }
    await mailLender(lenderId, `${req.user.name} says they repaid you ${formatInr(parsed.paise)}. Please confirm.`,
      `<p>${escapeHtml(req.user.name)} says they repaid you ${formatInr(parsed.paise)}.</p>`
      + `<p>Once the money reaches you, please confirm it in the app: ${appLink()}.</p>`);
    res.status(201).json({ repayment: repaymentJson(created), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/repayments/:id/confirm', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getRepayment, 'Repayment');
    if (!loaded) return;
    const { entry: p, r } = loaded;
    if (p.lenderId !== req.user.id) return fail(res, 403, 'Only the person who was repaid can confirm it');
    if (p.status === 'confirmed') {
      await settleRepaid(r.id);
      return res.json({ repayment: repaymentJson(p), request: await detail(await repo.getRequest(r.id), req.user.id) });
    }
    if (p.status !== 'sent') return fail(res, 409, 'Only a repayment marked as sent can be confirmed');
    const updated = await repo.updateRepayment(p.id, { status: 'confirmed', confirmedAt: now().toISOString(), updatedAt: now().toISOString() });
    // Recompute from fresh rows so two quick confirmations cannot both miss the total.
    await settleRepaid(r.id);
    const subject = `${req.user.name} confirmed your repayment of ${formatInr(p.amountCents)}`;
    const html = `<p>${escapeHtml(req.user.name)} confirmed they received your repayment of ${formatInr(p.amountCents)}.</p>`;
    for (const uid of new Set([r.borrowerId, p.payerId])) await mailLender(uid, subject, html);
    res.json({ repayment: repaymentJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.post('/repayments/:id/not-received', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getRepayment, 'Repayment');
    if (!loaded) return;
    const { entry: p, r } = loaded;
    if (p.lenderId !== req.user.id) return fail(res, 403, 'Only the person who was repaid can say it did not arrive');
    if (p.status !== 'sent') return fail(res, 409, 'Only a repayment marked as sent can be marked not received');
    const updated = await repo.updateRepayment(p.id, { status: 'not_received', updatedAt: now().toISOString() });
    await mailLender(p.payerId, `${req.user.name} has not received your repayment of ${formatInr(p.amountCents)}`,
      `<p>${escapeHtml(req.user.name)} says your repayment of ${formatInr(p.amountCents)} has not arrived.</p>`
      + `<p>Please check the amount and UPI reference and correct them in the app, or remove the entry: ${appLink()}.</p>`);
    res.json({ repayment: repaymentJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.patch('/repayments/:id', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getRepayment, 'Repayment');
    if (!loaded) return;
    const { entry: p, r } = loaded;
    if (p.payerId !== req.user.id) return fail(res, 403, 'Only the person who sent this can change it');
    if (p.status !== 'not_received') return fail(res, 409, 'You can correct a repayment only after it was marked not received');
    const edit = readEntryPatch(req.body, p.amountCents);
    if (edit.error) return fail(res, 400, edit.error, edit.field);
    const { patch, amountCents } = edit;
    // This entry is not_received, so it is not in the owed figures yet; checking it as new is correct.
    const check = rules.checkRepayment({
      amountCents, payerId: p.payerId, borrowerId: r.borrowerId, trustedContactId: r.trustedContactId,
      lenderId: p.lenderId, owed: (await owedFor(r.id)).get(p.lenderId), status: r.status,
    });
    if (!check.ok) return fail(res, 409, check.reason);
    const utr = 'utr' in patch ? patch.utr : (p.utr ?? null);
    if (utr && await utrTakenOnRequest(r.id, utr, { kind: 'repayment', id: p.id })) return fail(res, 409, UTR_TAKEN_MSG, 'utr');
    let updated;
    try {
      updated = await repo.reviseRepayment({ entryId: p.id, actorId: req.user.id, amountCents, utr, at: now().toISOString() });
    } catch (err) {
      if (err?.code === '23505') return fail(res, 409, UTR_TAKEN_MSG, 'utr');
      if (['P0001', '22023'].includes(err?.code)) return fail(res, 409, String(err.message || 'Repayment could not be corrected').replace(/^Supabase:\s*/, ''));
      throw err;
    }
    res.json({ repayment: repaymentJson(updated), request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  api.delete('/repayments/:id', async (req, res) => {
    const loaded = await loadEntry(req, res, repo.getRepayment, 'Repayment');
    if (!loaded) return;
    const { entry: p, r } = loaded;
    if (p.payerId !== req.user.id) return fail(res, 403, 'Only the person who sent this can remove it');
    if (p.status === 'confirmed') return fail(res, 409, 'The lender already confirmed this, so it cannot be removed');
    await repo.deleteRepayment(p.id);
    res.json({ ok: true, request: await detail(await repo.getRequest(r.id), req.user.id) });
  });

  app.use('/api', api);
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode;
    if (status === 413) return res.status(413).json({ error: 'Request is too large' });
    if (status && status >= 400 && status < 500) return res.status(status).json({ error: 'Malformed request' });
    logger.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });

  // ---- helpers bound to deps ----
  // Email is shown only to its owner. Other members see a name and verifier status.
  function publicUser(u, viewerId) {
    if (!u) return null;
    const out = { id: u.id, name: u.name, avatarUrl: u.avatarUrl ?? null, isVerifier: !!u.isVerifier };
    if (viewerId !== undefined && u.id === viewerId) {
      out.email = u.email;
      out.upiId = u.upiId ?? null;
      out.isAdmin = !!u.isAdmin;
      out.welcomedAt = u.welcomedAt ?? null;
      out.termsAcceptedAt = u.termsAcceptedAt ?? null;
      out.emailReminders = u.emailReminders !== false;
      out.emailThanks = u.emailThanks !== false;
    }
    return out;
  }

  // Facts only, computed from the ledger each time. Never overdue or unpaid.
  async function trustOf(u) {
    const mine = await repo.listRequestsForMember(u.id);
    let lentToCount = 0;
    for (const r of mine) {
      if ((await repo.listContributions(r.id)).some((c) => c.contributorId === u.id && c.status === 'confirmed')) lentToCount++;
    }
    return rules.trustFacts({ createdAt: u.createdAt, lentToCount,
      repaidRequests: mine.filter((r) => r.borrowerId === u.id && r.status === 'repaid') });
  }

  function summarise(r, asOf, viewerId, viewerIsLender = false) {
    const rawStatus = rules.effectiveStatus(r, asOf);
    const viewerCanSeeOverdue = viewerId === r.borrowerId || viewerId === r.trustedContactId || viewerIsLender;
    const status = rawStatus === 'overdue' && !viewerCanSeeOverdue ? 'funded' : rawStatus;
    const out = {
      id: r.id,
      borrowerId: r.borrowerId,
      trustedContactId: r.trustedContactId,
      category: r.category ?? null,
      purpose: r.purpose,
      principalCents: r.principalCents,
      fundedCents: r.fundedCents ?? null,
      repaymentDate: r.repaymentDate,
      status,
      createdAt: r.createdAt,
      canRepickTrustedContact: viewerId === r.borrowerId && (r.status === 'contact_declined' || (r.status === 'awaiting_contact' && Number.isFinite(Date.parse(r.createdAt)) && asOf.getTime() - Date.parse(r.createdAt) >= 7 * 24 * 60 * 60 * 1000)),
    };
    // The rejection reason is for the borrower only.
    if (viewerId !== undefined && viewerId === r.borrowerId && r.rejectionReason) out.rejectionReason = r.rejectionReason;
    return out;
  }

  // UPI IDs the viewer may pay: the borrower's (to lenders, and to mutuals while open) and lenders' (to borrower and contact).
  async function payTargets(r, viewerId, contribs, owed) {
    const lenderIds = [...new Set(contribs.map((c) => c.contributorId))].filter((id) => id !== null && id !== undefined);
    const owners = [r.borrowerId, ...owed.keys()].filter((id, i, all) => id !== null && id !== undefined && id !== viewerId && all.indexOf(id) === i);
    if (owners.length === 0) return [];
    const conn = await repo.connections(viewerId);
    const users = await repo.getUsers(owners);
    return owners.map((id) => users.find((u) => u.id === id)).filter((u) => u?.upiId && rules.paymentTargetVisible({
      viewerId, ownerId: u.id, request: r, lenderIds, isMutualWithOwner: rules.isMutual(conn, u.id),
    })).map((u) => ({ userId: u.id, name: u.name, upiId: u.upiId }));
  }

  async function detail(r, viewerId) {
    const asOf = now();
    const [verifs, contribs, repays] = await Promise.all([repo.listVerifications(r.id), repo.listContributions(r.id), repo.listRepayments(r.id)]);
    const totals = rules.fundingTotals(contribs);
    const { confirmedCents: raisedCents, pendingCents } = totals;
    const owed = rules.owedByLender(contribs.map((c) => ({ ...c, lenderId: c.contributorId })), repays);
    const lenders = [...owed].map(([userId, e]) => ({ userId, ...e }));
    const payTo = await payTargets(r, viewerId, contribs, owed);
    const borrower = await repo.getUser(r.borrowerId);
    const borrowerTrust = viewerId === r.borrowerId || rules.isMutual(await repo.connections(viewerId), r.borrowerId) ? await trustOf(borrower) : null;
    const paidCents = repays.filter((p) => p.status === 'confirmed').reduce((s, p) => s + p.amountCents, 0);
    return {
      ...summarise(r, asOf, viewerId, contribs.some((c) => c.contributorId === viewerId)),
      raisedCents,
      pendingCents,
      borrowerTrust,
      totals,
      lenders,
      payTo,
      remainingCents: r.status === 'open' ? Math.max(0, r.principalCents - raisedCents - pendingCents) : 0,
      daysOverdue: (viewerId === r.borrowerId || viewerId === r.trustedContactId || contribs.some((c) => c.contributorId === viewerId)) ? rules.daysOverdue(r.repaymentDate, asOf) : 0,
      paidCents,
      // A rejection note is the borrower's reason: other viewers (bar the verifier who wrote it) do not get the text.
      verifications: verifs.map((v) => ({
        verifierId: v.verifierId, decision: v.decision,
        note: v.decision === 'reject' && viewerId !== r.borrowerId && viewerId !== v.verifierId ? '' : v.note,
      })),
      verificationOutcome: rules.verificationOutcome(verifs, requiredApprovals),
      waitingForVerificationTeam: viewerId === r.borrowerId && r.status === 'pending_verification'
        && (await repo.listUsers()).filter((u) => u.isVerifier && !u.deletedAt && u.id !== r.borrowerId && u.id !== r.trustedContactId).length < requiredApprovals,
      // The UPI reference is for the lender and the borrower only.
      contributions: contribs.map((c) => {
        const out = contributionJson(c);
        if (viewerId !== c.contributorId && viewerId !== r.borrowerId) out.utr = null;
        return out;
      }),
      // The UPI reference is for the payer and the lender only.
      repayments: repays.map((p) => {
        const out = repaymentJson(p);
        if (viewerId !== p.payerId && viewerId !== p.lenderId) out.utr = null;
        return out;
      }),
    };
  }

  return app;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

module.exports = { createApp };
