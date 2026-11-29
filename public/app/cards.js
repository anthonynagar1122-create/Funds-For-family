(() => {
  'use strict';

  const esc = window.Format.esc;
  const money = (paise) => window.Money.formatInr(Number.isFinite(Number(paise)) ? Number(paise) : 0);
  const STATUS = {
    awaiting_contact: ['Waiting for trusted contact', 'warn'],
    contact_declined: ['Choose another trusted contact', 'danger'],
    pending_verification: ['Awaiting verification', 'warn'],
    rejected: ['Not approved', 'danger'],
    open: ['Open for funding', 'info'],
    funded: ['Funded', 'success'],
    overdue: ['Overdue', 'danger'],
    repaid: ['Repaid', 'success'],
    withdrawn: ['Withdrawn', 'neutral'],
    closed: ['Closed', 'neutral'],
  };
  const CATEGORIES = {
    education: 'Education', medical: 'Medical', home: 'Home',
    family_event: 'Family event', work: 'Work or business',
    emergency: 'Emergency', other: 'Other',
  };

  function status(status) {
    const [label, tone] = STATUS[status] || [String(status || 'In progress'), 'neutral'];
    return `<span class="status-chip status-${tone}">${esc(label)}</span>`;
  }

  function dateLabel(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    if (!match) return 'Date not set';
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }

  function progress(confirmed, pending, principal, label = 'Funding progress') {
    const total = Math.max(0, Number(principal) || 0);
    const done = Math.max(0, Number(confirmed) || 0);
    const waiting = Math.max(0, Number(pending) || 0);
    const confirmedPct = total ? Math.min(100, Math.floor(done * 100 / total)) : 0;
    const pendingPct = total ? Math.min(100 - confirmedPct, Math.floor(waiting * 100 / total)) : 0;
    return `<div class="progress funding-progress" role="progressbar" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${confirmedPct}">
      <span class="progress-confirmed" style="width:${confirmedPct}%"></span><span class="progress-pending" style="width:${pendingPct}%"></span></div>`;
  }

  function requestCard(request, options = {}) {
    const id = encodeURIComponent(String(request.id));
    const href = `#/request/${id}`;
    const totals = request.totals || {};
    const confirmed = Number(totals.confirmedCents ?? request.raisedCents ?? request.raisedCents ?? 0);
    const pending = Number(totals.pendingCents ?? request.pendingCents ?? 0);
    const principal = Number(request.principalCents || 0);
    const pct = principal ? Math.min(100, Math.floor(confirmed * 100 / principal)) : 0;
    const category = CATEGORIES[request.category] || 'Personal request';
    const context = options.context || '';
    const due = request.status === 'overdue' && Number(request.daysOverdue) > 0
      ? `${request.daysOverdue} days overdue`
      : `Due ${dateLabel(request.repaymentDate)}`;
    return `<article class="card request-card" data-request-id="${esc(request.id)}" data-status="${esc(request.status)}">
      <div class="request-card-heading">
        <div class="request-card-title-group">
          <p class="eyebrow">${esc(category)}${context ? ` · ${esc(context)}` : ''}</p>
          <h3><a href="${href}">${esc(request.purpose || 'Fund request')}</a></h3>
        </div>
        ${status(request.status)}
      </div>
      <div class="request-card-amounts">
        <div><span>Confirmed</span><strong>${esc(money(confirmed))}</strong></div>
        <div><span>Pending</span><strong>${esc(money(pending))}</strong></div>
        <div><span>Requested</span><strong>${esc(money(principal))}</strong></div>
      </div>
      ${progress(confirmed, pending, principal)}
      <p class="request-card-progress-copy">${esc(money(confirmed))} confirmed, ${esc(money(pending))} waiting for confirmation · ${pct}% funded</p>
      <div class="request-card-footer">
        <span class="muted">${esc(due)}</span>
        <a class="text-link" href="${href}">View details <span aria-hidden="true">→</span></a>
      </div>
    </article>`;
  }

  function actionCard(item) {
    const title = esc(item.title || 'Needs your attention');
    const detail = item.detail ? `<p class="muted">${esc(item.detail)}</p>` : '';
    const amount = Number.isFinite(Number(item.amountCents))
      ? `<strong class="action-card-amount">${esc(money(item.amountCents))}</strong>`
      : '';
    return `<article class="card action-card">
      <div class="action-card-main"><span class="action-card-indicator" aria-hidden="true"></span><div><h3>${title}</h3>${detail}</div></div>
      ${amount}
      <a class="btn btn-primary btn-sm" href="${esc(item.href || '#/home')}">${esc(item.cta || 'Review')}</a>
    </article>`;
  }

  function metricCard(label, value, detail, tone = 'default') {
    return `<article class="metric-card metric-${esc(tone)}"><p class="eyebrow">${esc(label)}</p><p class="metric-value">${esc(value)}</p><p class="metric-detail">${esc(detail || '')}</p></article>`;
  }

  function personRow(user, action = '') {
    return `<li class="person-card"><div class="person-card-identity">${window.Format.avatar(user)}<div><strong>${esc(user.name)}</strong><span class="muted">Funds For Family member</span></div></div>${action}</li>`;
  }

  window.CardUI = { status, dateLabel, progress, requestCard, actionCard, metricCard, personRow, categories: CATEGORIES };
})();