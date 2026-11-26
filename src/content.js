/* Content script on moxfield.com: "CZ stock" button on deck pages + results panel. */
'use strict';

(function () {
  const HOST_ID = 'mcz-stock-host';
  const BOARDS = ['commanders', 'companions', 'mainboard', 'sideboard']; // maybeboard is never included
  const PARALLEL = 3;

  let host = null, root = null, running = false;

  // ---------- deck ----------

  function deckIdFromUrl() {
    const m = location.pathname.match(/^\/decks\/([A-Za-z0-9_-]{10,})/);
    return m && !['public', 'personal', 'following', 'liked'].includes(m[1]) ? m[1] : null;
  }

  async function loadDeck(id) {
    const r = await fetch('https://api2.moxfield.com/v3/decks/all/' + id, { credentials: 'include' });
    if (!r.ok) throw new Error('Moxfield deck API: HTTP ' + r.status);
    const deck = await r.json();
    const byName = new Map();
    for (const b of BOARDS) {
      const board = deck.boards && deck.boards[b];
      for (const e of Object.values((board && board.cards) || {})) {
        const c = e.card || {};
        if (/^Basic Land/.test(c.type_line || '')) continue;
        const prev = byName.get(c.name);
        if (prev) prev.qty += e.quantity;
        else byName.set(c.name, { name: c.name, qty: e.quantity, set: c.set, scryfallId: c.scryfall_id });
      }
    }
    return { name: deck.name, cards: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  // ---------- UI ----------

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font: 13px/1.4 system-ui, sans-serif; }
    .btn { position: fixed; right: 18px; top: 50%; transform: translateY(-50%); z-index: 2147483646; padding: 9px 14px;
      border: 0; border-radius: 20px; background: #c0392b; color: #fff; font-weight: 600;
      cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.35); }
    .panel { position: fixed; top: 0; right: 0; bottom: 0; width: min(520px, 100vw); z-index: 2147483647;
      background: #1e1f24; color: #e8e8ea; box-shadow: -4px 0 16px rgba(0,0,0,.5);
      display: flex; flex-direction: column; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #333; }
    header b { flex: 1; font-size: 14px; }
    header button { background: #333; color: #eee; border: 0; border-radius: 4px; padding: 4px 9px; cursor: pointer; }
    .body { overflow: auto; flex: 1; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 4px 10px; border-bottom: 1px solid #2c2d33; vertical-align: top; }
    th { position: sticky; top: 0; background: #26272d; font-weight: 600; }
    td.q { width: 2.5em; text-align: right; color: #aaa; }
    a { color: inherit; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .ok { color: #6fcf7f; } .some { color: #f0b24a; } .none { color: #777; } .err { color: #ff7b7b; }
    .muted { color: #999; } footer { padding: 8px 12px; border-top: 1px solid #333; color: #bbb; }
  `;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const k of kids) e.append(k);
    return e;
  }

  function ensureHost() {
    if (host && document.body.contains(host)) return;
    host = el('div', { id: HOST_ID });
    root = host.attachShadow({ mode: 'open' });
    root.append(el('style', {}, CSS));
    root.append(el('button', { class: 'btn', onclick: openPanel }, 'CZ stock'));
    document.body.append(host);
  }

  function removeHost() {
    if (host) host.remove();
    host = root = null;
  }

  // Moxfield is a single-page app: show the button only while a deck is open.
  function sync() {
    if (deckIdFromUrl()) ensureHost(); else removeHost();
  }

  // ---------- run ----------

  async function search(shop, name) {
    for (let attempt = 0; ; attempt++) {
      const res = await browser.runtime.sendMessage({ type: 'search', shop, name });
      if (res.ok || !res.retry || attempt >= 3) return res;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }

  function summarize(offers, qty) {
    // Milestone 2 defaults: NM, English, foil and non-foil, cheapest first.
    const fit = offers.filter((o) => o.condition === 'NM' && o.language === 'EN')
      .sort((a, b) => a.priceCzk - b.priceCzk);
    if (!fit.length) return { cls: 'none', text: '—' };
    const total = fit.reduce((s, o) => s + o.available, 0);
    return {
      cls: total >= qty ? 'ok' : 'some',
      text: `${fit[0].priceCzk} Kč · ${total} ks ${total >= qty ? '✔' : '⚠'}`,
    };
  }

  async function openPanel() {
    const old = root.querySelector('.panel');
    if (old) { old.remove(); return; }
    const body = el('div', { class: 'body' }, el('p', { class: 'muted', style: 'padding:10px' }, 'Loading deck…'));
    const footer = el('footer', {}, '');
    const panel = el('div', { class: 'panel' },
      el('header', {}, el('b', {}, 'CZ stock'), el('button', { onclick: () => panel.remove() }, 'Close')),
      body, footer);
    root.append(panel);
    if (running) return;
    running = true;
    try {
      const deck = await loadDeck(deckIdFromUrl());
      const tbody = el('tbody');
      body.replaceChildren(el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, '#'), el('th', {}, 'Card'), el('th', {}, 'Černý rytíř'))),
        tbody));
      const rows = deck.cards.map((c) => {
        const cell = el('td', { class: 'muted' }, '…');
        tbody.append(el('tr', {}, el('td', { class: 'q' }, String(c.qty)), el('td', {}, c.name), cell));
        return { c, cell };
      });
      let done = 0;
      footer.textContent = `0 / ${rows.length} checked`;
      const queue = rows.slice();
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let row; (row = queue.shift());) {
          const res = await search('cernyrytir', row.c.name);
          if (!res.ok) {
            row.cell.className = 'err';
            row.cell.textContent = res.error;
          } else {
            const s = summarize(res.offers, row.c.qty);
            row.cell.className = s.cls;
            row.cell.replaceChildren(el('a', { href: res.url, target: '_blank', rel: 'noopener' }, s.text));
          }
          footer.textContent = `${++done} / ${rows.length} checked`;
        }
      }));
    } catch (e) {
      body.replaceChildren(el('p', { class: 'err', style: 'padding:10px' }, String(e.message || e)));
    } finally {
      running = false;
    }
  }

  sync();
  let last = location.href;
  setInterval(() => { if (location.href !== last) { last = location.href; sync(); } }, 500);
})();
