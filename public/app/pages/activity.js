(() => {
  'use strict';
  const esc = window.Format.esc;
  const money = (c) => window.Money.formatInr(c);
  const sections = [
    ['borrowing', 'Borrowing', 'Requests you created', 'You have not made a request yet.'],
    ['lending', 'Lending', 'Requests you helped fund', 'You have not funded a request yet.'],
    ['repayments.made', 'Repayments made', 'Money you have repaid', 'No repayments recorded yet.'],
    ['repayments.received', 'Repayments received', 'Money repaid to you', 'No repayments received yet.'],
    ['roles.trustedContact', 'Trusted contact', 'Requests where someone named you', 'No trusted-contact activity yet.'],
    ['roles.verifier', 'Verification', 'Purposes you reviewed', 'No verification activity yet.'],
  ];

  function get(data, path) { return path.split('.').reduce((v, key) => v?.[key], data) || []; }
  function row(item) {
    const amount = Number(item.myAmountCents) > 0 ? `<strong>${esc(money(item.myAmountCents))}</strong>` : '<span class="muted">No amount recorded for this role</span>';
    return `<article class="ledger-row"><div class="ledger-row-main"><p class="eyebrow">${esc(item.myRole || 'Member activity')}</p><h3><a href="#/request/${encodeURIComponent(item.requestId)}">${esc(item.purpose || 'Request')}</a></h3><p class="muted">Due ${esc(window.CardUI.dateLabel(item.repaymentDate))} · ${esc(item.status)}</p></div><div class="ledger-row-amount">${amount}<a class="text-link" href="#/request/${encodeURIComponent(item.requestId)}">View <span aria-hidden="true">→</span></a></div></article>`;
  }

  async function render(root) {
    root.innerHTML = '<p class="muted" role="status">Loading your activity…</p>';
    const data = await window.Api.get('/activity');
    const total = sections.reduce((n, [key]) => n + get(data, key).length, 0);
    root.innerHTML = `<div class="page-stack activity-page"><header class="page-heading"><div><p class="eyebrow">Your records</p><h1 id="activity-title" tabindex="-1">Activity</h1><p class="lede">A personal view of the requests, lending and repayments you have taken part in.</p></div><a class="btn btn-secondary" href="#/profile/statement">Open statement</a></header>
      <div class="metric-grid activity-summary">${window.CardUI.metricCard('Activity records', String(total), 'Across all your roles')}</div>
      ${sections.map(([key, title, description, empty]) => {
        const rows = get(data, key);
        return `<section class="panel-card activity-section" aria-labelledby="activity-${key.replace('.', '-')}-title"><div class="section-heading-row"><div><h2 id="activity-${key.replace('.', '-')}-title">${esc(title)}</h2><p class="muted">${esc(description)}</p></div><span class="result-count">${rows.length}</span></div>${rows.length ? `<div class="ledger-list">${rows.map(row).join('')}</div>` : `<p class="empty-inline">${esc(empty)}</p>`}</section>`;
      }).join('')}
    </div>`;
    root.querySelector('#activity-title')?.focus();
  }

  window.ActivityPage = { render };
})();