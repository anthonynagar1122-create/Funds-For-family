(() => {
  'use strict';
  const $ = (sel) => document.querySelector(sel);
  const money = (cents) => Money.formatInr(cents);
  const esc = Format.esc;
  const views = ['signed-out', 'view-home', 'view-feed', 'view-new', 'view-not-invited', 'view-detail', 'view-receipt', 'view-circle', 'view-activity', 'view-profile', 'view-welcome', 'view-workspace'];
  // An invite link looks like /app/#join=<token>. Keep the token for the first /api/me, then tidy the address bar.
  const joinMatch = /^#join=([^&]+)/.exec(location.hash);
  if (joinMatch) {
    try { sessionStorage.setItem('ffjoin', decodeURIComponent(joinMatch[1])); } catch { /* storage unavailable */ }
    history.replaceState(null, '', location.pathname + location.search);
  }
  let me = null;
  let usersById = new Map();

  function show(id) {
    for (const v of views) { const el = document.getElementById(v); if (el) el.hidden = v !== id; }
    if (id !== 'signed-out') $('#main').focus();
  }

  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 3500);
  }

  // Thin adapter over Api so the existing views keep their call style.
  const api = (path, opts = {}) => Api.request(opts.method || 'GET', path, opts.body, { headers: opts.headers });

  async function loadUsers() {
    const token = sessionStorage.getItem('ffjoin');
    const { user } = await Api.get('/me', token ? { headers: { 'x-invite-token': token } } : undefined);
    sessionStorage.removeItem('ffjoin');
    me = user;
    Nav.setUser(user);
    usersById = new Map([[user.id, user]]);
    return user;
  }

  async function userName(id) {
    if (!usersById.has(id)) {
      const { user } = await api(`/users/${id}`).catch(() => ({ user: null }));
      if (user) usersById.set(user.id, user);
    }
    return usersById.get(id)?.name ?? 'Member';
  }

  function statusBadge(status) {
    const map = { awaiting_contact: ['badge-warn', 'Waiting for trusted contact'], contact_declined: ['badge-danger', 'Trusted contact declined'],
      withdrawn: ['', 'Withdrawn'], closed: ['', 'Closed'], pending_verification: ['badge-warn', 'Awaiting verification'], rejected: ['badge-danger', 'Rejected'],
      open: ['', 'Open for funding'], funded: ['badge-ok', 'Funded'], overdue: ['badge-danger', 'Overdue'], repaid: ['badge-ok', 'Repaid'] };
    const [cls, label] = map[status] ?? ['', status];
    return `<span class="badge ${cls}">${esc(label)}</span>`;
  }

  // ---- Feed ----
  async function renderFeed() {
    show('view-feed');
    const { requests } = await api('/feed');
    const list = $('#feed-list');
    $('#feed-empty').hidden = requests.length > 0;
    list.innerHTML = '';
    for (const r of requests) {
      const card = CardModel.requestCard(r, me);
      const li = document.createElement('li');
      li.className = `card card-${card.tone}`;
      const actions = card.actions
        .map((a) => `<a class="btn btn-sm btn-${a.tone === 'primary' ? 'primary' : 'ghost'}" href="#request/${r.id}" data-action="${esc(a.id)}">${esc(a.label)}</a>`)
        .join(' ');
      li.innerHTML = `
        <p class="card-title"><a href="#request/${r.id}">${esc(card.title)}</a></p>
        <div class="meta"><span>${esc(card.raisedLabel)}</span><span>${esc(card.dueLabel)}</span><span class="badge badge-${esc(card.tone)}">${esc(card.statusLabel)}</span></div>
        <div class="progress" role="progressbar" aria-label="Funding progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${card.progressPct}"><span style="width:${card.progressPct}%"></span></div>
        <div class="row-actions">${actions}</div>`;
      list.appendChild(li);
    }
  }

  // ---- New request ----
  async function renderNew() {
    show('view-new');
    try { await NewRequestPage.render($('#new-root'), { toast, go: (h) => Router.go(h) }); }
    catch (err) { $('#new-root').innerHTML = `<p class="error" role="alert">${esc(err.message)}</p>`; }
    $('#new-title')?.focus();
  }

  // ---- Request detail ----
  async function renderDetail(id) {
    show('view-detail');
    try { await RequestPage.render($('#detail'), { id, me, userName, toast, rerender: () => renderDetail(id) }); }
    catch (err) { $('#detail').innerHTML = `<p class="error" role="alert">${esc(err.message)}</p>`; }
    $('#detail-title')?.focus();
  }

  // ---- Secondary activity ledger ----
  async function renderActivity() {
    show('view-activity');
    try { await ActivityPage.render($('#view-activity')); }
    catch (err) { $('#view-activity').innerHTML = `<div class="page-empty panel-card"><h1>Activity</h1><p class="error" role="alert">${esc(err.message)}</p><a class="btn btn-secondary" href="#/home">Back home</a></div>`; }
  }

  // ---- Circle ----
  async function renderPeople() {
    show('view-circle');
    try { await CirclePage.render($('#circle'), { toast }); } catch (err) { $('#circle').innerHTML = `<p class="error" role="alert">Could not load your circle. ${esc(err.message)}</p>`; }
    $('#circle-title')?.focus();
  }

  // ---- Profile and statement ----
  let clerkInstance = null;
  async function signOut() {
    await Api.clearSaved().catch(() => {});
    if (clerkInstance) await clerkInstance.signOut();
  }
  async function renderProfile(sub) {
    show('view-profile');
    const ctx = { me, toast, signOut, onUser: (u) => { me = { ...me, ...u }; Nav.setUser(me); } };
    try {
      if (sub === 'statement') await ProfilePage.renderStatement($('#profile'), ctx);
      else await ProfilePage.render($('#profile'), ctx);
    } catch (err) { $('#profile').innerHTML = `<p class="error" role="alert">Could not load this page. ${esc(err.message)}</p>`; }
    $('#profile-heading, #statement-heading')?.focus();
  }

  // ---- Admin / verifier workspace ----
  async function renderWorkspace() {
    show('view-workspace');
    const root = $('#workspace');
    if (!me || (!me.isAdmin && !me.isVerifier)) {
      root.innerHTML = '<h1 id="workspace-title" tabindex="-1">Workspace</h1><p class="empty">You do not have access to this workspace.</p>';
      return;
    }
    root.innerHTML = '<p class="muted" role="status">Loading workspace…</p>';
    let queue = [];
    let messages = [];
    let members = [];
    let metrics = null;
    let auditEvents = [];
    if (me.isVerifier) {
      try {
        const data = await api('/home');
        queue = (data.needsYou || []).filter((item) => item.kind === 'verify');
      } catch (err) {
        root.innerHTML = `<h1 id="workspace-title" tabindex="-1">Verification workspace</h1><p class="error" role="alert">${esc(err.message)}</p>`;
        return;
      }
    }
    if (me.isAdmin) {
      try {
        const results = await Promise.all([
          api('/admin/help-messages'), api('/admin/members'), api('/admin/operations'), api('/admin/audit-events'),
        ]);
        messages = results[0].messages || [];
        members = results[1].members || [];
        metrics = results[2].metrics || null;
        auditEvents = results[3].events || [];
        messages.sort((a, b) => Number(Boolean(a.resolvedAt)) - Number(Boolean(b.resolvedAt)) || new Date(b.createdAt) - new Date(a.createdAt));
      } catch (err) {
        root.innerHTML = `<h1 id="workspace-title" tabindex="-1">Admin workspace</h1><p class="error" role="alert">${esc(err.message)}</p>`;
        return;
      }
    }
    const queueHtml = me.isVerifier
      ? `<section aria-labelledby="verification-queue-title"><h2 id="verification-queue-title">Verification queue (${queue.length})</h2>${queue.length
        ? `<ul class="cards">${queue.map((item) => `<li class="card"><p class="card-title">Request awaiting your review</p><p class="muted">Review the purpose and available context before deciding.</p><a class="btn btn-primary btn-sm" href="#/request/${encodeURIComponent(item.requestId)}">Open request</a></li>`).join('')}</ul>`
        : '<p class="empty">No requests are waiting for your verification.</p>'}</section>`
      : '';
    const helpHtml = me.isAdmin
      ? '<section aria-labelledby="support-inbox-title"><h2 id="support-inbox-title">Support inbox (' + messages.filter((m)=>!m.resolvedAt).length + ' open)</h2>' +
        (messages.length ? '<ul class="cards">' + messages.map((m) => {
          const options=members.filter((u)=>u.isAdmin||u.isVerifier).map((u)=>
            '<option value="' + esc(u.id) + '" ' + (m.assignedToId===u.id?'selected':'') + '>' +
            esc(u.name) + (u.isAdmin?' · Admin':' · Verifier') + '</option>').join('');
          return '<li class="card"><div class="meta"><strong>' + esc(m.name) + '</strong><span>' +
            esc(m.email || 'Email unavailable') + '</span><span>' + esc(new Date(m.createdAt).toLocaleString()) +
            '</span><span class="badge">' + (m.resolvedAt?'Resolved':'Open') + '</span></div><p class="help-body">' +
            esc(m.body) + '</p><p class="muted">' + (m.assignedToName?'Assigned to '+esc(m.assignedToName):'Unassigned') +
            '</p><div class="row-actions"><label>Assignee <select data-assignee-for="' + esc(m.id) +
            '"><option value="">Unassigned</option>' + options + '</select></label><button class="btn btn-secondary btn-sm" type="button" data-assign-help="' +
            esc(m.id) + '">Save assignment</button>' + (m.resolvedAt?'':'<button class="btn btn-secondary btn-sm" type="button" data-resolve-help="' +
            esc(m.id) + '">Mark resolved</button>') + '</div></li>';
        }).join('') + '</ul>' : '<p class="empty">There are no support messages yet.</p>') + '</section>'
      : '';
    root.innerHTML = `<h1 id="workspace-title" tabindex="-1">${me.isAdmin ? 'Admin workspace' : 'Verifier workspace'}</h1>
      <p class="muted">Restricted operational tools. Access is determined by your account role.</p>
      ${queueHtml}${helpHtml}`;
    if (me.isAdmin) {
      const metricItems = metrics ? [
        ['Members', metrics.members], ['Admins', metrics.admins], ['Verifiers', metrics.verifiers],
        ['Requests', metrics.requests], ['Awaiting contact', metrics.awaitingContact],
        ['Awaiting verification', metrics.pendingVerification], ['Open funding', metrics.openFunding],
        ['Funded', metrics.funded], ['Open support', metrics.supportOpen],
      ] : [];
      const metricSection = document.createElement('section');
      metricSection.setAttribute('aria-labelledby', 'operations-title');
      metricSection.innerHTML = '<h2 id="operations-title">Operations overview</h2><ul class="cards">' +
        metricItems.map(([label, value]) => '<li class="card"><p class="muted">' + esc(label) + '</p><strong>' + esc(value) + '</strong></li>').join('') +
        '</ul>';
      root.appendChild(metricSection);
      const memberSection = document.createElement('section');
      memberSection.setAttribute('aria-labelledby', 'member-management-title');
      memberSection.innerHTML = '<h2 id="member-management-title">Members &amp; access (' + members.length + ')</h2>' +
        '<p class="muted">Role changes are recorded in the append-only admin audit log. Deleted accounts are not shown.</p>' +
        '<ul class="cards">' + members.map((m) =>
          '<li class="card" data-member-card="' + esc(m.id) + '"><div class="meta"><strong>' + esc(m.name) +
          '</strong><span>' + esc(m.email || 'Email unavailable') + '</span><span>Member #' + esc(m.id) + '</span></div>' +
          '<div class="row-actions"><label><input type="checkbox" data-role-admin ' + (m.isAdmin ? 'checked' : '') +
          '> Administrator</label><label><input type="checkbox" data-role-verifier ' + (m.isVerifier ? 'checked' : '') +
          '> Verifier</label><button class="btn btn-secondary btn-sm" type="button" data-save-roles="' + esc(m.id) +
          '">Save access</button></div></li>').join('') + '</ul>';
      root.appendChild(memberSection);
      const auditSection = document.createElement('section');
      auditSection.setAttribute('aria-labelledby', 'audit-events-title');
      auditSection.innerHTML = '<h2 id="audit-events-title">Recent admin audit events</h2>' +
        (auditEvents.length ? '<ul class="list">' + auditEvents.map((e) =>
          '<li><strong>' + esc(e.eventType) + '</strong> · ' + esc(e.actorName) + ' → ' + esc(e.targetName) +
          '<span class="muted">' + esc(new Date(e.createdAt).toLocaleString()) + '</span><span class="muted">' +
          esc(JSON.stringify(e.beforeState)) + ' → ' + esc(JSON.stringify(e.afterState)) + '</span></li>').join('') + '</ul>'
          : '<p class="empty">No administrative changes have been recorded.</p>');
      root.appendChild(auditSection);
    }
    if (!root.dataset.resolveBound) {
      root.dataset.resolveBound = '1';
      root.addEventListener('click', async (event) => {
        const resolveButton = event.target.closest?.('[data-resolve-help]');
        const roleButton = event.target.closest?.('[data-save-roles]');
        const assignButton = event.target.closest?.('[data-assign-help]');
        if (!me?.isAdmin || (!resolveButton && !roleButton && !assignButton)) return;
        const button = resolveButton || roleButton || assignButton;
        button.disabled = true;
        try {
          if (resolveButton) {
            const id = resolveButton.getAttribute('data-resolve-help');
            await api('/admin/help-messages/' + encodeURIComponent(id) + '/resolve', { method: 'POST', body: {} });
            toast('Support message marked resolved.');
          } else if (assignButton) {
            const id=assignButton.getAttribute('data-assign-help');
            const select=root.querySelector('[data-assignee-for="' + CSS.escape(id) + '"]');
            await api('/admin/help-messages/' + encodeURIComponent(id) + '/assign', {method:'POST',body:{assigneeId:select?.value ? Number(select.value) : null}});
            toast('Support assignment updated and audited.');
          } else {
            const card = roleButton.closest('[data-member-card]');
            const id = roleButton.getAttribute('data-save-roles');
            const isAdmin = !!card?.querySelector('[data-role-admin]')?.checked;
            const isVerifier = !!card?.querySelector('[data-role-verifier]')?.checked;
            await api('/admin/members/' + encodeURIComponent(id) + '/roles', { method: 'PATCH', body: { isAdmin, isVerifier } });
            toast('Member access updated and audited.');
          }
          await renderWorkspace();
        } catch (err) {
          button.disabled = false;
          toast(err.message || 'Could not update this workspace record.');
        }
      });
    }
    $('#workspace-title')?.focus();
  }

  // ---- Welcome ----
  // The API sends null until each step is done (an absent field is treated as done).
  const needsWelcome = (u) => u.welcomedAt === null || u.termsAcceptedAt === null;
  function renderWelcome() {
    show('view-welcome');
    WelcomePage.render({
      me, root: $('#welcome'), toast,
      go: (h) => Router.go(h),
      onUser: (u) => { me = u; Nav.setUser(u); },
    });
  }

  // ---- Routing ----
  // Renderers only run for a signed-in member.
  // A member who has not finished the welcome flow is sent to #/welcome first.
  const guarded = (fn) => (...args) => {
    if (!me) return undefined;
    if (needsWelcome(me) && Router.current().name !== 'welcome') { Router.go('#/welcome'); return undefined; }
    return fn(...args);
  };
  async function renderHome() {
    show('view-home');
    try { await HomePage.render($('#home'), { me }); } catch (err) { $('#home').innerHTML = `<p class="error" role="alert">${esc(err.message)}</p>`; }
    $('#home-title')?.focus();
  }
  async function renderRequests() {
    show('view-feed');
    try { await RequestsPage.render($('#requests'), { me }); }
    catch (err) { $('#requests').innerHTML = `<div class="page-empty panel-card"><h1>Requests</h1><p class="error" role="alert">${esc(err.message)}</p></div>`; }
  }
  Router.register('home', guarded(renderHome));
  Router.register('requests', guarded(renderRequests));
  Router.register('new', guarded(renderNew));
  async function renderReceipt(id) {
    show('view-receipt');
    try { await ReceiptPage.render($('#receipt'), { id, me }); }
    catch (err) { $('#receipt').innerHTML = `<div class="page-empty panel-card"><h1>Receipt unavailable</h1><p class="error" role="alert">${esc(err.message)}</p><a class="btn btn-secondary" href="#/home">Back home</a></div>`; }
  }
  Router.register('activity', guarded(renderActivity));
  Router.register('request', guarded((id) => (id ? renderDetail(id) : renderRequests())));
  Router.register('receipt', guarded((id) => (id ? renderReceipt(id) : renderRequests())));
  Router.register('circle', guarded(renderPeople));
  Router.register('profile', guarded((sub) => renderProfile(sub)));
  Router.register('workspace', guarded(renderWorkspace));
  Router.register('welcome', guarded(renderWelcome));
  let routerStarted = false;
  function route() {
    if (!me) return undefined;
    if (routerStarted) return Router.refresh();
    routerStarted = true;
    return Router.start();
  }

  // ---- Authentication provider boot ----
  async function boot(cfg) {
    if (!cfg || typeof cfg !== 'object') {
      show('signed-out');
      $('#auth-slot').textContent = 'Sign-in configuration could not be loaded. Check your connection and reload.';
      return;
    }
    if (cfg.authProvider === 'firebase') {
      await bootFirebase(cfg);
      return;
    }
    await bootClerk(cfg);
  }

  let firebaseScriptsPromise = null;
  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Firebase sign-in could not load. Check your connection and reload.'));
      document.head.append(script);
    });
  }
  function loadFirebaseScripts() {
    if (!firebaseScriptsPromise) {
      firebaseScriptsPromise = loadScriptOnce('https://www.gstatic.com/firebasejs/13.4.0/firebase-app-compat.js')
        .then(() => loadScriptOnce('https://www.gstatic.com/firebasejs/13.4.0/firebase-auth-compat.js'))
        .then(() => loadScriptOnce('/app/firebase-auth.js'));
    }
    return firebaseScriptsPromise;
  }

  function showFirebaseNotice(message, verification = false) {
    const notice = $('#firebase-auth-notice');
    notice.textContent = message;
    notice.hidden = !message;
    $('#firebase-verification-actions').hidden = !verification;
  }

  async function bootFirebase(cfg) {
    await loadFirebaseScripts();
    if (!cfg.firebaseConfig || !window.AuthProvider) {
      $('#auth-slot').textContent = 'Firebase sign-in is not configured correctly.';
      show('signed-out');
      return;
    }
    await window.AuthProvider.init(cfg.firebaseConfig);
    $('#sign-in').hidden = true;
    $('#firebase-auth').hidden = false;

    const mountAuth = () => {
      const current = window.AuthProvider.currentUser();
      $('#auth-slot').innerHTML = current
        ? '<button class="btn btn-secondary" id="firebase-sign-out" type="button">Sign out</button>'
        : '';
      $('#firebase-sign-out')?.addEventListener('click', () => window.AuthProvider.signOut().catch(() => {
        showFirebaseNotice('Could not sign out. Check your connection and try again.');
      }));
    };

    const displayError = (err) => showFirebaseNotice(window.AuthProvider.friendlyError(err));
    $('#firebase-login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const email = $('#firebase-email').value.trim();
      const password = $('#firebase-password').value;
      try {
        showFirebaseNotice('Signing in…');
        await window.AuthProvider.signInEmail(email, password);
      } catch (err) { displayError(err); }
    });
    $('#firebase-create-account').addEventListener('click', async () => {
      try {
        const email = $('#firebase-email').value.trim();
        const password = $('#firebase-password').value;
        if (!email || !password) return showFirebaseNotice('Enter your email address and a password first.');
        showFirebaseNotice('Creating your account…');
        await window.AuthProvider.createAccount(email, password);
        showFirebaseNotice('Check your inbox and verify your email address. Then return here and choose “I have verified my email”.', true);
      } catch (err) { displayError(err); }
    });
    $('#firebase-google-signin').addEventListener('click', async () => {
      try { showFirebaseNotice('Opening Google sign-in…'); await window.AuthProvider.signInGoogle(); }
      catch (err) { displayError(err); }
    });
    $('#firebase-reset-password').addEventListener('click', async () => {
      try {
        const email = $('#firebase-email').value.trim();
        if (!email) return showFirebaseNotice('Enter your email address first.');
        await window.AuthProvider.resetPassword(email);
        showFirebaseNotice('Password reset instructions have been sent when an account exists for this address.');
      } catch (err) { displayError(err); }
    });
    $('#firebase-resend-verification').addEventListener('click', async () => {
      try {
        await window.AuthProvider.sendVerification();
        showFirebaseNotice('Verification email sent. Check your inbox and spam folder.', true);
      } catch (err) { displayError(err); }
    });
    $('#firebase-check-verification').addEventListener('click', async () => {
      try {
        const user = await window.AuthProvider.reload();
        if (!user?.emailVerified) return showFirebaseNotice('Your email is not verified yet. Open the verification link in your inbox, then try again.', true);
        await user.getIdToken(true);
        await refresh();
      } catch (err) { displayError(err); }
    });

    // Firebase authentication state is the browser session; every API call carries its ID token.
    // Coalesce auth-state changes so only one /me request runs at a time.
    let inFlight = null;
    let again = false;
    const refreshOnce = async (user) => {
      mountAuth();
      if (!user) {
        me = null;
        Api.clearSaved().catch(() => {});
        show('signed-out');
        showFirebaseNotice('');
        return;
      }
      if (!user.emailVerified) {
        me = null;
        show('signed-out');
        showFirebaseNotice('Verify your email address before continuing. You can resend the verification email below.', true);
        return;
      }
      try {
        await loadUsers();
        await route();
        showFirebaseNotice('');
      } catch (err) {
        if (err.code === 'invite_only') { me = null; show('view-not-invited'); return; }
        if (err.code === 'email_unverified') {
          me = null;
          show('signed-out');
          showFirebaseNotice('Verify your email address before continuing.', true);
          return;
        }
        toast(err.message);
      }
    };
    const refresh = () => {
      if (inFlight) { again = true; return inFlight; }
      inFlight = (async () => {
        try {
          do {
            again = false;
            await refreshOnce(window.AuthProvider.currentUser());
          } while (again);
        } finally { inFlight = null; }
      })();
      return inFlight;
    };
    window.AuthProvider.onAuthStateChanged(() => refresh());
    await refresh();
  }

  async function bootClerk(cfg) {
    if (!cfg.clerkPublishableKey || !window.Clerk) {
      $('#auth-slot').textContent = 'Clerk sign-in is not configured.';
      show('signed-out');
      return;
    }
    const clerk = new window.Clerk(cfg.clerkPublishableKey, cfg.clerkProxyUrl ? { proxyUrl: cfg.clerkProxyUrl } : undefined);
    await clerk.load();
    clerkInstance = clerk;
    const mountAuth = () => {
      if (clerk.user) {
        clerk.mountUserButton(document.getElementById('auth-slot'));
      } else {
        $('#auth-slot').innerHTML = '<button class="btn btn-secondary" id="top-sign-in" type="button">Sign in</button>';
        $('#top-sign-in').addEventListener('click', () => clerk.openSignIn());
      }
    };
    let inFlight = null;
    let again = false;
    const refreshOnce = async () => {
      mountAuth();
      if (!clerk.user) { me = null; Api.clearSaved().catch(() => {}); show('signed-out'); return; }
      try { await loadUsers(); await route(); }
      catch (err) {
        if (err.code === 'invite_only') { me = null; show('view-not-invited'); return; }
        toast(err.message);
      }
    };
    const refresh = () => {
      if (inFlight) { again = true; return inFlight; }
      inFlight = (async () => {
        try { do { again = false; await refreshOnce(); } while (again); }
        finally { inFlight = null; }
      })();
      return inFlight;
    };
    $('#sign-in').addEventListener('click', () => clerk.openSignIn());
    clerk.addListener(refresh);
    await refresh();
  }

  const waitForClerk = () => new Promise((resolve) => {
    if (window.Clerk) return resolve();
    const t = setInterval(() => { if (window.Clerk) { clearInterval(t); resolve(); } }, 50);
    setTimeout(() => { clearInterval(t); resolve(); }, 10000);
  });
  fetch('/api/config', { credentials: 'same-origin' })
    .then((r) => r.ok ? r.json() : Promise.reject(new Error('config unavailable')))
    .then((cfg) => cfg.authProvider === 'firebase' ? boot(cfg) : waitForClerk().then(() => boot(cfg)))
    .catch((err) => {
      $('#auth-slot').textContent = 'Could not load sign-in.';
      console.error(err);
      show('signed-out');
    });
})();
