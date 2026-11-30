(() => {
  'use strict';
  const esc = window.Format.esc;
  const FILTERS = [
    ['all', 'All requests'],
    ['open', 'Open for funding'],
    ['funded', 'Funded'],
    ['repaid', 'Repaid'],
  ];

  async function render(root, ctx = {}) {
    root.innerHTML = '<p class="muted" role="status">Loading requests…</p>';
    let requests = [];
    try {
      ({ requests = [] } = await window.Api.get('/feed'));
    } catch (error) {
      root.innerHTML = `<div class="page-empty panel-card"><h1>Requests</h1><h2>We could not load requests</h2><p class="muted">${esc(error.message)}</p><button class="btn btn-primary" id="requests-retry" type="button">Try again</button></div>`;
      root.querySelector('#requests-retry')?.addEventListener('click', () => render(root, ctx));
      return;
    }

    const nameCache = new Map();
    await Promise.all([...new Set(requests.map((r) => r.borrowerId).filter((id) => id !== undefined && id !== null))]
      .filter((id) => id !== ctx.me?.id)
      .map(async (id) => {
        try {
          const { user } = await window.Api.get(`/users/${encodeURIComponent(id)}`);
          if (user?.name) nameCache.set(id, user.name);
        } catch { /* name is optional; never block a permitted request card */ }
      }));

    root.innerHTML = `<div class="page-stack requests-page">
      <header class="page-heading">
        <div><p class="eyebrow">Your trusted circle</p><h1 id="requests-title" tabindex="-1">Requests</h1>
          <p class="lede">See requests from your mutual connections and follow what has been confirmed.</p></div>
        <a class="btn btn-primary desktop-only" href="#/new">Create a request</a>
      </header>
      <section class="panel-card requests-toolbar" aria-label="Find requests">
        <label class="sr-only" for="requests-search">Search requests</label>
        <input id="requests-search" type="search" placeholder="Search by purpose or member" autocomplete="off">
        <div class="filter-row" id="requests-filters" role="group" aria-label="Filter requests">
          ${FILTERS.map(([id, label], i) => `<button class="filter-chip" type="button" data-filter="${id}" aria-pressed="${i === 0 ? 'true' : 'false'}">${esc(label)}</button>`).join('')}
        </div>
      </section>
      <div class="section-heading-row"><h2 id="requests-results-heading">Requests in your circle</h2><span class="result-count" id="requests-count">${requests.length} ${requests.length === 1 ? 'request' : 'requests'}</span></div>
      <div class="request-grid" id="requests-list" aria-live="polite"></div>
      <div class="page-empty panel-card" id="requests-empty" hidden><h2 id="requests-empty-title">No matching requests</h2><p class="muted" id="requests-empty-copy">Try another filter or invite someone you trust.</p><div class="row-actions"><a class="btn btn-secondary" href="#/circle">Open your Circle</a><a class="btn btn-primary" href="#/new">Start a request</a></div></div>
    </div>`;

    const search = root.querySelector('#requests-search');
    const list = root.querySelector('#requests-list');
    const empty = root.querySelector('#requests-empty');
    const count = root.querySelector('#requests-count');
    let filter = 'all';

    function draw() {
      const q = search.value.trim().toLocaleLowerCase();
      const rows = requests.filter((r) => {
        const statusOk = filter === 'all' || r.status === filter;
        const borrower = r.borrowerId === ctx.me?.id ? 'your request' : (nameCache.get(r.borrowerId) || '');
        const text = `${r.purpose || ''} ${borrower} ${window.CardUI.categories[r.category] || ''}`.toLocaleLowerCase();
        return statusOk && (!q || text.includes(q));
      });
      list.innerHTML = rows.length ? rows.map((r) => {
        const context = r.borrowerId === ctx.me?.id ? 'Your request' : `From ${nameCache.get(r.borrowerId) || 'your circle'}`;
        return window.CardUI.requestCard(r, { context });
      }).join('') : '';
      empty.hidden = rows.length !== 0;
      count.textContent = `${rows.length} ${rows.length === 1 ? 'request' : 'requests'}`;
      root.querySelector('#requests-empty-title').textContent = requests.length ? 'No matching requests' : 'Your circle is quiet for now';
      root.querySelector('#requests-empty-copy').textContent = requests.length
        ? 'Try a different status or search term.'
        : 'When your mutual connections share an approved request, it will appear here. You can invite someone you trust to get started.';
    }

    search.addEventListener('input', draw);
    root.querySelector('#requests-filters').addEventListener('click', (event) => {
      const button = event.target.closest('[data-filter]');
      if (!button) return;
      filter = button.dataset.filter;
      root.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
      draw();
    });
    draw();
    root.querySelector('#requests-title')?.focus();
  }

  window.RequestsPage = { render };
})();