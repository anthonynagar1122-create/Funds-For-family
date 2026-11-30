(() => {
  'use strict';
  const esc = window.Format.esc;
  const money = (c) => window.Money.formatInr(Number(c) || 0);

  function get(data, path) {
    return path.split('.').reduce((value, key) => value?.[key], data) || [];
  }

  function row(item) {
    const amount = Number(item.myAmountCents) > 0
      ? `<strong>${esc(money(item.myAmountCents))}</strong>`
      : '<span class="muted">No amount recorded for this role</span>';
    return `<article class="ledger-row"><div class="ledger-row-main">
      <p class="eyebrow">${esc(item.myRole || 'Member activity')}</p>
      <h3><a href="#/request/${encodeURIComponent(item.requestId)}">${esc(item.purpose || 'Request')}</a></h3>
      <p class="muted">Due ${esc(window.CardUI.dateLabel(item.repaymentDate))} · ${esc(item.status)}</p>
    </div><div class="ledger-row-amount">${amount}<a class="text-link" href="#/request/${encodeURIComponent(item.requestId)}">View <span aria-hidden="true">→</span></a></div></article>`;
  }

  function group(id, title, description, rows, emptyCopy) {
    return `<section id="activity-${id}" class="panel-card activity-section" aria-labelledby="activity-${id}-title">
      <div class="section-heading-row"><div><h2 id="activity-${id}-title">${esc(title)}</h2><p class="muted">${esc(description)}</p></div>
        <span class="result-count">${rows.length}</span></div>
      ${rows.length ? `<div class="ledger-list">${rows.map(row).join('')}</div>` : `<p class="empty empty-inline">${esc(emptyCopy)}</p>`}
    </section>`;
  }

  async function render(root) {
    root.innerHTML = '<p class="muted" role="status">Loading your activity…</p>';
    const data = await window.Api.get('/activity');
    const borrowing = get(data, 'borrowing');
    const lending = get(data, 'lending');
    const repayments = [...get(data, 'repayments.made'), ...get(data, 'repayments.received')];
    const roles = [...get(data, 'roles.trustedContact'), ...get(data, 'roles.verifier')];
    const total = borrowing.length + lending.length + repayments.length + roles.length;

    root.innerHTML = `<div class="page-stack activity-page">
      <header class="page-heading"><div><p class="eyebrow">Your records</p><h1 id="activity-title" tabindex="-1">Activity</h1>
        <p class="lede">A personal view of the requests, lending, repayments and decisions you have taken part in.</p></div>
        <a class="btn btn-secondary" href="#/profile/statement">Open statement</a></header>
      <div class="metric-grid activity-summary">${window.CardUI.metricCard('Activity records', String(total), 'Across all your roles')}</div>
      ${group('borrowing', 'Borrowing', 'Requests you created', borrowing, 'You have not made a request yet.')}
      ${group('lending', 'Lending', 'Requests you helped fund', lending, 'You have not funded a request yet.')}
      ${group('repayments', 'Repayments', 'Confirmed repayments made and received', repayments, 'No confirmed repayments recorded yet.')}
      ${group('roles', 'Other roles', 'Trusted-contact decisions and verification reviews', roles, 'No trusted-contact or verification activity yet.')}
    </div>`;
    root.querySelector('#activity-title')?.focus();
  }

  window.ActivityPage = { render };
})();