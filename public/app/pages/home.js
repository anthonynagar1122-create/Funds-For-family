(() => {
  'use strict';
  const esc = window.Format.esc;
  const inr = (c) => window.Money.formatInr(Number(c) || 0);

  const STATUS = {
    awaiting_contact: 'Waiting for trusted contact', contact_declined: 'Choose another trusted contact',
    withdrawn: 'Withdrawn', closed: 'Closed', pending_verification: 'Awaiting verification',
    rejected: 'Not approved', open: 'Open for funding', funded: 'Funded', overdue: 'Overdue', repaid: 'Repaid',
  };

  function greeting() {
    const h = new Date().getHours();
    return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  }

  function needText(n) {
    const who = n.otherName ? esc(n.otherName) : 'a member';
    const amt = typeof n.amountCents === 'number' ? ` ${esc(inr(n.amountCents))}` : '';
    switch (n.kind) {
      case 'confirm_contribution': return { title: `Confirm${amt} received from ${who}`, cta: 'Review', detail: 'Confirm only after the money has reached your account.' };
      case 'confirm_repayment': return { title: `Confirm${amt} repaid by ${who}`, cta: 'Review', detail: 'Confirm this repayment only after you receive it.' };
      case 'fix_contribution': return { title: `${who} says${amt} has not arrived`, cta: 'Fix', detail: 'Review the transfer record and resolve the difference.' };
      case 'fix_repayment': return { title: `${who} says your${amt} repayment has not arrived`, cta: 'Fix', detail: 'Review the repayment record before taking action.' };
      case 'contact_decision': return { title: `${who} asked you to be their trusted contact`, cta: 'Decide', detail: 'Accept or decline being named on this request.' };
      case 'verify': return { title: n.otherName ? `Verify a request from ${who}` : 'Verify a request', cta: 'Verify', detail: 'Review the purpose and available context.' };
      case 'repick_contact': return { title: `${who} declined. Choose another trusted contact`, cta: 'Choose', detail: 'Pick another mutual connection to continue.' };
      default: return { title: 'Needs your attention', cta: 'Open', detail: 'Review this request.' };
    }
  }

  function requestCard(r, kind) {
    const category = window.CardUI.categories[r.category] || 'Personal request';
    return window.CardUI.requestCard(r, { context: kind === 'mine' ? 'Your request' : 'You are helping fund' });
  }

  function lendingCard(r) {
    return `<article class="ledger-row lending-summary-card">
      <div class="ledger-row-main"><p class="eyebrow">${esc(STATUS[r.status] || r.status)}</p>
        <h3><a href="#/request/${encodeURIComponent(r.id)}">${esc(r.purpose || 'Request')}</a></h3>
        <p class="muted">You lent ${esc(inr(r.myLentCents))} · repaid ${esc(inr(r.myRepaidCents))}</p></div>
      <div class="ledger-row-amount"><strong>${esc(inr(r.myOwedCents))}</strong><span class="muted">Still owed to you</span>
        <a class="text-link" href="#/request/${encodeURIComponent(r.id)}">View details →</a></div>
    </article>`;
  }

  function actionCard(item) {
    const t = needText(item);
    const href = `#/request/${encodeURIComponent(item.requestId)}`;
    const amount = typeof item.amountCents === 'number' ? `<strong class="action-card-amount">${esc(inr(item.amountCents))}</strong>` : '';
    return `<article class="card action-card" data-kind="${esc(item.kind)}">
      <div class="action-card-main"><span class="action-card-indicator" aria-hidden="true"></span><div>
        <h3><a class="home-link" href="${href}">${t.title}</a></h3><p class="muted">${esc(t.detail)}</p></div></div>
      <div class="action-card-side">${amount}<a class="btn btn-primary btn-sm" href="${href}">${esc(t.cta)}</a></div>
    </article>`;
  }

  function total(rows, key) { return rows.reduce((sum, row) => sum + (Number(row[key]) || 0), 0); }

  async function render(root, ctx = {}) {
    root.innerHTML = '<p class="muted" role="status">Loading your overview…</p>';
    let data;
    try { data = await window.Api.get('/home'); }
    catch (error) {
      root.innerHTML = `<div class="page-empty panel-card"><h1 id="home-title" tabindex="-1">Home</h1><h2>We could not load your overview</h2><p class="muted">${esc(error.message)}</p><button class="btn btn-primary" id="home-retry" type="button">Try again</button></div>`;
      root.querySelector('#home-retry')?.addEventListener('click', () => render(root, ctx));
      return;
    }

    const needs = data.needsYou || [];
    const mine = data.myRequests || [];
    const lending = data.myLending || [];
    const firstName = String(ctx.me?.name || 'there').trim().split(/\s+/)[0];
    const owed = total(lending, 'myOwedCents');
    const lent = total(lending, 'myLentCents');
    const confirmedForRequests = total(mine, 'totals.confirmedCents');
    const hasRecords = needs.length + mine.length + lending.length > 0;

    const metrics = `<div class="metric-grid home-metrics">
      ${window.CardUI.metricCard('Needs your attention', String(needs.length), needs.length ? 'Actions waiting for you' : 'You are all caught up', needs.length ? 'warm' : 'default')}
      ${window.CardUI.metricCard('Your active requests', String(mine.filter((r) => ['awaiting_contact','contact_declined','pending_verification','open','funded','overdue'].includes(r.status)).length), `${mine.length} total requests recorded`)}
      ${window.CardUI.metricCard('Still owed to you', inr(owed), `From ${lending.length} requests · ${inr(lent)} confirmed lent`)}
    </div>`;

    const needsHtml = needs.length
      ? `<ul class="cards home-action-list" id="needs-list">${needs.map((item) => `<li>${actionCard(item)}</li>`).join('')}</ul>`
      : '<div class="empty-inline" id="needs-empty">Nothing needs you right now. We will show actions here when someone needs your confirmation or decision.</div>';

    root.innerHTML = `<div class="page-stack home-page">
      <header class="home-welcome page-heading">
        <div><p class="eyebrow">Your trusted circle</p><h1 id="home-title" tabindex="-1">${esc(greeting())}, ${esc(firstName)}</h1>
          <p class="lede">Here is what needs your attention and what is happening across your requests.</p></div>
        <a class="btn btn-primary" href="#/new">Create a request</a>
      </header>
      <section class="home-needs" aria-labelledby="needs-title">
        <div class="section-heading-row"><div><p class="eyebrow">Next steps</p><h2 id="needs-title">Needs you <span class="needs-counter" id="needs-count">${needs.length}</span></h2></div>
          <span class="result-count">${needs.length ? 'Action required' : 'All caught up'}</span></div>
        ${needsHtml}
      </section>
      ${metrics}
      <section aria-labelledby="mine-title" class="home-section">
        <div class="section-heading-row"><div><p class="eyebrow">Borrowing</p><h2 id="mine-title">My requests</h2></div><a class="text-link" href="#/activity">View activity →</a></div>
        ${mine.length ? `<div class="request-grid" id="my-requests">${mine.map((r) => requestCard(r, 'mine')).join('')}</div>` : '<div class="empty-inline">You have no requests yet. <a href="#/new">Start a request</a> when you need support.</div>'}
      </section>
      <section aria-labelledby="lend-title" class="home-section">
        <div class="section-heading-row"><div><p class="eyebrow">Lending</p><h2 id="lend-title">My lending</h2></div><a class="text-link" href="#/activity">View all activity →</a></div>
        ${lending.length ? `<div class="ledger-list" id="my-lending">${lending.map(lendingCard).join('')}</div>` : '<div class="empty-inline">You have not lent anything yet. Requests from your mutual circle appear under <a href="#/requests">Requests</a>.</div>'}
      </section>
      <p class="home-disclaimer muted">Funds For Family records transfers between people. It does not hold or move money. A transfer counts only after the receiving person confirms it.</p>
    </div>`;

    // Preserve the original new-member actions while giving the empty screen a clearer hierarchy.
    if (!hasRecords) {
      const section = root.querySelector('.home-needs');
      section.insertAdjacentHTML('afterend', `<section class="page-empty panel-card" id="home-empty">
        <p class="eyebrow">A simple place to begin</p><h2>Nothing here yet</h2>
        <p>Start with a request, or invite someone you trust to join your circle.</p>
        <div class="row-actions"><a class="btn btn-primary" href="#/new">Start a request</a><a class="btn btn-secondary" href="#/circle">Invite someone you trust</a></div>
      </section>`);
    }
  }

  window.HomePage = { render, needText };
})();