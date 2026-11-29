(() => {
  'use strict';
  const esc = window.Format.esc;
  const money = (c) => window.Money.formatInr(Number(c) || 0);
  const dayTime = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
  };
  const stateLabel = (value) => ({
    sent: 'Sent · awaiting confirmation',
    confirmed: 'Confirmed',
    not_received: 'Marked not received',
  }[value] || String(value || 'Not recorded'));

  async function render(root, { id }) {
    root.innerHTML = '<p class="muted" role="status">Preparing your receipt…</p>';
    let r;
    try {
      ({ receipt: r } = await window.Api.get(`/requests/${encodeURIComponent(id)}/receipt`));
    } catch (error) {
      root.innerHTML = `<div class="page-empty panel-card"><a class="text-link no-print" href="#/request/${encodeURIComponent(id)}">← Back to request</a><h1>Receipt unavailable</h1><p class="muted">${esc(error.status === 403 || error.status === 404 ? 'This receipt is available only to people who took part in the request.' : error.message)}</p></div>`;
      return;
    }

    const ids = new Set([r.borrowerId, r.trustedContactId, ...(r.lenders || []).map((l) => l.userId),
      ...(r.contributions || []).map((c) => c.contributorId),
      ...(r.repayments || []).flatMap((p) => [p.payerId, p.lenderId])]);
    const names = new Map();
    await Promise.all([...ids].filter((uid) => uid !== null && uid !== undefined).map(async (uid) => {
      try {
        const { user } = await window.Api.get(`/users/${encodeURIComponent(uid)}`);
        names.set(uid, user?.name || 'Former member');
      } catch { names.set(uid, 'Member'); }
    }));
    const name = (uid) => names.get(uid) || 'Member';
    const contributions = r.contributions || [];
    const repayments = r.repayments || [];
    const lenders = r.lenders || [];
    const stillOwed = lenders.reduce((sum, lender) => sum + (Number(lender.owedCents) || 0), 0);
    const contributionRows = contributions.length ? contributions.map((item) => `<tr>
      <td>${esc(name(item.contributorId))}</td><td class="numeric">${esc(money(item.amountCents))}</td>
      <td>${esc(stateLabel(item.status))}</td><td>${esc(item.utr || '—')}</td>
      <td>${esc(dayTime(item.createdAt))}</td><td>${item.confirmedAt ? `Confirmed by ${esc(name(r.borrowerId))}<span class="receipt-date">${esc(dayTime(item.confirmedAt))}</span>` : '—'}</td>
    </tr>`).join('') : '<tr><td colspan="6">No contributions recorded.</td></tr>';
    const repaymentRows = repayments.length ? repayments.map((item) => `<tr>
      <td>${esc(name(item.payerId))}</td><td>${esc(name(item.lenderId))}</td>
      <td class="numeric">${esc(money(item.amountCents))}</td><td>${esc(stateLabel(item.status))}</td>
      <td>${esc(item.utr || '—')}</td><td>${esc(dayTime(item.createdAt))}</td>
      <td>${item.confirmedAt ? `Confirmed by ${esc(name(item.lenderId))}<span class="receipt-date">${esc(dayTime(item.confirmedAt))}</span>` : '—'}</td>
    </tr>`).join('') : '<tr><td colspan="7">No repayments recorded.</td></tr>';
    const lenderRows = lenders.length ? lenders.map((item) => `<tr>
      <td>${esc(name(item.userId))}</td><td class="numeric">${esc(money(item.lentCents))}</td>
      <td class="numeric">${esc(money(item.repaidCents))}</td><td class="numeric">${esc(money(item.owedCents))}</td>
    </tr>`).join('') : '<tr><td colspan="4">No lenders yet.</td></tr>';

    root.innerHTML = `<div class="page-stack receipt-page">
      <div class="receipt-toolbar no-print"><a class="text-link" href="#/request/${encodeURIComponent(r.id)}">← Back to request</a>
        <div class="row-actions"><button class="btn btn-secondary" id="receipt-share" type="button">Share summary</button><button class="btn btn-primary" id="receipt-print" type="button">Print / Save PDF</button></div></div>
      <article class="panel-card receipt-document" id="receipt-document">
        <header class="receipt-header"><div><p class="eyebrow">Funds For Family · Transaction record</p><h1 id="receipt-title" tabindex="-1">Request receipt</h1>
          <p class="receipt-id">Request #${esc(r.id)} · Generated ${esc(dayTime(new Date().toISOString()))}</p></div>
          <span class="status-chip status-${r.status === 'repaid' ? 'success' : r.status === 'overdue' ? 'danger' : 'info'}">${esc(r.status)}</span></header>
        <section class="receipt-summary">
          <h2>${esc(r.purpose)}</h2>
          <p class="muted">${esc(r.category || 'Personal request')} · Borrower: ${esc(name(r.borrowerId))} · Trusted contact: ${esc(name(r.trustedContactId))}</p>
          <div class="metric-grid receipt-metrics">
            ${window.CardUI.metricCard('Requested', money(r.principalCents), `Repay by ${window.CardUI.dateLabel(r.repaymentDate)}`)}
            ${window.CardUI.metricCard('Confirmed contributions', money(r.totals?.confirmedCents), `${money(r.totals?.pendingCents)} pending confirmation`)}
            ${window.CardUI.metricCard('Still owed to lenders', money(stillOwed), 'Based on confirmed records')}
          </div>
        </section>
        <section class="receipt-section"><h2>Contributions</h2><div class="receipt-table-wrap"><table class="receipt-table">
          <thead><tr><th>Contributor</th><th>Amount</th><th>Status</th><th>UPI reference</th><th>Sent at</th><th>Confirmation</th></tr></thead><tbody>${contributionRows}</tbody>
        </table></div></section>
        <section class="receipt-section"><h2>Repayments</h2><div class="receipt-table-wrap"><table class="receipt-table">
          <thead><tr><th>Paid by</th><th>Paid to</th><th>Amount</th><th>Status</th><th>UPI reference</th><th>Sent at</th><th>Confirmation</th></tr></thead><tbody>${repaymentRows}</tbody>
        </table></div></section>
        <section class="receipt-section"><h2>Lender summary</h2><div class="receipt-table-wrap"><table class="receipt-table">
          <thead><tr><th>Lender</th><th>Lent</th><th>Repaid</th><th>Still owed</th></tr></thead><tbody>${lenderRows}</tbody>
        </table></div></section>
        <footer class="receipt-foot"><p>Funds For Family records transfers between members. It does not hold or move money. A transfer counts only when the receiving person confirms it.</p>
          <p>Keep this receipt with your own bank or UPI record. Amounts and references shown here reflect the records available at the time generated.</p></footer>
      </article>
      <p id="receipt-share-status" class="muted no-print" role="status"></p>
    </div>`;

    const summary = `Funds For Family request #${r.id}: ${r.purpose}. Requested ${money(r.principalCents)}; confirmed contributions ${money(r.totals?.confirmedCents)}; pending confirmation ${money(r.totals?.pendingCents)}; still owed ${money(stillOwed)}. Repay by ${r.repaymentDate}. This is a record of transfers between members, not a payment service.`;
    root.querySelector('#receipt-print').addEventListener('click', () => window.print());
    root.querySelector('#receipt-share').addEventListener('click', async () => {
      const status = root.querySelector('#receipt-share-status');
      status.textContent = '';
      try {
        if (navigator.share) { await navigator.share({ title: 'Funds For Family request receipt', text: summary }); return; }
        if (!navigator.clipboard?.writeText) throw new Error('Sharing is not available in this browser.');
        await navigator.clipboard.writeText(summary);
        status.textContent = 'Summary copied.';
      } catch (error) {
        if (error?.name !== 'AbortError') status.textContent = error.message || 'Could not share the summary.';
      }
    });
    root.querySelector('#receipt-title')?.focus();
  }

  window.ReceiptPage = { render };
})();