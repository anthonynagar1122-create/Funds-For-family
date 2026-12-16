// Funds For Family member app. Plain ES modules, no build step.
// Every value from the API is escaped before it goes into the page.
import {
  initializeApp, getAuth, onAuthStateChanged, signInWithPopup, GoogleAuthProvider, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail, signOut, updateProfile,
} from './vendor/firebase.js';
import { API_BASE } from './config.js';

const view = document.getElementById('view');
const tabs = document.getElementById('tabs');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inr(paise) {
  const abs = Math.abs(paise);
  const rupees = String(Math.floor(abs / 100));
  const head = rupees.slice(0, -3);
  const tail = rupees.slice(-3);
  const grouped = head ? head.replace(/\B(?=(\d{2})+$)/g, ',') + ',' + tail : tail;
  const f = abs % 100;
  return (paise < 0 ? '-' : '') + '₹' + grouped + (f ? '.' + String(f).padStart(2, '0') : '');
}
function toPaise(text) {
  const t = String(text ?? '').replace(/[₹,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [w, f = ''] = t.split('.');
  return Number(w) * 100 + Number(f.padEnd(2, '0'));
}
function niceDate(iso) {
  if (!iso) return '';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}
const STATUS = { awaiting_contact: 'Waiting for trusted contact', open: 'Open for lending', funded: 'Being repaid', repaid: 'Repaid', withdrawn: 'Withdrawn', declined: 'Not confirmed' };

let auth = null;
let me = null;
let config = null;
const JOIN_KEY = 'ff-join-token';

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  const user = auth?.currentUser;
  if (user) headers.authorization = `Bearer ${await user.getIdToken()}`;
  const res = await fetch(API_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || 'Something went wrong. Try again.');
    err.code = data?.error?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

function show(html) {
  view.innerHTML = html;
  view.focus({ preventScroll: true });
}
function flash(message, kind = '') {
  const el = document.createElement('div');
  el.className = `notice ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  view.prepend(el);
  window.scrollTo({ top: 0 });
}
function setTab(name) {
  tabs.hidden = !me;
  for (const a of tabs.querySelectorAll('a')) {
    if (a.dataset.tab === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

// ---------- Sign-in ----------
function signedOutView(message) {
  const invited = sessionStorage.getItem(JOIN_KEY);
  setTab(null);
  show(`
    <h1>${invited ? 'You have been invited' : 'Welcome to Funds For Family'}</h1>
    <p class="lede">${invited ? 'Sign in to join your family circle.' : 'A private loan book for your family. You need an invite link from a family member to join.'}</p>
    ${message ? `<div class="notice error" role="alert">${esc(message)}</div>` : ''}
    <div class="stack">
      <button class="btn btn-primary btn-block" id="google">Continue with Google</button>
      <form class="form" id="email-form" novalidate>
        <div class="field"><label for="email">Email</label><input id="email" type="email" autocomplete="email" required></div>
        <div class="field"><label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="8" required></div>
        <div class="row">
          <button class="btn btn-secondary" type="submit" data-mode="in">Sign in</button>
          <button class="btn btn-ghost" type="submit" data-mode="up">Create account</button>
          <button class="btn btn-ghost" type="button" id="reset">Forgot password</button>
        </div>
      </form>
    </div>`);
  document.getElementById('google').onclick = async () => {
    try { await signInWithPopup(auth, new GoogleAuthProvider()); } catch (e) { if (e.code !== 'auth/popup-closed-by-user') signedOutView(authMessage(e)); }
  };
  const form = document.getElementById('email-form');
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const email = form.email.value.trim();
    const password = form.password.value;
    try {
      if (ev.submitter?.dataset.mode === 'up') {
        const cred = await createUserWithEmailAndPassword(auth, email, password);
        await sendEmailVerification(cred.user);
      } else {
        await signInWithEmailAndPassword(auth, email, password);
      }
    } catch (e) { signedOutView(authMessage(e)); }
  };
  document.getElementById('reset').onclick = async () => {
    const email = form.email.value.trim();
    if (!email) return signedOutView('Enter your email first.');
    await sendPasswordResetEmail(auth, email).catch(() => {});
    signedOutView('If that email has an account, a reset link is on its way.');
  };
}
function authMessage(e) {
  const map = {
    'auth/invalid-credential': 'That email and password do not match.',
    'auth/email-already-in-use': 'This email already has an account. Sign in instead.',
    'auth/weak-password': 'Use at least 8 characters for your password.',
    'auth/invalid-email': 'Enter a valid email address.',
    'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  };
  return map[e.code] || 'Sign-in did not work. Try again.';
}

async function afterSignIn(user) {
  if (!user.emailVerified) {
    setTab(null);
    show(`<h1>Check your email</h1><p class="lede">We sent a link to ${esc(user.email)}. Open it, then come back and tap Continue.</p>
      <div class="row"><button class="btn btn-primary" id="cont">Continue</button><button class="btn btn-ghost" id="resend">Send the link again</button><button class="btn btn-ghost" id="out">Sign out</button></div>`);
    document.getElementById('cont').onclick = async () => { await user.reload(); await user.getIdToken(true); afterSignIn(auth.currentUser); };
    document.getElementById('resend').onclick = async () => { await sendEmailVerification(user).catch(() => {}); flash('Sent. Check your inbox.'); };
    document.getElementById('out').onclick = () => signOut(auth);
    return;
  }
  try {
    const inviteToken = sessionStorage.getItem(JOIN_KEY) || undefined;
    const res = await api('/v1/session', { method: 'POST', body: inviteToken ? { inviteToken } : {} });
    sessionStorage.removeItem(JOIN_KEY);
    me = res.user;
    if (res.joinedCircle) location.hash = `#circle/${res.joinedCircle.id}`;
    document.getElementById('alerts-link').hidden = false;
    route();
    setupPushQuietly();
  } catch (e) {
    me = null;
    if (e.code === 'invite_required' || e.code === 'invite_invalid') {
      setTab(null);
      show(`<h1>You need an invite</h1><p class="lede">${esc(e.message)}</p><button class="btn btn-ghost" id="out">Sign out</button>`);
      document.getElementById('out').onclick = () => signOut(auth);
    } else signedOutView(e.message);
  }
}

// ---------- Views ----------
async function homeView() {
  setTab('home');
  const h = await api('/v1/home');
  me = h.me;
  updateAlerts(h.unreadAlerts);
  const todo = (t) => {
    const urgent = t.kind === 'overdue' ? ' urgent' : '';
    let actions = '';
    if (t.kind === 'confirm_contribution') actions = `<button class="btn btn-primary" data-act="contribution" data-id="${t.contributionId}" data-yes="1">It arrived</button><button class="btn btn-ghost" data-act="contribution" data-id="${t.contributionId}" data-yes="0">Not received</button>`;
    else if (t.kind === 'confirm_repayment') actions = `<button class="btn btn-primary" data-act="repayment" data-id="${t.repaymentId}" data-yes="1">It arrived</button><button class="btn btn-ghost" data-act="repayment" data-id="${t.repaymentId}" data-yes="0">Not received</button>`;
    else if (t.kind === 'add_upi' || t.kind === 'accept_terms') actions = '<a class="btn btn-secondary" href="#profile">Open Profile</a>';
    else if (t.requestId) actions = `<a class="btn btn-secondary" href="#request/${t.requestId}">Open</a>`;
    return `<li class="card todo${urgent}"><span>${esc(t.text)}</span><span class="row">${actions}</span></li>`;
  };
  const mine = h.myRequest;
  show(`
    <h1>Hi ${esc(h.me.name.split(' ')[0])}</h1>
    <h2>Waiting on you</h2>
    ${h.todos.length ? `<ul class="list-plain">${h.todos.map(todo).join('')}</ul>` : '<p class="empty">Nothing needs you right now.</p>'}
    <h2>Your request</h2>
    ${mine ? requestCard(mine) : `<p class="muted">You have no open request.</p>
      ${h.circleCount ? '<a class="btn btn-primary" href="#new">Ask for money</a>' : '<p class="muted">Create or join a circle first, on the Circles tab.</p>'}`}
    <h2>Money you lent</h2>
    ${h.lending.length ? h.lending.map((l) => `<a class="card" style="display:block;text-decoration:none;color:inherit" href="#request/${l.requestId}">
        <h3>${esc(l.borrowerName)}</h3><p>${l.status === 'open' ? 'Still collecting' : `${inr(l.owedToMePaise)} still to come back`} · you lent ${inr(l.lentPaise)}</p></a>`).join('')
      : '<p class="muted">You have not lent to anyone yet.</p>'}`);
  view.querySelectorAll('[data-act]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/v1/${b.dataset.act === 'contribution' ? 'contributions' : 'repayments'}/${b.dataset.id}/decision`, { method: 'POST', body: { received: b.dataset.yes === '1' } });
        await homeView();
        flash('Saved. They have been told.');
      } catch (e) { b.disabled = false; flash(e.message, 'error'); }
    };
  });
}

function requestCard(r) {
  const pct = Math.min(100, Math.round((r.funding.confirmedPaise / r.amountPaise) * 100));
  const late = r.repayment?.behind > 0;
  return `<a class="card" style="display:block;text-decoration:none;color:inherit" href="#request/${r.id}">
    <div class="row"><span class="amount">${inr(r.amountPaise)}</span><span class="pill${late ? ' warn' : ''}">${late ? 'Payment late' : esc(STATUS[r.status])}</span></div>
    <p>${esc(r.purpose)}</p>
    ${r.status === 'open' ? `<div class="bar" aria-hidden="true"><span style="width:${pct}%"></span></div><p class="muted">${inr(r.funding.confirmedPaise)} confirmed · ${inr(r.funding.stillNeededPaise)} still needed</p>` : ''}
    ${r.status === 'funded' && r.repayment?.next ? `<p class="muted">Next: ${inr(r.repayment.next.amountPaise)} on ${niceDate(r.repayment.next.dueDate)}</p>` : ''}
  </a>`;
}

async function circlesView() {
  setTab('circles');
  const { circles } = await api('/v1/circles');
  show(`
    <h1>Your circles</h1>
    ${circles.length ? circles.map((c) => `<a class="card" style="display:block;text-decoration:none;color:inherit" href="#circle/${c.id}">
      <h3>${esc(c.name)}</h3><p class="muted">${c.memberCount} ${c.memberCount === 1 ? 'member' : 'members'}${c.openRequests ? ` · ${c.openRequests} asking for help` : ''}</p></a>`).join('')
      : '<p class="muted">You are not in a circle yet. Create one for your family, then invite them.</p>'}
    <form class="form" id="new-circle">
      <div class="field"><label for="cname">New circle name</label><input id="cname" maxlength="60" placeholder="Nagar family" required></div>
      <button class="btn btn-primary" type="submit">Create circle</button>
    </form>`);
  document.getElementById('new-circle').onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      const { circle } = await api('/v1/circles', { method: 'POST', body: { name: ev.target.cname.value } });
      location.hash = `#circle/${circle.id}`;
    } catch (e) { flash(e.message, 'error'); }
  };
}

async function circleView(id) {
  setTab('circles');
  const c = await api(`/v1/circles/${id}`);
  show(`
    <p><a href="#circles">← Circles</a></p>
    <h1>${esc(c.circle.name)}</h1>
    <h2>Asking for help</h2>
    ${c.openRequests.length ? c.openRequests.map((r) => `<a class="card" style="display:block;text-decoration:none;color:inherit" href="#request/${r.id}">
      <h3>${esc(r.borrower.name)} needs ${inr(r.stillNeededPaise)}</h3><p>${esc(r.purpose)}</p>
      <p class="muted">${r.plan === 'monthly' ? `${r.instalments} monthly repayments` : 'One repayment'}, last on ${niceDate(r.finalDueDate)}</p></a>`).join('')
      : '<p class="muted">Nobody in this circle is asking right now.</p>'}
    <h2>Members</h2>
    <ul class="list-plain card">${c.members.map((m) => `<li>${esc(m.name)}${m.role === 'admin' ? ' <span class="pill">Started the circle</span>' : ''}</li>`).join('')}</ul>
    <div class="stack">
      <button class="btn btn-primary" id="invite">Invite family to ${esc(c.circle.name)}</button>
      <div id="invite-out"></div>
      <button class="btn btn-ghost" id="leave">Leave this circle</button>
    </div>`);
  document.getElementById('invite').onclick = async () => {
    try {
      const inv = await api(`/v1/circles/${id}/invites`, { method: 'POST' });
      const link = `${location.origin}/app/#join=${inv.token}`;
      const msg = `Join our family circle "${c.circle.name}" on Funds For Family: ${link}`;
      document.getElementById('invite-out').innerHTML = `<div class="card"><p>Send this link to family. It works for ${inv.expiresInDays} days and up to ${inv.maxUses} people.</p>
        <input readonly value="${esc(link)}" aria-label="Invite link" style="width:100%">
        <div class="row" style="margin-top:8px"><button class="btn btn-secondary" id="copy">Copy link</button>
        <a class="btn btn-secondary" href="https://wa.me/?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">Share on WhatsApp</a></div></div>`;
      document.getElementById('copy').onclick = async () => { await navigator.clipboard.writeText(link).catch(() => {}); flash('Link copied.'); };
    } catch (e) { flash(e.message, 'error'); }
  };
  document.getElementById('leave').onclick = async () => {
    if (!confirm(`Leave ${c.circle.name}? You will need a new invite to come back.`)) return;
    try { await api(`/v1/circles/${id}/leave`, { method: 'POST' }); location.hash = '#circles'; } catch (e) { flash(e.message, 'error'); }
  };
}

async function newRequestView() {
  setTab('home');
  const [{ circles }, { people }] = await Promise.all([api('/v1/circles'), api('/v1/people')]);
  const uniquePeople = [...new Map(people.map((p) => [p.id, p])).values()];
  const minDate = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10);
  show(`
    <p><a href="#home">← Home</a></p>
    <h1>Ask for money</h1>
    <p class="muted">Your trusted contact confirms the request first. Then the circles you pick can see it and lend. No interest is charged.</p>
    <form class="form" id="req" novalidate>
      <div class="field"><label for="amount">Amount (₹100 to ₹50,000)</label><input id="amount" inputmode="decimal" placeholder="10,000" required></div>
      <div class="field"><label for="purpose">What is it for?</label><textarea id="purpose" maxlength="1000" placeholder="School fees for Riya's January term" required></textarea></div>
      <fieldset><legend>How will you repay?</legend>
        <label class="check"><input type="radio" name="plan" value="single" checked> One payment</label>
        <label class="check"><input type="radio" name="plan" value="monthly"> Monthly instalments</label>
        <div class="field" id="inst-field" hidden><label for="instalments">Number of months</label>
          <select id="instalments">${Array.from({ length: 11 }, (_, i) => `<option value="${i + 2}">${i + 2} months</option>`).join('')}</select></div>
      </fieldset>
      <div class="field"><label for="first">${'First repayment date'}</label><input id="first" type="date" min="${minDate}" required><p class="hint">At least a week away. Everything is repaid within 12 months.</p></div>
      <div class="field"><label for="contact">Trusted contact</label>
        <select id="contact" required><option value="">Choose someone who knows your situation</option>${uniquePeople.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select>
        <p class="hint">They confirm what the money is for. They do not have to repay anything.</p></div>
      <fieldset><legend>Which circles can see it?</legend>${circles.map((c) => `<label class="check"><input type="checkbox" name="circle" value="${c.id}" ${circles.length === 1 ? 'checked' : ''}> ${esc(c.name)}</label>`).join('')}</fieldset>
      <button class="btn btn-primary" type="submit">Send to my trusted contact</button>
    </form>`);
  const form = document.getElementById('req');
  form.querySelectorAll('input[name=plan]').forEach((r) => { r.onchange = () => { document.getElementById('inst-field').hidden = form.plan.value !== 'monthly'; }; });
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const amountPaise = toPaise(form.amount.value);
    if (amountPaise === null) return flash('Enter the amount in rupees, like 10000.', 'error');
    const body = {
      amountPaise, purpose: form.purpose.value, plan: form.plan.value,
      instalments: form.plan.value === 'monthly' ? Number(form.instalments.value) : 1,
      firstDueDate: form.first.value, trustedContactId: Number(form.contact.value),
      circleIds: [...form.querySelectorAll('input[name=circle]:checked')].map((c) => Number(c.value)),
    };
    try {
      const { request } = await api('/v1/requests', { method: 'POST', body });
      location.hash = `#request/${request.id}`;
    } catch (e) { flash(e.message, 'error'); }
  };
}

async function requestView(id) {
  setTab('home');
  const { request: r } = await api(`/v1/requests/${id}`);
  const parts = [];
  parts.push(`<p><a href="#home">← Home</a></p>
    <div class="row"><span class="amount">${inr(r.amountPaise)}</span><span class="pill${r.repayment?.behind ? ' warn' : ''}">${r.repayment?.behind ? 'Payment late' : esc(STATUS[r.status])}</span></div>
    <p><strong>${esc(r.borrower.name)}</strong> · trusted contact ${esc(r.trustedContact.name)}</p>
    <p>${esc(r.purpose)}</p>
    <p class="muted">${r.plan === 'monthly' ? `${r.instalments} monthly repayments from ${niceDate(r.firstDueDate)}` : `One repayment on ${niceDate(r.finalDueDate)}`} · No interest · Seen by ${r.circles.map((c) => esc(c.name)).join(', ')}</p>`);
  if (r.status === 'open' || r.status === 'funded') {
    const pct = Math.min(100, Math.round((r.funding.confirmedPaise / r.amountPaise) * 100));
    parts.push(`<div class="bar" aria-hidden="true"><span style="width:${pct}%"></span></div><p class="muted">${inr(r.funding.confirmedPaise)} confirmed${r.funding.pendingPaise ? ` · ${inr(r.funding.pendingPaise)} waiting for confirmation` : ''}${r.status === 'open' ? ` · ${inr(r.funding.stillNeededPaise)} still needed` : ''}</p>`);
  }

  // Trusted contact decides first (D-4).
  if (r.role.contact && r.status === 'awaiting_contact') {
    parts.push(`<div class="card"><h3>${esc(r.borrower.name)} named you as trusted contact</h3>
      <p>Confirm only if you know what this money is for and it sounds right. You do not have to repay anything.</p>
      <div class="row"><button class="btn btn-primary" data-contact="1">Confirm the request</button><button class="btn btn-ghost" data-contact="0">I can't confirm it</button></div></div>`);
  }
  if (r.role.borrower && r.status === 'awaiting_contact') {
    parts.push(`<p class="notice">Waiting for ${esc(r.trustedContact.name)} to confirm. Your circles see it after that.</p>`);
    if (r.canChangeContact) parts.push(`<button class="btn btn-secondary" id="change-contact">Choose a different trusted contact</button>`);
  }

  // Lending (D-6).
  if (r.status === 'open' && !r.role.borrower) {
    parts.push(`<div class="card"><h3>Lend to ${esc(r.borrower.name)}</h3>
      <p>Pay ${esc(r.borrower.name)} by UPI, then record the UPI reference number here. ${esc(r.borrower.name)} confirms it arrived.</p>
      ${r.payBorrower?.link ? `<p><a class="btn btn-upi btn-block" id="upi-pay" href="${esc(r.payBorrower.link)}">Pay by UPI app</a></p><p class="muted">UPI ID: ${esc(r.payBorrower.upiId)}. The button works on a phone with a UPI app.</p>` : ''}
      <form id="lend" class="stack" novalidate>
        <div class="field"><label for="lamount">Amount you paid</label><input id="lamount" inputmode="decimal" placeholder="${(r.funding.stillNeededPaise / 100).toFixed(0)}" required></div>
        <div class="field"><label for="lutr">UPI reference number (UTR)</label><input id="lutr" autocomplete="off" maxlength="35" required></div>
        <button class="btn btn-primary" type="submit">Record my payment</button>
      </form></div>`);
  }
  if (r.contributions?.length) {
    const label = { sent: 'waiting for confirmation', confirmed: 'confirmed', not_received: 'not received' };
    parts.push(`<h2>Payments in</h2><ul class="list-plain card">${r.contributions.map((c) => `<li>${esc(c.lenderName)} · ${inr(c.amountPaise)} · ${label[c.status]}
      ${r.role.borrower && c.status === 'sent' ? `<div class="row"><button class="btn btn-primary" data-contribution="${c.id}" data-yes="1">It arrived</button><button class="btn btn-ghost" data-contribution="${c.id}" data-yes="0">Not received</button></div>` : ''}</li>`).join('')}</ul>`);
  }

  // Repaying (D-8, D-9, D-10).
  if (r.repayment) {
    const st = r.repayment;
    parts.push(`<h2>Repayment</h2><div class="card">
      ${st.behind ? `<p class="notice error">${inr(st.behind)} was due on ${niceDate(st.overdueSince)}. Only you, your trusted contact and your lenders can see this.</p>` : ''}
      <p>${inr(r.repaidPaise)} repaid of ${inr(r.amountPaise)}.${st.next ? ` Next: ${inr(st.next.amountPaise)} on ${niceDate(st.next.dueDate)}.` : ''}</p>
      <ul class="list-plain">${r.schedule.map((s) => `<li>${niceDate(s.dueDate)} · ${inr(s.amountPaise)}</li>`).join('')}</ul></div>`);
  }
  if (r.role.borrower && r.owedTo?.length) {
    parts.push(`<div class="card"><h3>Repay a lender</h3><p>Pay each lender by UPI, then record it. A thank-you is optional and never owed.</p>
      ${r.owedTo.map((o) => `<p><strong>${esc(o.name)}</strong>: you owe ${inr(o.owedPaise)}. ${o.payLink ? `<a class="btn btn-upi" href="${esc(o.payLink)}">Pay ${esc(o.name)} by UPI</a>` : '<span class="muted">They have not added a UPI ID yet; ask them for it.</span>'}</p>`).join('')}
      <form id="repay" class="stack" novalidate>
        <div class="field"><label for="rlender">Lender</label><select id="rlender">${r.owedTo.map((o) => `<option value="${o.lenderId}">${esc(o.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="ramount">Amount repaid</label><input id="ramount" inputmode="decimal" required></div>
        <div class="field"><label for="rthanks">Thank-you (optional)</label><input id="rthanks" inputmode="decimal" placeholder="0"></div>
        <div class="field"><label for="rutr">UPI reference number (UTR)</label><input id="rutr" autocomplete="off" maxlength="35" required></div>
        <button class="btn btn-primary" type="submit">Record repayment</button>
      </form></div>`);
    if (!r.dateChange) {
      parts.push(`<details class="card"><summary>Need more time?</summary>
        <form id="newdate" class="stack" novalidate><p class="muted">Propose a new final date. Every lender has to accept it.</p>
        <div class="field"><label for="ndate">New final date</label><input id="ndate" type="date" min="${r.finalDueDate}" required></div>
        <div class="field"><label for="nreason">Why</label><input id="nreason" maxlength="300" required></div>
        <button class="btn btn-secondary" type="submit">Ask my lenders</button></form></details>`);
    }
  }
  if (r.dateChange) {
    if (r.role.lender && r.dateChange.myVote === null) {
      parts.push(`<div class="card"><h3>${esc(r.borrower.name)} asks to move the final date to ${niceDate(r.dateChange.newFinalDate)}</h3><p>${esc(r.dateChange.reason)}</p>
        <div class="row"><button class="btn btn-primary" data-vote="1">Accept</button><button class="btn btn-ghost" data-vote="0">Decline</button></div></div>`);
    } else parts.push(`<p class="notice">A new final date of ${niceDate(r.dateChange.newFinalDate)} is waiting for the lenders.</p>`);
  }
  if (r.role.lender && r.repayments?.length) {
    const label = { sent: 'waiting for you to confirm', confirmed: 'confirmed', not_received: 'not received' };
    parts.push(`<h2>Repayments to you</h2><ul class="list-plain card">${r.repayments.map((p) => `<li>${inr(p.amountPaise)}${p.thankYouPaise ? ` + ${inr(p.thankYouPaise)} thank-you` : ''} · ${label[p.status]}
      ${p.status === 'sent' ? `<div class="row"><button class="btn btn-primary" data-repayment="${p.id}" data-yes="1">It arrived</button><button class="btn btn-ghost" data-repayment="${p.id}" data-yes="0">Not received</button></div>` : ''}</li>`).join('')}</ul>`);
  }
  if (r.role.borrower && ['awaiting_contact', 'open'].includes(r.status) && !r.funding.confirmedPaise && !r.funding.pendingPaise) {
    parts.push('<button class="btn btn-ghost" id="withdraw">Withdraw this request</button>');
  }
  parts.push(`<details class="card"><summary>Report a problem</summary><form id="report" class="stack" novalidate>
    <p class="muted">The app owner only sees this request if you report it.</p>
    <div class="field"><label for="rep">What went wrong?</label><textarea id="rep" maxlength="500" required></textarea></div>
    <button class="btn btn-secondary" type="submit">Send report</button></form></details>`);
  show(parts.join(''));

  const post = async (path, body, msg) => {
    try { await api(path, { method: 'POST', body }); await requestView(id); flash(msg); } catch (e) { flash(e.message, 'error'); }
  };
  view.querySelectorAll('[data-contact]').forEach((b) => { b.onclick = () => post(`/v1/requests/${id}/contact-decision`, { approve: b.dataset.contact === '1' }, 'Saved. The borrower has been told.'); });
  view.querySelectorAll('[data-contribution]').forEach((b) => { b.onclick = () => post(`/v1/contributions/${b.dataset.contribution}/decision`, { received: b.dataset.yes === '1' }, 'Saved.'); });
  view.querySelectorAll('[data-repayment]').forEach((b) => { b.onclick = () => post(`/v1/repayments/${b.dataset.repayment}/decision`, { received: b.dataset.yes === '1' }, 'Saved.'); });
  view.querySelectorAll('[data-vote]').forEach((b) => { b.onclick = () => post(`/v1/date-changes/${r.dateChange.id}/vote`, { accept: b.dataset.vote === '1' }, 'Saved.'); });
  const on = (sel, fn) => { const el = document.getElementById(sel); if (el) el.onsubmit = (ev) => { ev.preventDefault(); fn(ev.target); }; };
  on('lend', (f) => {
    const amountPaise = toPaise(f.lamount.value);
    if (amountPaise === null) return flash('Enter the amount in rupees.', 'error');
    post(`/v1/requests/${id}/contributions`, { amountPaise, utr: f.lutr.value }, `Recorded. ${r.borrower.name} will confirm it arrived.`);
  });
  on('repay', (f) => {
    const amountPaise = toPaise(f.ramount.value);
    const thankYouPaise = f.rthanks.value.trim() ? toPaise(f.rthanks.value) : 0;
    if (amountPaise === null || thankYouPaise === null) return flash('Enter amounts in rupees.', 'error');
    post(`/v1/requests/${id}/repayments`, { lenderId: Number(f.rlender.value), amountPaise, thankYouPaise, utr: f.rutr.value }, 'Recorded. Your lender will confirm it arrived.');
  });
  on('newdate', (f) => post(`/v1/requests/${id}/date-changes`, { newFinalDate: f.ndate.value, reason: f.nreason.value }, 'Sent to your lenders.'));
  on('report', (f) => post('/v1/reports', { requestId: id, reason: f.rep.value }, 'Report sent to the app owner.'));
  const w = document.getElementById('withdraw');
  if (w) w.onclick = () => { if (confirm('Withdraw this request?')) post(`/v1/requests/${id}/withdraw`, undefined, 'Request withdrawn.'); };
  const cc = document.getElementById('change-contact');
  if (cc) cc.onclick = async () => {
    const { people } = await api('/v1/people');
    const choices = [...new Map(people.filter((p) => p.id !== r.trustedContact.id).map((p) => [p.id, p])).values()];
    const name = prompt(`Type the name of your new trusted contact:\n${choices.map((p) => p.name).join('\n')}`);
    const pick = choices.find((p) => p.name.toLowerCase() === String(name ?? '').trim().toLowerCase());
    if (pick) post(`/v1/requests/${id}/contact`, { trustedContactId: pick.id }, `${pick.name} has been asked.`);
    else if (name) flash('No one with that name is in your circles.', 'error');
  };
}

async function profileView() {
  setTab('profile');
  const { user } = await api('/v1/me');
  me = user;
  const pushOk = 'serviceWorker' in navigator && 'PushManager' in window;
  show(`
    <h1>Profile</h1>
    <form class="form" id="profile" novalidate>
      <div class="field"><label for="pname">Your name</label><input id="pname" maxlength="100" value="${esc(user.name)}" required></div>
      <div class="field"><label for="pupi">Your UPI ID</label><input id="pupi" placeholder="name@okaxis" value="${esc(user.upiId ?? '')}"><p class="hint">Family pay you, and you get repaid, at this UPI ID.</p></div>
      <label class="check"><input type="checkbox" id="pterms" ${user.acceptedTerms ? 'checked disabled' : ''}> I have read and accept the <a href="/terms.html" target="_blank">terms</a> and <a href="/privacy.html" target="_blank">privacy notice</a></label>
      <button class="btn btn-primary" type="submit">Save</button>
    </form>
    <h2>Alerts</h2>
    <p class="muted">You get alerts in the app and by email. Phone alerts are optional.</p>
    ${pushOk ? '<button class="btn btn-secondary" id="push">Turn on phone alerts</button><p class="hint">On iPhone, first add this app to your home screen from the Share menu.</p>' : '<p class="muted">This browser does not support phone alerts.</p>'}
    ${user.isOwner ? '<h2>Owner</h2><a class="btn btn-secondary" href="#owner">Open owner screen</a>' : ''}
    <h2>Account</h2>
    <p class="muted">Signed in as ${esc(user.email)}</p>
    <button class="btn btn-ghost" id="signout">Sign out</button>`);
  document.getElementById('profile').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = ev.target;
    try {
      const body = { name: f.pname.value, upiId: f.pupi.value.trim() || null };
      if (f.pterms.checked && !user.acceptedTerms) body.acceptTerms = true;
      await api('/v1/me', { method: 'PATCH', body });
      if (auth.currentUser && f.pname.value !== auth.currentUser.displayName) updateProfile(auth.currentUser, { displayName: f.pname.value }).catch(() => {});
      await profileView();
      flash('Saved.');
    } catch (e) { flash(e.message, 'error'); }
  };
  const p = document.getElementById('push');
  if (p) p.onclick = async () => { try { await enablePush(true); flash('Phone alerts are on.'); } catch (e) { flash(e.message || 'Phone alerts could not be turned on.', 'error'); } };
  document.getElementById('signout').onclick = async () => { await signOut(auth); me = null; location.hash = ''; };
}

async function alertsView() {
  setTab(null);
  tabs.hidden = false;
  const { alerts } = await api('/v1/alerts');
  show(`<h1>Alerts</h1>${alerts.length ? `<ul class="list-plain card">${alerts.map((a) => `<li>${a.read ? '' : '<span class="pill">New</span> '}${esc(a.body)}
    <br><span class="muted">${new Date(a.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</span>
    ${a.requestId ? ` · <a href="#request/${a.requestId}">Open</a>` : ''}</li>`).join('')}</ul>` : '<p class="empty">No alerts yet.</p>'}`);
  await api('/v1/alerts/read', { method: 'POST' }).catch(() => {});
  updateAlerts(0);
}

async function ownerView() {
  setTab('profile');
  const s = await api('/v1/owner/summary');
  const c = s.counts;
  const stat = (label, n) => `<div class="card stat"><strong>${n}</strong>${label}</div>`;
  show(`<p><a href="#profile">← Profile</a></p><h1>Owner screen</h1>
    <p class="muted">Counts only. You see a loan's details only when a member reports a problem with it.</p>
    <div class="stats">${stat('members', c.members)}${stat('circles', c.circles)}${stat('waiting for contact', c.awaiting_contact)}${stat('open', c.open)}${stat('being repaid', c.repaying)}${stat('repaid', c.repaid)}${stat('late', c.overdue)}${stat('lent so far', inr(c.lent_paise))}</div>
    <h2>Stuck</h2><p>${c.stuck_contributions} payments and ${c.stuck_repayments} repayments have waited over 5 days for confirmation. ${c.not_received} payments were marked not received.</p>
    <h2>Reports</h2>${s.reports.length ? s.reports.map((p) => `<div class="card"><p><span class="pill${p.status === 'open' ? ' warn' : ''}">${esc(p.status)}</span> from ${esc(p.reporter)}</p><p>${esc(p.reason)}</p><a class="btn btn-secondary" href="#report/${p.id}">Open</a></div>`).join('') : '<p class="empty">No reports.</p>'}`);
}

async function ownerReportView(id) {
  setTab('profile');
  const { report, loan } = await api(`/v1/owner/reports/${id}`);
  show(`<p><a href="#owner">← Owner screen</a></p><h1>Report</h1><div class="card"><p>${esc(report.reason)}</p></div>
    ${loan ? `<h2>The loan</h2><div class="card"><p><strong>${esc(loan.borrower)}</strong> · ${inr(loan.amount_paise)} · ${esc(STATUS[loan.status] ?? loan.status)}</p><p>${esc(loan.purpose)}</p>
      <p class="muted">Trusted contact ${esc(loan.contact)}</p><ul class="list-plain">${loan.lenders.map((l) => `<li>${esc(l.name)} · ${inr(l.amountPaise)} · ${esc(l.status)}</li>`).join('')}</ul>
      <button class="btn btn-ghost" id="pause">Pause ${esc(loan.borrower)}'s account</button></div>` : ''}
    ${report.status === 'open' ? '<button class="btn btn-primary" id="resolve">Mark as resolved</button>' : '<p class="muted">Resolved.</p>'}`);
  const r = document.getElementById('resolve');
  if (r) r.onclick = async () => { await api(`/v1/owner/reports/${id}/resolve`, { method: 'POST' }); ownerReportView(id); };
  const p = document.getElementById('pause');
  if (p) p.onclick = async () => { if (confirm('Pause this account? They will not be able to use the app until you unpause it.')) { await api(`/v1/owner/users/${loan.borrower_id}/block`, { method: 'POST', body: { blocked: true } }); flash('Account paused.'); } };
}

// ---------- Alerts and phone notifications (D-11) ----------
function updateAlerts(n) {
  const badge = document.getElementById('alerts-count');
  badge.hidden = !n;
  badge.textContent = n > 9 ? '9+' : String(n || '');
}
function b64ToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
async function enablePush(ask) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !config?.vapidPublicKey) throw new Error('Phone alerts are not available here.');
  if (ask) { const perm = await Notification.requestPermission(); if (perm !== 'granted') throw new Error('Allow notifications for this site to get phone alerts.'); }
  else if (Notification.permission !== 'granted') return;
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(config.vapidPublicKey) });
  await api('/v1/push-subscriptions', { method: 'POST', body: sub.toJSON() });
}
function setupPushQuietly() { enablePush(false).catch(() => {}); }

// ---------- Router ----------
async function route() {
  const hash = location.hash.replace(/^#/, '');
  if (hash.startsWith('join=')) {
    sessionStorage.setItem(JOIN_KEY, hash.slice(5));
    history.replaceState(null, '', '/app/');
    if (auth?.currentUser) return afterSignIn(auth.currentUser);
  }
  if (!me) return;
  const [name, arg] = hash.split('/');
  try {
    if (name === 'circles') await circlesView();
    else if (name === 'circle') await circleView(Number(arg));
    else if (name === 'new') await newRequestView();
    else if (name === 'request') await requestView(Number(arg));
    else if (name === 'profile') await profileView();
    else if (name === 'alerts') await alertsView();
    else if (name === 'owner') await ownerView();
    else if (name === 'report') await ownerReportView(Number(arg));
    else await homeView();
  } catch (e) {
    if (e.status === 401) return signOut(auth);
    show(`<div class="notice error" role="alert">${esc(e.message)}</div><a class="btn btn-secondary" href="#home">Back to Home</a>`);
  }
}

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  const hash = location.hash.replace(/^#/, '');
  if (hash.startsWith('join=')) { sessionStorage.setItem(JOIN_KEY, hash.slice(5)); history.replaceState(null, '', '/app/'); }
  try {
    config = await (await fetch(`${API_BASE}/v1/config`)).json();
  } catch {
    return show('<div class="notice error" role="alert">The app could not reach its server. Check your connection and reload.</div>');
  }
  if (!config.firebase?.apiKey) return show('<h1>Almost ready</h1><p class="lede">Sign-in is not switched on yet. Try again soon.</p>');
  auth = getAuth(initializeApp(config.firebase));
  onAuthStateChanged(auth, (user) => { if (user) afterSignIn(user); else { me = null; signedOutView(); } });
  window.addEventListener('hashchange', route);
}

boot();
