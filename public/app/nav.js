(() => {
  'use strict';
  const esc = (window.Format && window.Format.esc) || ((s) => String(s ?? ''));
  const ALIASES = { '': 'home', people: 'circle', feed: 'requests', activity: 'activity', request: 'request', admin: 'workspace' };
  const renderers = new Map();
  let current = { name: 'home', params: [] };
  let onChange = null;

  function parse(hash) {
    const parts = String(hash || '').replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    const name = ALIASES[parts[0] || ''] ?? (parts[0] || 'home');
    if (!renderers.has(name)) return { name: 'home', params: [] };
    return { name, params: parts.slice(1) };
  }

  function register(name, renderFn) { renderers.set(name, renderFn); }
  async function dispatch() {
    current = parse(location.hash);
    if (onChange) onChange(current);
    return renderers.get(current.name)(...current.params);
  }
  function go(hash) {
    const target = String(hash).startsWith('#') ? String(hash) : '#/' + String(hash);
    if (location.hash === target) return dispatch();
    location.hash = target;
    return undefined;
  }

  const TAB_FOR = {
    home: 'home', requests: 'requests', feed: 'requests', request: 'requests', receipt: 'requests',
    activity: 'requests', new: 'new', circle: 'circle', profile: 'profile',
    workspace: 'workspace',
  };
  const MEMBER_TABS = [
    { id: 'home', label: 'Home' },
    { id: 'requests', label: 'Requests' },
    { id: 'new', label: '+ New', cls: 'tab-new' },
    { id: 'circle', label: 'Circle' },
    { id: 'profile', label: 'Profile' },
  ];

  function renderNav(me, route = current) {
    const nav = document.getElementById('primary-nav');
    const desktopNew = document.getElementById('desktop-new-request');
    if (!nav) return;
    const visible = !!me && me.welcomedAt !== null && me.termsAcceptedAt !== null;
    nav.hidden = !visible;
    if (desktopNew) desktopNew.hidden = !visible;
    const tabs = [...MEMBER_TABS];
    if (me && me.isAdmin === true) tabs.push({ id: 'workspace', label: 'Admin', cls: 'tab-workspace' });
    else if (me && me.isVerifier === true) tabs.push({ id: 'workspace', label: 'Verify', cls: 'tab-workspace' });
    const active = TAB_FOR[route.name];
    nav.innerHTML = tabs.map((tab) => {
      const href = tab.id === 'requests' ? '#/requests' : tab.id === 'new' ? '#/new' : tab.id === 'workspace' ? '#/workspace' : '#/' + tab.id;
      return `<a class="tab ${tab.cls || ''}" id="nav-${esc(tab.id)}" href="${href}"${tab.id === active ? ' aria-current="page"' : ''}>${esc(tab.label)}</a>`;
    }).join('');
  }

  let navMe = null;
  function setUser(me) { navMe = me; renderNav(me); }
  function start() {
    onChange = (route) => renderNav(navMe, route);
    window.addEventListener('hashchange', dispatch);
    return dispatch();
  }

  window.Router = { go, register, start, refresh: dispatch, parse, current: () => current };
  window.Nav = { render: renderNav, setUser };
})();