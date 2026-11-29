(() => {
  'use strict';
  const esc = window.Format.esc;
  const STATE = { open: 'Open', accepted: 'Accepted', revoked: 'Revoked', expired: 'Expired', superseded: 'Superseded' };

  const person = (u, action) => `<li class="person">${window.Format.avatar(u)}<span class="person-name">${esc(u.name)}</span>${action || ''}</li>`;
  function group(title, id, users, action, emptyText) {
    return `<section class="panel-card circle-group" aria-labelledby="${id}-h"><h2 id="${id}-h">${esc(title)} (${users.length})</h2>
      ${users.length ? `<ul class="list" id="${id}">${users.map((u) => person(u, action ? action(u) : '')).join('')}</ul>` : `<p class="empty">${esc(emptyText)}</p>`}</section>`;
  }

  function listsHtml({ following, followers, mutual }) {
    const mutualIds = new Set(mutual.map((u) => u.id));
    const followingIds = new Set(following.map((u) => u.id));
    const followingOnly = following.filter((u) => !mutualIds.has(u.id));
    const followersOnly = followers.filter((u) => !mutualIds.has(u.id) && !followingIds.has(u.id));
    const unfollow = (u) => `<button class="btn btn-ghost" type="button" data-unfollow="${esc(u.id)}" aria-label="Unfollow ${esc(u.name)}">Unfollow</button>`;
    const followBack = (u) => `<button class="btn btn-secondary" type="button" data-follow-back="${esc(u.id)}" aria-label="Follow back ${esc(u.name)}">Follow back</button>`;
    return group('Mutual', 'circle-mutual', mutual, unfollow, 'No mutual connections yet. You see requests only from people you follow and who follow you.')
      + group('Following only', 'circle-following', followingOnly, unfollow, 'Nobody here. These are people you follow who have not followed you back.')
      + group('Followers only', 'circle-followers', followersOnly, followBack, 'Nobody here. These are people who follow you and wait for you to follow back.');
  }

  function invitesHtml(list) {
    if (!list.length) return '<p class="empty">You have not invited anyone yet.</p>';
    return `<ul class="list" id="my-invites">${list.map((i) => `<li class="person"><span class="person-name">${esc(i.email)}</span>
      <span class="badge">${esc(STATE[i.state] ?? i.state)}</span>
      ${i.state === 'open' ? `<button class="btn btn-ghost" type="button" data-revoke="${esc(i.id)}" aria-label="Revoke invite for ${esc(i.email)}">Revoke</button>` : ''}</li>`).join('')}</ul>`;
  }

  const left = (n) => `${n} ${n === 1 ? 'invite' : 'invites'} left this month`;

  async function render(root, ctx = {}) {
    root.innerHTML = '<p class="muted" role="status">Loading…</p>';
    const [conn, inv] = await Promise.all([window.Api.get('/connections'), window.Api.get('/invites')]);
    root.innerHTML = `<div class="page-stack circle-page">
      <header class="page-heading"><div><p class="eyebrow">People you trust</p><h1 id="circle-title" tabindex="-1">Your circle</h1>
        <p class="lede">Requests are shared only with people who follow each other. Add someone you know and keep your connections up to date.</p></div></header>
      <div id="circle-lists" class="circle-groups"></div>
      <section class="panel-card circle-invite" aria-labelledby="invite-h"><p class="eyebrow">Bring someone in</p><h2 id="invite-h">Invite someone</h2>
        <form id="invite-form" class="stack" novalidate>
          <label for="f-invite">Email address to invite</label>
          <input id="f-invite" type="email" autocomplete="off" required aria-describedby="invite-error">
          <p class="error" id="invite-error" role="alert"></p>
          <button class="btn btn-primary" type="submit" id="invite-submit">Create invite</button>
        </form>
        <div id="invite-result" aria-live="polite"></div>
      </section>
      <section class="panel-card circle-invites" aria-labelledby="mine-h"><p class="eyebrow">Your invitations</p><h2 id="mine-h">My invites</h2><div id="my-invites-box"></div></section>
      </div>`;
    const $ = (s) => root.querySelector(s);
    $('#circle-lists').innerHTML = listsHtml(conn);
    $('#my-invites-box').innerHTML = invitesHtml(inv.invites || []);

    const reloadInvites = async () => { $('#my-invites-box').innerHTML = invitesHtml((await window.Api.get('/invites')).invites || []); };

    const reloadLists = async () => { try { $('#circle-lists').innerHTML = listsHtml(await window.Api.get('/connections')); } catch { /* the action worked; the list refreshes next visit */ } };

    $('#circle-lists').addEventListener('click', async (ev) => {
      const li = ev.target.closest('li.person');
      const ask = ev.target.closest('[data-unfollow]');
      if (ask && li) {
        const name = li.querySelector('.person-name').textContent;
        const id = ask.dataset.unfollow;
        li.dataset.restore = li.innerHTML;
        li.querySelector('.person-name').insertAdjacentHTML('afterend', `<span class="person-confirm" role="group" aria-label="Confirm unfollow"><span>Unfollow ${esc(name)}?</span>
          <button class="btn btn-secondary" type="button" data-unfollow-confirm="${esc(id)}">Confirm</button>
          <button class="btn btn-ghost" type="button" data-unfollow-cancel>Cancel</button></span>`);
        ask.remove();
        li.querySelector('[data-unfollow-confirm]').focus();
        return;
      }
      if (ev.target.closest('[data-unfollow-cancel]') && li) { li.innerHTML = li.dataset.restore; return; }
      const conf = ev.target.closest('[data-unfollow-confirm]');
      if (conf) {
        conf.disabled = true;
        try { await window.Api.delete(`/follows/${encodeURIComponent(conf.dataset.unfollowConfirm)}`); }
        catch (err) { conf.disabled = false; ctx.toast?.(err.message); return; }
        ctx.toast?.('Unfollowed');
        await reloadLists();
        return;
      }
      const b = ev.target.closest('[data-follow-back]');
      if (!b) return;
      b.disabled = true;
      try { await window.Api.post('/follows', { userId: Number(b.dataset.followBack) }); }
      catch (err) { b.disabled = false; ctx.toast?.(err.message); return; }
      ctx.toast?.('Following');
      await reloadLists();
    });

    $('#my-invites-box').addEventListener('click', async (ev) => {
      const b = ev.target.closest('[data-revoke]');
      if (!b) return;
      b.disabled = true;
      try { await window.Api.delete(`/invites/${encodeURIComponent(b.dataset.revoke)}`); }
      catch (err) { b.disabled = false; ctx.toast?.(err.message); return; }
      try { await reloadInvites(); } catch { /* revoked; list refreshes next visit */ }
    });

    $('#invite-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const input = $('#f-invite');
      const err = $('#invite-error');
      const btn = $('#invite-submit');
      err.textContent = '';
      $('#invite-result').innerHTML = '';
      const email = input.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = 'Enter a valid email address'; input.focus(); return; }
      btn.disabled = true;
      try {
        const out = await window.Api.post('/invites', { email });
        // The link lives only in this closure and in the share buttons. It is not printed, stored, or put in the URL.
        const link = out.link;
        $('#invite-result').innerHTML = `<div class="card" id="invite-card"><p>Invite created for ${esc(email)}. Share it now; the link is shown only once.</p>
          <p id="invites-left">${esc(left(out.remainingThisMonth))}</p>
          <div class="row-actions"><a class="btn btn-primary" id="wa-share" href="${esc(out.whatsappUrl)}" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
          <button class="btn btn-secondary" type="button" id="copy-link">Copy link</button></div>
          <p class="muted" id="copy-status" role="status"></p></div>`;
        $('#copy-link').addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(link); $('#copy-status').textContent = 'Link copied'; }
          catch { $('#copy-status').textContent = 'Could not copy. Use WhatsApp instead.'; }
        });
        input.value = '';
      } catch (e) {
        err.textContent = e.message;
        input.focus();
        return;
      } finally { btn.disabled = false; }
      try { await reloadInvites(); } catch { /* the invite exists; the list refreshes next visit */ }
    });
  }

  window.CirclePage = { render };
})();
