/* Content script on moxfield.com: "CZ stock" button on deck pages + results panel.
 * Deck reading, owned copies and pricing live in src/logic.js (loaded before this file). */
'use strict';

(function () {
  const HOST_ID = 'mcz-stock-host';
  const BTN_ID = 'mcz-stock-btn';
  // parallel = requests at a time to that shop. Černý rytíř rate-limits (HTTP 429), Najáda is slow
  // per request (~3 s) but handled 6 at once without slowing down (tested 2026-11-26).
  const SHOPS = [
    { id: 'cernyrytir', label: 'Černý rytíř', parallel: 3 },
    { id: 'najada', label: 'Najáda', parallel: 6 },
  ];
  const PREFS_KEY = 'prefs';
  const DEFAULT_PREFS = {
    worseConditions: false, // false = Near Mint only
    otherLanguages: false,  // false = English only
    foil: 'any',            // any | nonfoil | foil
    skipBasics: true,
    skipOwned: false,       // true = subtract the copies in your Moxfield collection
    freeCopiesOnly: false,  // true = copies assigned to other decks don't count as owned
    docked: false,          // true = panel sits beside the page instead of over it
    totalPrice: false,      // true = cells show what all the copies still needed cost, not one copy
  };

  let host = null, root = null;
  let state = null; // { deckId, deck, rows, panel, ... } for the deck whose panel was opened
  let prefs = { ...DEFAULT_PREFS };

  // ---------- deck ----------

  function deckIdFromUrl() {
    const m = location.pathname.match(/^\/decks\/([A-Za-z0-9_-]{10,})/);
    return m && !['public', 'personal', 'following', 'liked'].includes(m[1]) ? m[1] : null;
  }

  // Deck and viewer data captured from Moxfield's own requests by src/page-hook.js (which runs in the page,
  // so it also sees private decks and your collection counts). deck id -> { deck, viewer }
  const captured = new Map();
  const isObj = (x) => !!x && typeof x === 'object';

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (ev.source !== window || !isObj(d) || d.source !== 'mcz-hook') return;
    if (typeof d.id !== 'string' || !isObj(d.data) || !['deck', 'viewer'].includes(d.kind)) return;
    const entry = captured.get(d.id) || {};
    entry[d.kind] = d.data;
    captured.set(d.id, entry);
    if (d.kind === 'viewer' && state && state.deckId === d.id && state.deck) {
      applyOwned();
      render();
    }
  });

  function askHook(id) {
    window.postMessage({ source: 'mcz-content', kind: 'ask', id }, location.origin);
  }

  async function capturedDeck(id, waitMs) {
    askHook(id);
    for (const end = Date.now() + waitMs; Date.now() < end;) {
      const e = captured.get(id);
      if (e && e.deck) return e.deck;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }

  async function loadDeck(id) {
    let deck = await capturedDeck(id, 2000);
    if (!deck) { // capture missed (or broke): read it ourselves; works for public and unlisted decks
      const r = await fetch('https://api2.moxfield.com/v3/decks/all/' + id, { credentials: 'include' });
      if ([401, 403, 404].includes(r.status)) {
        throw new Error('Could not read this deck (HTTP ' + r.status + '). If it is private, make sure you are ' +
          'logged in to Moxfield, reload the page and open the panel again.');
      }
      if (!r.ok) throw new Error('Moxfield deck API: HTTP ' + r.status);
      deck = await r.json();
    }
    return deckCards(deck);
  }

  // ---------- owned cards (from the viewer data) ----------

  function viewerFor(id) {
    const e = captured.get(id);
    return e && e.viewer;
  }

  // Sets c.owned on every card of the open deck (0 when there is no viewer data).
  function applyOwned() {
    if (!state || !state.deck) return;
    const owned = ownedByName(viewerFor(state.deckId), prefs.freeCopiesOnly);
    for (const c of state.deck.cards) c.owned = owned.get(c.name) || 0;
    updateOwnedSettings();
  }

  const ownedActive = () => !!(prefs.skipOwned && state && viewerFor(state.deckId));
  // Copies still to buy.
  const need = (c) => (ownedActive() ? Math.max(0, c.qty - c.owned) : c.qty);
  // Rows that take part in the check: not a skipped basic, not fully owned.
  const active = (r) => !(prefs.skipBasics && r.c.basic) && need(r.c) > 0;

  // ---------- prefs ----------

  async function loadPrefs() {
    try {
      const got = await browser.storage.local.get(PREFS_KEY);
      prefs = { ...DEFAULT_PREFS, ...(got[PREFS_KEY] || {}) };
    } catch (e) { /* keep defaults */ }
  }

  function savePrefs() {
    browser.storage.local.set({ [PREFS_KEY]: prefs }).catch(() => {});
  }

  // ---------- UI ----------

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font: 13px/1.4 system-ui, sans-serif; }
    /* Floating: a compact box at the bottom right, just above Moxfield's purple deck bar
       (--mcz-bottom = the bar's height + a gap, set from JS), at most half the window in each direction. */
    .panel { position: fixed; right: 12px; bottom: var(--mcz-bottom, 12px);
      width: min(560px, 50vw); min-width: min(320px, calc(100vw - 24px));
      max-height: min(50vh, calc(100vh - var(--mcz-bottom, 12px) - 12px));
      z-index: 2147483647; background: #1e1f24; color: #e8e8ea;
      border: 1px solid #3a3b42; border-radius: 8px; overflow: hidden;
      box-shadow: 0 6px 24px rgba(0,0,0,.55);
      display: flex; flex-direction: column; }
    .panel[hidden] { display: none; }
    /* Docked: full height beside the page (the page and the bar are narrowed to make room). */
    .panel.docked { top: 0; bottom: 0; right: 0; max-height: none; border: 0; border-left: 1px solid #3a3b42;
      border-radius: 0; box-shadow: none; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #333; }
    header b { flex: 1; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { background: #333; color: #eee; border: 0; border-radius: 4px; padding: 4px 9px; cursor: pointer; }
    button:hover { background: #444; } button:disabled { opacity: .5; cursor: default; }
    header button { width: 30px; height: 28px; padding: 0; display: inline-flex; align-items: center;
      justify-content: center; flex: 0 0 auto; }
    header button svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2;
      stroke-linecap: round; stroke-linejoin: round; }
    header button[aria-pressed="true"] { background: #4a5bd1; color: #fff; }
    header button.spinning svg.i-refresh { animation: spin 1s linear infinite; }
    /* While a check runs, the refresh button is a Stop button: hovering swaps the spinner for ⊗. */
    header button svg.i-stop { display: none; }
    header button.spinning:hover, header button.spinning:focus-visible { background: #8a2f2f; color: #fff; }
    header button.spinning:hover svg.i-refresh, header button.spinning:focus-visible svg.i-refresh { display: none; }
    header button.spinning:hover svg.i-stop, header button.spinning:focus-visible svg.i-stop { display: block; }
    /* Dot on the gear when a setting differs from the defaults (so hidden filters are never a surprise). */
    header button.changed { position: relative; }
    header button.changed::after { content: ''; position: absolute; top: 4px; right: 4px; width: 7px; height: 7px;
      border-radius: 50%; background: #f0b24a; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .settings[hidden] { display: none; }
    .settings { display: flex; flex-wrap: wrap; gap: 4px 16px; padding: 8px 12px; border-bottom: 1px solid #333;
      background: #232429; color: #ccc; }
    .settings label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
    select { background: #333; color: #eee; border: 1px solid #444; border-radius: 4px; padding: 1px 4px; }
    .body { overflow: auto; flex: 1 1 auto; min-height: 60px; }
    /* Below this width the list scrolls sideways instead of squeezing the price columns. */
    table { width: 100%; min-width: 440px; border-collapse: collapse; }
    th, td { text-align: left; padding: 4px 10px; border-bottom: 1px solid #2c2d33; vertical-align: top; }
    th { position: sticky; top: 0; background: #26272d; font-weight: 600; }
    td.q { width: 2.5em; text-align: right; color: #aaa; }
    /* Price cells stay on one line; only when the table would scroll sideways (narrow panel) do they wrap
       between the price and the stock, never inside either (see fitTable). */
    td.s, td.s .nw { white-space: nowrap; }
    table.wrap td.s { white-space: normal; }
    tr.owned td { opacity: .45; }
    .settings label.off { opacity: .5; cursor: default; }
    a { color: inherit; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .ok { color: #6fcf7f; } .some { color: #f0b24a; } .none { color: #777; } .err { color: #ff7b7b; }
    .exact { color: #8fc7ff; font-weight: 700; cursor: help; }
    .muted { color: #999; }
    footer { padding: 8px 12px; border-top: 1px solid #333; color: #bbb; display: grid; gap: 2px; }
    footer b { color: #eee; font-weight: 600; }
    /* Buy button in the panel footer: green, on the right. */
    .buyrow { display: flex; justify-content: flex-end; margin-top: 2px; }
    button.buyBtn { background: #2e7d4a; color: #fff; font-weight: 600; padding: 5px 22px; }
    button.buyBtn:hover { background: #38985a; }
    /* Buy dialog: a large window over the page. */
    .modal { position: fixed; inset: 0; z-index: 2147483647; background: rgba(0,0,0,.6); display: flex;
      align-items: center; justify-content: center; padding: 3vh 3vw; }
    .dlg { width: min(1200px, 100%); height: min(900px, 100%); display: flex; flex-direction: column;
      background: #1e1f24; color: #e8e8ea; border: 1px solid #3a3b42; border-radius: 10px; overflow: hidden;
      box-shadow: 0 12px 48px rgba(0,0,0,.7); }
    .dlg header b { font-size: 15px; }
    .dlg .main { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }
    .dlg .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; padding: 10px 14px;
      border-bottom: 1px solid #333; background: #232429; color: #ccc; }
    .dlg .seg { display: inline-flex; gap: 1px; }
    .dlg .seg button { border-radius: 0; padding: 5px 12px; } .dlg .seg button:first-child { border-radius: 4px 0 0 4px; }
    .dlg .seg button:last-child { border-radius: 0 4px 4px 0; }
    .dlg button.on { background: #4a5bd1; color: #fff; }
    .dlg button.go { background: #2e7d4a; color: #fff; font-weight: 600; padding: 7px 18px; font-size: 14px; }
    .dlg button.go:hover { background: #38985a; } .dlg button.go:disabled { background: #333; }
    .dlg button.mini { padding: 0 6px; font-size: 12px; }
    .dlg .split { display: flex; flex: 1 1 auto; min-height: 0; }
    .dlg .split .body { flex: 1 1 auto; }
    .dlg table { min-width: 0; }
    .dlg td.r { text-align: right; white-space: nowrap; font-weight: 600; }
    .dlg td.q { width: auto; white-space: nowrap; text-align: left; color: inherit; }
    .dlg tr.miss td { opacity: .6; }
    .dlg .step { display: inline-flex; align-items: center; gap: 2px; }
    .dlg .step button { width: 22px; height: 22px; padding: 0; line-height: 1; }
    .dlg .step output { min-width: 2em; text-align: center; font-weight: 600; }
    .dlg .step.edited output { color: #f0b24a; }
    .dlg .copy { font-size: 12px; color: #bbb; padding: 1px 4px; margin: 1px -4px; border-radius: 3px; cursor: default; }
    .dlg .copy:hover { background: #2f3140; color: #fff; }
    .dlg .note { font-size: 12px; margin-top: 2px; }
    .dlg .over select { outline: 1px solid #f0b24a; }
    .dlg .pv { flex: 0 0 300px; padding: 12px; border-left: 1px solid #333; background: #1a1b20; display: flex;
      flex-direction: column; gap: 8px; align-items: stretch; overflow-y: auto; }
    .dlg .pv img { width: 220px; align-self: center; flex: 0 0 auto; aspect-ratio: 488 / 680; object-fit: cover; border-radius: 4.75% / 3.4%; background: #111;
      box-shadow: 0 4px 16px rgba(0,0,0,.6); }
    .dlg .pv img[hidden] { display: none; }
    .dlg .pv .cap { text-align: center; font-size: 12px; color: #ddd; }
    .dlg .pv h5 { margin: 6px 0 0; font-size: 12px; color: #aaa; font-weight: 600; }
    .opt { display: block; width: 100%; text-align: left; background: none; border-radius: 3px; padding: 3px 6px;
      font-size: 12px; color: #ccc; cursor: default; }
    .opt:hover { background: #2f3140; color: #fff; }
    .opt.cur { color: #fff; font-weight: 600; }
    .dlg .copy { cursor: pointer; }
    .dlg .copy .pen { color: #f0b24a; }
    /* Printing chooser: opens under the copy line that was clicked. */
    .chooser { position: fixed; z-index: 2; width: 380px; max-width: calc(100vw - 16px); overflow-y: auto;
      background: #26272d; border: 1px solid #4a4b54; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,.65);
      padding: 4px; color: #e8e8ea; }
    .chooser .ch { padding: 4px 6px; font-size: 12px; color: #aaa; }
    .chooser .opt { cursor: pointer; font-size: 13px; padding: 5px 8px; }
    .dlg .opt { cursor: default; }
    @media (max-width: 760px) { .dlg .pv { display: none; } }
    .dlg .main > footer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; padding: 10px 14px; }
    .dlg .main > footer .sp { flex: 1 1 auto; }
    .dlg .shop { padding: 10px 14px; border-bottom: 1px solid #2c2d33; }
    .dlg .shop h4 { margin: 0 0 4px; font-size: 14px; }
    .dlg .shop ul { margin: 4px 0; padding-left: 18px; }
    .dlg .acts { display: flex; gap: 8px; align-items: center; margin-top: 6px; flex-wrap: wrap; }
    .dlg a.linkbtn { background: #333; padding: 4px 9px; border-radius: 4px; display: inline-block; }
    .dlg a.linkbtn:hover { background: #444; text-decoration: none; }
    /* Hover preview of a shop's printing: over Moxfield's own card image, or beside the panel. */
    .preview { position: fixed; z-index: 2147483647; pointer-events: none; display: flex; flex-direction: column;
      gap: 4px; }
    .preview[hidden] { display: none; }
    .preview img { display: block; width: 100%; aspect-ratio: 488 / 680; object-fit: cover; border-radius: 4.75% / 3.4%;
      background: #111; box-shadow: 0 4px 16px rgba(0,0,0,.6); }
    .preview .cap { align-self: center; max-width: 100%; padding: 2px 8px; border-radius: 4px; background: rgba(20,21,26,.92);
      color: #eee; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  `;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v != null) e.setAttribute(k, v);
    }
    for (const k of kids) e.append(k);
    return e;
  }

  // Icon shapes (24×24): a string is a <path d>, an object a <circle>.
  const ICONS = {
    refresh: ['M21 12a9 9 0 1 1-2.64-6.36L21 8', 'M21 3v5h-5'],
    pin: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'],
    close: ['M18 6 6 18', 'm6 6 12 12'],
    stop: [{ cx: 12, cy: 12, r: 10 }, 'm15 9-6 6', 'm9 9 6 6'],
    settings: ['M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z', { cx: 12, cy: 12, r: 3 }],
  };

  // icons: one name, or several (each svg gets class i-<name>; CSS decides which one shows).
  function iconButton(icons, label, onclick) {
    const b = el('button', { onclick, title: label, 'aria-label': label });
    const svg = (tag, attrs) => {
      const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      return e;
    };
    for (const i of [].concat(icons)) {
      const s = svg('svg', { class: 'i-' + i, viewBox: '0 0 24 24', 'aria-hidden': 'true' });
      for (const shape of ICONS[i]) s.append(typeof shape === 'string' ? svg('path', { d: shape }) : svg('circle', shape));
      b.append(s);
    }
    return b;
  }

  function setLabel(button, label) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }

  const REFRESH_LABEL = 'Refresh: ask the shops again, ignoring cached results';
  const STOP_LABEL = 'Stop checking (keeps the results found so far)';
  const CONTINUE_LABEL = 'Continue checking the cards not checked yet (?)';

  const czk = (n) => Math.round(n).toLocaleString('cs-CZ') + ' Kč';

  // The button lives inside Moxfield's purple bar at the bottom of the deck page (its own Shadow DOM,
  // so styles don't leak either way); the panel lives in a separate host on <body>.
  const BTN_CSS = `
    :host { all: initial; display: inline-flex; align-items: center; flex: 0 0 auto; }
    :host(.floating) { position: fixed; right: 18px; bottom: 18px; z-index: 2147483646; }
    .btn { padding: 5px 12px; border: 0; border-radius: 16px; background: #c0392b; color: #fff;
      font: 600 13px/1.4 system-ui, sans-serif; cursor: pointer; white-space: nowrap;
      box-shadow: 0 1px 4px rgba(0,0,0,.35); }
    .btn:hover { background: #d84a3b; }
  `;
  let btnHost = null, lastBarSearch = 0;
  let deckSeenAt = 0; // when the current deck page was first seen
  const BAR_WAIT_MS = 10000; // after this long without the bar, fall back to a floating button

  // The bar's class name is generated by Moxfield's build, so find it by its "N main deck" text:
  // the nearest position:fixed ancestor of that text, then its inner flex row.
  function findBar() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (/\bmain deck\b/i.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
    });
    for (let t; (t = walker.nextNode());) {
      for (let x = t.parentElement; x && x !== document.body; x = x.parentElement) {
        if (getComputedStyle(x).position === 'fixed') {
          return x.querySelector(':scope > .container') || x.firstElementChild || x;
        }
      }
    }
    return null;
  }

  function ensureHost() {
    if (!host || !host.isConnected) {
      host = el('div', { id: HOST_ID });
      root = host.attachShadow({ mode: 'open' });
      root.append(el('style', {}, CSS));
      document.body.append(host);
      if (state) { state.cancelled = true; state = null; applyDock(); } // the page removed our panel: undo docking
    }
    if (!btnHost) {
      btnHost = el('span', { id: BTN_ID });
      const r = btnHost.attachShadow({ mode: 'open' });
      r.append(el('style', {}, BTN_CSS), el('button', { class: 'btn', onclick: togglePanel }, 'CZ stock'));
    }
    const inBar = btnHost.isConnected && !btnHost.classList.contains('floating');
    if (inBar) return;
    // Moxfield renders the bar a moment after the page. Show the button only once it can go into the
    // bar (so it never flashes in a temporary spot); float it bottom-right only if the bar never appears.
    if (document.readyState === 'complete' && Date.now() - lastBarSearch > 500) {
      lastBarSearch = Date.now();
      const bar = findBar();
      if (bar) {
        btnHost.classList.remove('floating');
        bar.append(btnHost);
        return;
      }
    }
    if (!btnHost.isConnected && Date.now() - deckSeenAt > BAR_WAIT_MS) {
      btnHost.classList.add('floating');
      document.body.append(btnHost);
    }
  }

  // Drop the open panel (if any) and give the page its full width back.
  function closeState() {
    hidePreview();
    if (state) {
      dropBuy();
      state.cancelled = true; // stops its running check, so it doesn't keep querying the shops
      state.panel.remove();
    }
    state = null;
    applyDock();
  }

  function removeHost() {
    closeState();
    if (host) host.remove();
    if (btnHost) btnHost.remove();
    host = root = btnHost = null;
  }

  // Moxfield is a single-page app that re-renders freely: re-check twice a second that the button is
  // in place, and show it only while a deck is open.
  function sync() {
    if (deckIdFromUrl()) {
      if (!deckSeenAt) deckSeenAt = Date.now();
      ensureHost();
    } else {
      deckSeenAt = 0;
      removeHost();
    }
  }

  // ---------- docking: make the page narrower so the panel sits beside it ----------

  const DOCK_ATTR = 'data-mcz-dock-right'; // original inline `right` of a fixed element we moved
  let docked = 0; // width (px) the page is currently narrowed by, 0 = not docked

  function dockWidth() {
    return Math.max(380, Math.min(560, Math.round(window.innerWidth * 0.42)));
  }

  function shouldDock() {
    return !!(state && !state.panel.hidden && prefs.docked && window.innerWidth >= 900);
  }

  // Page content: a right margin on <html>. Fixed elements (the purple deck bar, "Back to Top", …) are
  // positioned against the window, so each one reaching into the panel's strip is moved left as well.
  function applyDock() {
    const want = shouldDock() ? dockWidth() : 0;
    const html = document.documentElement;
    if (want !== docked) {
      if (want) html.style.setProperty('margin-right', want + 'px', 'important');
      else html.style.removeProperty('margin-right');
      restoreFixed();
      docked = want;
    }
    if (state) {
      const p = state.panel;
      p.classList.toggle('docked', !!docked);
      // Keep the page's scrollbar (if it takes space) visible to the right of the panel.
      const sb = docked ? window.innerWidth - html.clientWidth : 0;
      p.style.width = docked ? docked + 'px' : '';
      p.style.right = sb ? sb + 'px' : '';
      placeAboveBar();
      if (state.dockBtn) {
        const label = prefs.docked
          ? 'Docked to the side: click to float the panel over the page again'
          : 'Dock to the side, so the panel doesn\'t cover Moxfield';
        state.dockBtn.title = label;
        state.dockBtn.setAttribute('aria-label', label);
        state.dockBtn.setAttribute('aria-pressed', String(!!prefs.docked));
      }
    }
    if (docked) shiftFixed(docked);
  }

  // Floating panel: keep it above the purple deck bar (or above our own button when it floats).
  function placeAboveBar() {
    if (!state) return;
    let gap = 12;
    if (btnHost && btnHost.isConnected) {
      if (btnHost.classList.contains('floating')) {
        gap = window.innerHeight - btnHost.getBoundingClientRect().top + 8;
      } else {
        let bar = btnHost.parentElement;
        while (bar && getComputedStyle(bar).position !== 'fixed') bar = bar.parentElement;
        if (bar) gap = window.innerHeight - bar.getBoundingClientRect().top + 8;
      }
    }
    state.panel.style.setProperty('--mcz-bottom', Math.max(12, Math.round(gap)) + 'px');
  }

  // Full-width bars (left 0 … right 0) get narrower via `right`; anything else that reaches into the
  // panel's strip is slid left with the `translate` property, which stacks with the element's own
  // `transform` (centred toasts use translateX(-50%)). Centred elements move by half, staying centred.
  function shiftFixed(w) {
    const vw = window.innerWidth;
    for (const e of document.body.querySelectorAll('*')) {
      if (e === host || e === btnHost) continue;
      if (e.hasAttribute(DOCK_ATTR)) {
        const saved = JSON.parse(e.getAttribute(DOCK_ATTR));
        if (saved.every((x) => e.style.getPropertyPriority(x.prop))) continue; // still moved
        restoreOne(e); // the page reset our inline style: move it again
      }
      const cs = getComputedStyle(e);
      if (cs.position !== 'fixed') continue;
      const r = e.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const fullWidth = r.left <= 1 && r.right >= vw - 1;
      // Positions as they were before docking (already-moved elements were skipped above).
      if (!fullWidth && r.right <= vw - w) continue; // doesn't reach into the panel's strip
      // Remember the element's own inline values so Float/Close can put them back exactly.
      const props = fullWidth ? ['right', 'width'] : ['translate'];
      e.setAttribute(DOCK_ATTR, JSON.stringify(props.map((prop) => ({
        prop, value: e.style.getPropertyValue(prop), prio: e.style.getPropertyPriority(prop),
      }))));
      if (fullWidth) {
        // Moxfield's bar has an explicit width, so `right` alone wouldn't narrow it.
        e.style.setProperty('right', (parseFloat(cs.right) || 0) + w + 'px', 'important');
        e.style.setProperty('width', r.width - w + 'px', 'important');
      } else {
        const centred = Math.abs((r.left + r.right) / 2 - vw / 2) < 4;
        e.style.setProperty('translate', `${-(centred ? w / 2 : w)}px 0`, 'important');
      }
    }
  }

  function restoreOne(e) {
    for (const { prop, value, prio } of JSON.parse(e.getAttribute(DOCK_ATTR))) {
      if (value) e.style.setProperty(prop, value, prio); else e.style.removeProperty(prop);
    }
    e.removeAttribute(DOCK_ATTR);
  }

  function restoreFixed() {
    for (const e of document.querySelectorAll('[' + DOCK_ATTR + ']')) restoreOne(e);
  }

  window.addEventListener('resize', () => { if (state) { docked = -1; applyDock(); } });

  // ---------- matching against the settings (see src/logic.js) ----------

  const evaluate = (offers, card) => evaluateOffers(offers, need(card), card.set, prefs);

  // "2× 30 Kč + 1× 45 Kč"
  const takenLine = (taken) => taken.map(({ o, n }) => `${n}× ${czk(o.priceCzk)}`).join(' + ');

  // ---------- hover preview: a printing in place of Moxfield's card image ----------

  let preview = null; // { box, img, cap } in our shadow root

  // Moxfield's card image on the left of the deck list (text view). Its class names are Moxfield's own,
  // readable ones; we only read its position and draw over it from our own host, never touching its DOM.
  function moxfieldPreviewRect() {
    const w = document.querySelector('.deckview-image-container .deckview-image-wrapper');
    return w ? w.getBoundingClientRect() : null;
  }

  function showPreview(image, caption) {
    if (!root || !state || state.panel.hidden || !image) { hidePreview(); return; }
    if (!preview || !preview.box.isConnected) {
      const img = el('img', { alt: '' });
      const cap = el('div', { class: 'cap' });
      preview = { box: el('div', { class: 'preview', hidden: true }, img, cap), img, cap };
      img.addEventListener('error', hidePreview);
      root.append(preview.box);
    }
    const pos = previewPlacement(moxfieldPreviewRect(), state.panel.getBoundingClientRect(),
      window.innerWidth, window.innerHeight);
    Object.assign(preview.box.style, { left: pos.left + 'px', top: pos.top + 'px', width: pos.width + 'px' });
    if (preview.img.getAttribute('src') !== image) preview.img.src = image;
    preview.cap.textContent = caption;
    preview.box.hidden = false;
  }

  // A shop's copy: "Najáda · 30 Kč · NM EN foil · M10"
  function previewOffer(o, shopLabel) {
    if (!o) { hidePreview(); return; }
    showPreview(o.image, `${shopLabel} · ${czk(o.priceCzk)} · ${o.condition} ${o.language}` +
      `${o.foil ? ' foil' : ''}${o.set ? ' · ' + o.set.toUpperCase() : ''}`);
  }

  // The printing in the deck: "In deck · J25 #86 · foil"
  function previewDeckCard(c) {
    const finish = c.finish && c.finish !== 'nonFoil' ? ' · ' + c.finish.toLowerCase() : '';
    showPreview(c.image, `In deck${c.set ? ' · ' + c.set.toUpperCase() : ''}${c.cn ? ' #' + c.cn : ''}${finish}`);
  }

  function hidePreview() {
    if (preview) preview.box.hidden = true;
  }

  function offerLine(o) {
    return `${czk(o.priceCzk)}  ${o.condition} ${o.language}${o.foil ? ' foil' : ''}  ${(o.set || '').toUpperCase()}  ×${o.available}  ${o.name}`;
  }

  // ---------- panel ----------

  async function search(shop, name, force) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await browser.runtime.sendMessage({ type: 'search', shop, name, force });
      } catch (e) { // e.g. the extension was reloaded or updated
        res = { ok: false, error: String((e && e.message) || e) };
      }
      if (!res) res = { ok: false, error: 'No answer from the extension' };
      if (res.ok || !res.retry || attempt >= 3) return res;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }

  function togglePanel() {
    const deckId = deckIdFromUrl();
    if (state && state.deckId === deckId) {
      state.panel.hidden = !state.panel.hidden; // keep results (and any running check) while hidden
      hidePreview();
      applyDock();
      return;
    }
    closeState();
    openPanel(deckId);
  }

  function checkbox(key, label, title) {
    return el('label', { title }, el('input', {
      type: 'checkbox', checked: !!prefs[key],
      onchange: (e) => {
        prefs[key] = e.target.checked;
        savePrefs();
        if (key === 'freeCopiesOnly' || key === 'skipOwned') applyOwned();
        render();
        markSettings();
      },
    }), label);
  }

  const OWNED_TITLE = 'Subtract the copies in your Moxfield collection; fully owned cards are dimmed and not checked';
  const NO_VIEWER_TITLE = 'Needs your Moxfield collection: log in to Moxfield and reload the deck page';

  // The owned-cards settings work only with viewer data (logged in); the second one only with the first on.
  function updateOwnedSettings() {
    if (!state || !state.ownedLabels) return;
    const has = !!viewerFor(state.deckId);
    const [skip, free] = state.ownedLabels;
    for (const [label, on, title] of [
      [skip, has, has ? OWNED_TITLE : NO_VIEWER_TITLE],
      [free, has && prefs.skipOwned, has ? 'Copies assigned to your other decks are not counted as owned' : NO_VIEWER_TITLE],
    ]) {
      label.querySelector('input').disabled = !on;
      label.classList.toggle('off', !on);
      label.title = title;
    }
  }

  function markSettings() {
    if (!state) return;
    updateOwnedSettings();
    const changed = ['worseConditions', 'otherLanguages', 'foil', 'skipBasics', 'skipOwned', 'freeCopiesOnly']
      .some((k) => prefs[k] !== DEFAULT_PREFS[k]);
    state.settingsBtn.classList.toggle('changed', changed);
    const label = changed ? 'Settings (some differ from the defaults)' : 'Settings';
    state.settingsBtn.title = label;
    state.settingsBtn.setAttribute('aria-label', label);
  }

  async function openPanel(deckId) {
    const title = el('b', {}, 'CZ stock');
    const refresh = iconButton(['refresh', 'stop'], REFRESH_LABEL, () => {
      if (!state) return;
      if (state.running) stopCheck();
      // Continue where the stopped check ended, the same way it ran (a stopped Refresh keeps skipping the cache).
      else if (state.stoppedAt) fetchAll(state.stoppedForce, null, true);
      else fetchAll(true);
    });
    refresh.disabled = true;
    const foil = el('select', { onchange: (e) => { prefs.foil = e.target.value; savePrefs(); render(); markSettings(); } },
      ...[['any', 'Foil + non-foil'], ['nonfoil', 'Non-foil only'], ['foil', 'Foil only']]
        .map(([v, t]) => el('option', { value: v, selected: prefs.foil === v }, t)));
    const body = el('div', { class: 'body' }, el('p', { class: 'muted', style: 'padding:10px' }, 'Loading deck…'));
    new ResizeObserver(fitTable).observe(body); // docking, window size
    const footer = el('footer', {});
    const dockBtn = iconButton('pin', '', () => { prefs.docked = !prefs.docked; savePrefs(); applyDock(); });
    const settings = el('div', { class: 'settings', hidden: true },
      checkbox('worseConditions', 'Include worse than NM'),
      checkbox('otherLanguages', 'Include non-English'),
      foil,
      checkbox('skipBasics', 'Skip basic lands'),
      checkbox('totalPrice', 'Price for all copies',
        'For cards with several copies, show what all the copies you need cost (cheapest first), not one copy'),
      checkbox('skipOwned', 'Skip cards I own', OWNED_TITLE),
      checkbox('freeCopiesOnly', 'Not copies in my other decks'));
    const settingsBtn = iconButton('settings', 'Settings', () => {
      settings.hidden = !settings.hidden;
      settingsBtn.setAttribute('aria-pressed', String(!settings.hidden));
    });
    settingsBtn.setAttribute('aria-pressed', 'false');
    const panel = el('div', { class: 'panel' },
      el('header', {}, title, refresh, settingsBtn, dockBtn,
        iconButton('close', 'Close', () => { panel.hidden = true; hidePreview(); applyDock(); })),
      settings, body, footer);
    root.append(panel);
    state = { deckId, panel, body, footer, title, refresh, dockBtn, settingsBtn,
      ownedLabels: [...settings.querySelectorAll('label')].slice(-2),
      rows: [], running: false, checked: false };
    markSettings();
    applyDock();

    try {
      const deck = await loadDeck(deckId);
      if (!state || state.panel !== panel) return; // panel was replaced meanwhile
      state.deck = deck;
      applyOwned();
      title.textContent = 'CZ stock · ' + deck.name;
      title.title = deck.name;
      const tbody = el('tbody');
      body.replaceChildren(el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, '#'), el('th', {}, 'Card'),
          ...SHOPS.map((s) => el('th', {}, s.label)))),
        tbody));
      state.rows = deck.cards.map((c) => {
        const cells = SHOPS.map(() => el('td', { class: 's muted' }, '…'));
        const qtyCell = el('td', { class: 'q' }, String(c.qty));
        const nameCell = el('td', { onmouseenter: () => previewDeckCard(c), onmouseleave: hidePreview }, c.name);
        const tr = el('tr', {}, qtyCell, nameCell, ...cells);
        tbody.append(tr);
        const row = { c, tr, qtyCell, cells, res: {} };
        // Hovering a shop's cell shows that shop's cheapest matching copy (the card name: the deck's printing).
        cells.forEach((cell, i) => {
          cell.addEventListener('mouseenter', () => {
            const ev = row.ev && row.ev[SHOPS[i].id];
            previewOffer(ev && ev.fit[0], SHOPS[i].label);
          });
          cell.addEventListener('mouseleave', hidePreview);
        });
        return row;
      });
      await fetchAll(false);
    } catch (e) {
      body.replaceChildren(el('p', { class: 'err', style: 'padding:10px' }, String(e.message || e)));
    }
  }

  // Stop the running check after the requests already on their way; keep what was found.
  function stopCheck() {
    if (!state || !state.running) return;
    state.stopped = true;
    renderFooter();
  }

  // force: skip the cache. only: check just these rows (default: every row shown with the current settings).
  // resume: keep the results already there and look up only the missing card × shop pairs (after Stop).
  async function fetchAll(force, only, resume) {
    const s = state;
    if (!s || s.running) return;
    s.running = true;
    s.stopped = false;
    if (!only) s.stoppedAt = null; // a full (or continued) check replaces a stopped one; a few rows don't
    s.refresh.disabled = false; // clickable while running: it stops the check
    s.refresh.classList.add('spinning');
    setLabel(s.refresh, STOP_LABEL);
    const rows = only || s.rows.filter(active);
    // Rows left out now (skipped basics, fully owned cards) get checked later if a setting brings them back.
    if (!only) for (const r of s.rows) r.excluded = !rows.includes(r);
    else for (const r of rows) r.excluded = false;
    if (!resume) for (const r of rows) r.res = {};
    // Per shop, the rows still without a result from that shop.
    const queues = SHOPS.map((shop) => rows.filter((r) => !r.res[shop.id]));
    s.progress = { done: 0, total: queues.reduce((n, q) => n + q.length, 0) };
    render();
    try {
      // One queue per shop, each with shop.parallel workers, so a slow shop doesn't hold up the other.
      // A closed panel (s.cancelled) or Stop (s.stopped) ends its workers after their current request.
      await Promise.all(SHOPS.flatMap((shop, si) => {
        const queue = queues[si];
        return Array.from({ length: shop.parallel }, async () => {
          for (let row; !s.cancelled && !s.stopped && (row = queue.shift());) {
            const res = await search(shop.id, row.c.name, !!force);
            if (s.cancelled) return;
            if (!res.cachedAt) res.cachedAt = Date.now(); // errors: when we asked
            row.res[shop.id] = res;
            s.progress.done++;
            renderRow(row);
            renderFooter();
          }
        });
      }));
      if (s.cancelled) return;
      if (s.stopped) { s.stoppedAt = Date.now(); s.stoppedForce = !!force; }
      s.checked = true;
    } finally {
      s.progress = null;
      s.running = false;
      s.stopped = false;
      s.refresh.disabled = false;
      s.refresh.classList.remove('spinning');
      setLabel(s.refresh, s.stoppedAt ? CONTINUE_LABEL : REFRESH_LABEL);
      if (!s.cancelled) render();
    }
  }

  // Let price cells wrap only if the table doesn't fit the panel with them on one line.
  let fitPending = false;
  function fitTable() {
    if (fitPending) return;
    fitPending = true;
    requestAnimationFrame(() => {
      fitPending = false;
      const table = state && state.body.querySelector('table');
      if (!table) return;
      table.classList.remove('wrap');
      if (state.body.scrollWidth > state.body.clientWidth + 1) table.classList.add('wrap');
    });
  }

  function renderRow(row) {
    const c = row.c;
    row.tr.hidden = prefs.skipBasics && c.basic;
    const want = need(c);
    const fullyOwned = want === 0;
    row.tr.classList.toggle('owned', fullyOwned);
    if (ownedActive() && c.owned > 0) {
      row.qtyCell.textContent = `${want}/${c.qty}`;
      row.qtyCell.title = `Buying ${want} of ${c.qty}: you own ${c.owned}`;
    } else {
      row.qtyCell.textContent = String(c.qty);
      row.qtyCell.removeAttribute('title');
    }
    row.ev = {};
    SHOPS.forEach((shop, i) => {
      const cell = row.cells[i];
      const res = row.res[shop.id];
      if (fullyOwned) {
        cell.className = 's muted';
        cell.textContent = 'owned';
        cell.title = `You own ${c.owned} of ${c.qty}: not checked`;
        return;
      }
      if (!res) {
        cell.className = 's muted';
        if (state.running && !row.excluded) {
          cell.textContent = '…';
          cell.removeAttribute('title');
        } else if (state.stoppedAt && active(row)) {
          cell.textContent = '?';
          cell.title = 'Not checked: the check was stopped. Click ↻ to continue.';
        } else {
          cell.textContent = '';
          cell.removeAttribute('title');
        }
        return;
      }
      if (!res.ok) {
        cell.className = 's err';
        cell.textContent = 'error';
        cell.title = res.error;
        return;
      }
      const ev = evaluate(res.offers, row.c);
      row.ev[shop.id] = ev;
      const link = (...kids) => el('a', { href: res.url, target: '_blank', rel: 'noopener' }, ...kids);
      if (!ev.fit.length) {
        cell.className = 's none';
        cell.replaceChildren(link('—'));
        cell.title = res.offers.length
          ? `${res.offers.length} offer(s), none match the settings`
          : 'Not in stock';
        return;
      }
      const enough = ev.have >= want;
      cell.className = 's ' + (enough ? 'ok' : 'some');
      // One copy: its price. Several: what the copies to buy cost together (cheapest first).
      // One copy's price, or (setting) what the copies to buy cost together, cheapest first.
      const price = prefs.totalPrice && want > 1 ? `${ev.have}× = ${czk(ev.cost)}` : czk(ev.cheapest);
      const nw = (text) => el('span', { class: 'nw' }, text);
      const kids = [link(nw(price), ' ', nw(`· ${ev.available} ks ${enough ? '✔' : '⚠'}`))];
      if (ev.exact) {
        // No-break space: ⌖ never wraps onto a line of its own.
        kids.push('\u00a0', el('span', { class: 'exact', title: `Exact printing from the deck (${row.c.set.toUpperCase()}) is available` }, '⌖'));
      }
      cell.replaceChildren(...kids);
      const buying = want > 1
        ? `Buying ${ev.have}${enough ? '' : ` of ${want}`}: ${takenLine(ev.taken)} = ${czk(ev.cost)}\n\n`
        : '';
      cell.title = buying + ev.fit.slice(0, 8).map(offerLine).join('\n') +
        (ev.fit.length > 8 ? `\n… ${ev.fit.length - 8} more` : '');
    });
    fitTable();
  }

  function renderFooter() {
    const s = state;
    if (!s) return;
    if (s.progress) {
      s.footer.replaceChildren(el('div', {}, s.stopped
        ? `Stopping… ${s.progress.done} / ${s.progress.total} (waiting for requests already sent)`
        : `Checking… ${s.progress.done} / ${s.progress.total}`));
      return;
    }
    const rows = s.rows.filter((r) => !(prefs.skipBasics && r.c.basic));
    const wanted = rows.reduce((n, r) => n + need(r.c), 0);
    const lines = SHOPS.map((shop) => {
      let have = 0, cost = 0, missing = 0, errors = 0;
      for (const r of rows) {
        const ev = r.ev && r.ev[shop.id];
        const res = r.res[shop.id];
        if (res && !res.ok) errors++;
        if (!ev) { missing += need(r.c); continue; }
        have += ev.have; cost += ev.cost; missing += ev.want - ev.have;
      }
      return el('div', {}, el('b', {}, shop.label + ': '),
        `${have} / ${wanted} cards · ${czk(cost)}` + (errors ? ` · ${errors} errors` : ''));
    });
    // Cheapest mix: per card, the cheapest copies from whichever shop has them (shipping not counted).
    let mixHave = 0, mixCost = 0;
    const mixByShop = Object.fromEntries(SHOPS.map((sh) => [sh.id, 0]));
    for (const r of rows) {
      const want = need(r.c);
      if (!want || !r.ev) continue;
      const f = cheapestMix(SHOPS.map((sh) => r.ev[sh.id]), want);
      mixHave += f.have;
      mixCost += f.cost;
      for (const { o, n } of f.taken) mixByShop[o.shop] += n * o.priceCzk;
    }
    const split = SHOPS.filter((sh) => mixByShop[sh.id] > 0).map((sh) => `${sh.label} ${czk(mixByShop[sh.id])}`);
    lines.push(el('div', { title: 'For every card, the cheapest copies at either shop. Shipping is not included.' },
      el('b', {}, 'Cheapest mix: '),
      `${mixHave} / ${wanted} cards · ${czk(mixCost)}` + (split.length > 1 ? ` (${split.join(' + ')})` : '')));
    // Copies that neither shop can cover, even both together.
    const neither = wanted - mixHave;
    const checkedAt = oldestResult(rows.filter(active));
    let ownedNote = '';
    if (ownedActive()) {
      const owned = rows.reduce((n, r) => n + Math.min(r.c.owned, r.c.qty), 0);
      ownedNote = ` · you own ${owned} card${owned === 1 ? '' : 's'} (not counted)`;
    }
    lines.push(el('div', { class: 'muted' },
      `Not available at either shop: ${neither} card${neither === 1 ? '' : 's'}` + ownedNote +
      (checkedAt ? ` · checked ${ago(checkedAt)}` : '')));
    if (s.stoppedAt) {
      const pairs = rows.filter(active).length * SHOPS.length;
      const checked = rows.filter(active).reduce((n, r) => n + SHOPS.filter((sh) => r.res[sh.id]).length, 0);
      lines.unshift(el('div', { class: 'some' },
        `Stopped: ${checked} of ${pairs} lookups done — totals cover only what was checked (? = not checked). Click ↻ to continue.`));
    }
    if (s.checked && !s.stoppedAt && mixHave > 0) {
      lines.push(el('div', { class: 'buyrow' }, el('button', {
        class: 'buyBtn', title: 'Review what to buy where, then put it into the shops\' carts',
        onclick: openBuy,
      }, 'Buy')));
    }
    s.footer.replaceChildren(...lines);
  }

  function ago(t) {
    const min = Math.floor((Date.now() - t) / 60000);
    return min < 1 ? 'just now' : `${min} min ago`;
  }

  // When the oldest result on screen was fetched from the shop (cached results keep their cache time).
  function oldestResult(rows) {
    let t = Infinity;
    for (const r of rows) for (const sh of SHOPS) if (r.res[sh.id]) t = Math.min(t, r.res[sh.id].cachedAt);
    return Number.isFinite(t) ? t : null;
  }

  function render() {
    if (!state) return;
    // Rows left out of the last check (skipped basics, fully owned cards) have no results yet:
    // fetch them once a setting brings them back.
    const unchecked = state.rows.filter((r) => r.excluded && active(r) && !Object.keys(r.res).length);
    for (const r of state.rows) renderRow(r);
    renderFooter();
    if (unchecked.length && !state.running && state.checked) fetchAll(false, unchecked);
  }

  // ---------- buying: review the plan in a large dialog, then fill the shops' carts ----------

  const SHOP_LABEL = Object.fromEntries(SHOPS.map((sh) => [sh.id, sh.label]));
  const MODES = [['mix', 'Cheapest mix'], ...SHOPS.map((sh) => [sh.id, 'All ' + sh.label])];

  function openBuy() {
    const s = state;
    if (!s || s.buy || !s.checked || s.running || !root) return;
    hidePreview();
    const pv = { img: el('img', { alt: '', hidden: true }), cap: el('div', { class: 'cap muted' }, 'Hover a card or a copy to see it') };
    pv.img.addEventListener('error', () => { pv.img.hidden = true; });
    pv.opts = el('div', {});
    pv.box = el('aside', { class: 'pv' }, pv.img, pv.cap, pv.opts);
    const title = el('b', {}, 'Buy · ' + (s.deck ? s.deck.name : ''));
    const main = el('div', { class: 'main' });
    const dlg = el('div', { class: 'dlg buy', role: 'dialog', 'aria-modal': 'true' },
      el('header', {}, title, iconButton('close', 'Close (Esc)', closeBuy)), main);
    const modal = el('div', { class: 'modal' }, dlg);
    modal.addEventListener('mousedown', (e) => { if (s.buy && s.buy.chooser && !s.buy.chooser.contains(e.target)) closeChooser(); });
    const onKey = (e) => {
      if (e.key !== 'Escape' || !s.buy) return;
      e.stopPropagation();
      if (s.buy.chooser) closeChooser(); else closeBuy();
    };
    document.addEventListener('keydown', onKey, true);
    s.buy = { mode: 'mix', copyMode: 'exact', choice: new Map(), copy: new Map(), qty: new Map(), pins: new Map(),
      phase: 'review', results: null, main, modal, pv, onKey };
    root.append(modal);
    renderBuy();
  }

  // Remove the dialog (also when the panel itself goes away).
  function dropBuy() {
    const s = state;
    if (!s || !s.buy) return;
    document.removeEventListener('keydown', s.buy.onKey, true);
    s.buy.modal.remove();
    s.buy = null;
  }

  function closeBuy() {
    if (!state || !state.buy) return;
    dropBuy();
    render();
  }

  // The card or copy under the mouse, large, in the dialog's side pane.
  function pvShow(image, caption) {
    const pv = state && state.buy && state.buy.pv;
    if (!pv) return;
    pv.cap.textContent = caption;
    pv.cap.classList.remove('muted');
    if (!image) { pv.img.hidden = true; return; }
    if (pv.img.getAttribute('src') !== image) pv.img.src = image;
    pv.img.hidden = false;
  }

  function pvOffer(o) {
    pvShow(o.image, `${SHOP_LABEL[o.shop]} · ${czk(o.priceCzk)} · ${o.condition} ${o.language}` +
      `${o.foil ? ' foil' : ''}${o.set ? ' · ' + o.set.toUpperCase() : ''}`);
  }

  function pvDeck(c) {
    const finish = c.finish && c.finish !== 'nonFoil' ? ' · ' + c.finish.toLowerCase() : '';
    pvShow(c.image, `In your deck${c.set ? ' · ' + c.set.toUpperCase() : ''}${c.cn ? ' #' + c.cn : ''}${finish}`);
  }

  const optionText = (o) => `${(o.set || '?').toUpperCase()} · ${o.condition} ${o.language}${o.foil ? ' foil' : ''} · ` +
    `${SHOP_LABEL[o.shop]} · ${czk(o.priceCzk)} · ×${o.available}`;

  // Every printing in stock for the card (the pane below the image): hover one to see it. Marks the ones in the plan.
  function pvList(plan, set) {
    const pv = state && state.buy && state.buy.pv;
    if (!pv) return;
    const inPlan = new Map(plan.taken.map(({ o, n }) => [offerKey(o), n]));
    pv.opts.replaceChildren(el('h5', {}, `All printings in stock (${plan.pool.length})`),
      ...plan.pool.map((o) => el('div', { class: 'opt' + (inPlan.has(offerKey(o)) ? ' cur' : ''), onmouseenter: () => pvOffer(o) },
        (inPlan.has(offerKey(o)) ? `✔ ${inPlan.get(offerKey(o))}× ` : '') + optionText(o) + (set && o.set === set ? ' ⌖' : ''))));
  }

  function closeChooser() {
    const b = state && state.buy;
    if (b && b.chooser) { b.chooser.remove(); b.chooser = null; }
  }

  // Click on a copy line: choose which printing to buy instead of it.
  function openChooser(name, plan, idx, anchor, set) {
    const b = state.buy;
    closeChooser();
    const line = plan.taken[idx];
    const pick = (o) => {
      const pins = (b.pins.get(name) || []).slice();
      const entry = { key: offerKey(o), n: line.n };
      if (line.pin != null) pins[line.pin] = entry; else pins.push(entry);
      b.pins.set(name, pins);
      renderBuy();
    };
    const box = el('div', { class: 'chooser', role: 'listbox' },
      el('div', { class: 'ch' }, `${line.n}× ${name}: choose the printing`));
    if (line.pin != null) {
      box.append(el('button', { class: 'opt', onclick: () => {
        b.pins.set(name, (b.pins.get(name) || []).filter((_, i) => i !== line.pin));
        renderBuy();
      } }, 'Automatic (as the copy rule says)'));
    }
    for (const o of plan.pool) {
      box.append(el('button', { class: 'opt' + (offerKey(o) === offerKey(line.o) ? ' cur' : ''), onclick: () => pick(o),
        onmouseenter: () => pvOffer(o) }, (offerKey(o) === offerKey(line.o) ? '✔ ' : '') + optionText(o) + (set && o.set === set ? ' ⌖' : '')));
    }
    b.modal.append(box);
    b.chooser = box;
    const r = anchor.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    box.style.maxHeight = Math.round(vh * 0.5) + 'px';
    box.style.left = Math.max(8, Math.min(r.left, vw - box.offsetWidth - 8)) + 'px';
    const h = box.offsetHeight;
    box.style.top = (r.bottom + 4 + h > vh - 8 ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px';
  }

  // One plan per card still to buy, with the current shortcuts and per-card overrides (shop, copy rule, amount).
  function buyPlans() {
    const b = state.buy;
    return state.rows.filter(active).map((row) => {
      const name = row.c.name;
      const want = b.qty.has(name) ? b.qty.get(name) : need(row.c);
      const choice = b.choice.get(name) || b.mode, copy = b.copy.get(name) || b.copyMode;
      return { row, name, want, plan: planCard(row.ev || {}, want, row.c.set, choice, copy, b.pins.get(name)) };
    });
  }

  function renderBuy() {
    const b = state && state.buy;
    if (!b) return;
    closeChooser();
    if (b.phase === 'review') renderBuyReview();
    else renderBuyResult();
  }

  function renderBuyReview() {
    const s = state, b = s.buy;
    const keep = b.main.querySelector('.body') ? b.main.querySelector('.body').scrollTop : 0;
    b.pv.opts.replaceChildren(); // the list shown belonged to the plan before this change
    const plans = buyPlans();
    const totals = buyTotals(plans.map((p) => p.plan), SHOPS.map((sh) => sh.id));
    const setMode = (m) => { b.mode = m; b.choice.clear(); b.pins.clear(); renderBuy(); };

    const bar = el('div', { class: 'bar' },
      el('b', {}, 'Buy where?'),
      el('span', { class: 'seg' }, ...MODES.map(([m, t]) => el('button', {
        class: b.mode === m ? 'on' : '', onclick: () => setMode(m),
        title: m === 'mix' ? 'Each card from whichever shop is cheaper' : 'Every card from this shop; cards it lacks stay missing',
      }, t))),
      el('label', { title: 'Which copy to take when a card is available in several printings' }, 'Copy: ',
        el('select', { onchange: (e) => { b.copyMode = e.target.value; b.copy.clear(); renderBuy(); } },
          el('option', { value: 'exact', selected: b.copyMode === 'exact' }, 'Deck\'s printing first'),
          el('option', { value: 'cheapest', selected: b.copyMode === 'cheapest' }, 'Always the cheapest'))),
      b.qty.size || b.pins.size ? el('button', { onclick: () => { b.qty.clear(); b.pins.clear(); renderBuy(); },
        title: 'Back to the deck\'s amounts and automatic printings' }, 'Reset amounts & printings') : '');

    const setQty = (row, n) => {
      if (n === need(row.c)) b.qty.delete(row.c.name); else b.qty.set(row.c.name, n);
      renderBuy();
    };
    const tbody = el('tbody');
    for (const { row, name, want, plan } of plans) {
      const over = (b.choice.get(name) || b.mode) !== b.mode;
      const select = el('select', { onchange: (e) => {
        if (e.target.value === b.mode) b.choice.delete(name); else b.choice.set(name, e.target.value);
        b.pins.delete(name);
        renderBuy();
      } }, ...MODES.map(([m, t]) => el('option', { value: m, selected: plan.choice === m }, m === 'mix' ? 'Cheapest' : t.replace('All ', ''))));
      const stepper = el('span', { class: 'step' + (want !== need(row.c) ? ' edited' : ''),
        title: want !== need(row.c) ? `Deck needs ${need(row.c)}` : 'Copies to buy' },
      el('button', { disabled: want <= 0, 'aria-label': 'One copy less', onclick: () => setQty(row, want - 1) }, '−'),
      el('output', {}, String(want)),
      el('button', { disabled: want >= plan.available, 'aria-label': 'One copy more', onclick: () => setQty(row, want + 1) }, '+'));
      const notes = [];
      if (plan.missing > 0) {
        const where = SHOPS.filter((sh) => plan.choice !== sh.id && row.ev && row.ev[sh.id] && row.ev[sh.id].have > plan.have)
          .map((sh) => sh.label);
        notes.push(el('div', { class: 'note some' }, `⚠ ${plan.have ? `only ${plan.have} of ${want}` : 'not available'} here` +
          (where.length ? ` — more at ${where.join(', ')}` : '')));
      }
      if (plan.hasExact && plan.copy === 'exact' && plan.exactCost > plan.cheapestCost) {
        notes.push(el('div', { class: 'note' }, `Cheaper copy exists (−${czk(plan.exactCost - plan.cheapestCost)}) `,
          el('button', { class: 'mini', onclick: () => { b.copy.set(name, 'cheapest'); renderBuy(); } }, 'Use it')));
      } else if (plan.hasExact && plan.copy === 'cheapest' && plan.exactCost > plan.cheapestCost) {
        notes.push(el('div', { class: 'note muted' }, `Cheapest copy (deck's printing: +${czk(plan.exactCost - plan.cheapestCost)}) `,
          el('button', { class: 'mini', onclick: () => { b.copy.set(name, 'exact'); renderBuy(); } }, 'Use deck\'s')));
      }
      // One line per copy taken; hovering it shows that very printing.
      const copies = plan.taken.map(({ o, n, pin }, idx) => el('div', {
        class: 'copy', onmouseenter: () => { pvList(plan, row.c.set); pvOffer(o); },
        onclick: (e) => openChooser(name, plan, idx, e.currentTarget, row.c.set),
        title: 'Hover to see this copy and all printings in stock; click to choose another printing',
      }, `${n}× ${czk(o.priceCzk)} · ${o.condition}${o.foil ? ' foil' : ''} · ${(o.set || '?').toUpperCase()} · ${SHOP_LABEL[o.shop]} `,
      pin != null ? el('span', { class: 'pen', title: 'Chosen by you' }, '✎ ') : '', '▾'));
      tbody.append(el('tr', { class: plan.have ? '' : 'miss' },
        el('td', { class: 'q' }, stepper),
        el('td', { onmouseenter: () => { pvDeck(row.c); pvList(plan, row.c.set); } }, name, ...copies, ...notes),
        el('td', { class: over ? 'over' : '' }, select),
        el('td', { class: 'r' }, plan.have ? czk(plan.cost) : '—')));
    }
    const body = el('div', { class: 'body' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Copies'), el('th', {}, 'Card'), el('th', {}, 'Shop'), el('th', {}, 'Price'))), tbody));

    const perShop = SHOPS.map((sh) => `${sh.label}: ${totals.byShop[sh.id].copies} copies · ${czk(totals.byShop[sh.id].cost)}`);
    // Main button: fill the carts in new shop tabs; "Copy cart" copies the plan as text, grouped by shop.
    const named = plans.map((p) => ({ name: p.name, plan: p.plan }));
    const cartText = () => SHOPS.map((sh) => {
      const items = shopItems(named, sh.id);
      return items.length ? `${sh.label}\n${shopList(items, sh.id)}` : '';
    }).filter(Boolean).join('\n\n');
    const go = el('button', { class: 'go', disabled: totals.copies === 0, onclick: () => fillCarts(plans),
      title: 'Opens each shop in a new tab and adds these copies to its cart there. You check out in the shops.' }, 'Add to shop carts');
    const copyAll = el('button', { disabled: totals.copies === 0, onclick: (e) => {
      const btn = e.currentTarget;
      navigator.clipboard.writeText(cartText()).then(
        () => { btn.textContent = 'Copied'; }, () => { btn.textContent = 'Copy failed'; });
      setTimeout(() => { btn.textContent = 'Copy cart'; }, 2000);
    }, title: 'Copies the plan as text, grouped by shop' }, 'Copy cart');
    const footer = el('footer', {},
      ...perShop.map((t) => el('span', {}, t)),
      el('span', {}, el('b', {}, 'Total: '), `${totals.copies} copies · ${czk(totals.cost)}`,
        el('span', { class: 'muted' }, ' + shipping'),
        totals.missing > 0 ? el('span', { class: 'some' }, ` · ⚠ ${totals.missing} not covered`) : ''),
      el('span', { class: 'sp' }), el('button', { onclick: closeBuy }, 'Close'), copyAll, go);
    b.main.replaceChildren(bar, el('div', { class: 'split' }, body, b.pv.box), footer);
    body.scrollTop = keep;
  }

  // Put the plan into the shops' carts (one shop failing doesn't stop the other), then show what happened.
  async function fillCarts(plans) {
    const s = state, b = s.buy;
    b.phase = 'filling';
    b.main.replaceChildren(el('p', { class: 'muted', style: 'padding:14px' },
      'Opening the shops in new tabs and adding the copies to their carts there…'));
    const named = plans.map((p) => ({ name: p.name, plan: p.plan }));
    // Both shops at once, each in its own tab; results keep the shops' order.
    b.results = (await Promise.all(SHOPS.map(async (shop) => {
      const items = shopItems(named, shop.id);
      if (!items.length) return null;
      const sendable = items.filter((i) => i.id);
      // Several lines can name one shop item (the same card taken twice): one request line each.
      const merged = [...sendable.reduce((m, i) => m.set(i.id, m.has(i.id) ? { ...m.get(i.id), qty: m.get(i.id).qty + i.qty } : { ...i }), new Map()).values()];
      let res = { ok: true, results: [], cartUrl: '' };
      if (merged.length) {
        try {
          res = await browser.runtime.sendMessage({ type: 'fillCart', shop: shop.id,
            items: merged.map((i) => ({ id: i.id, qty: i.qty, priceCzk: i.priceCzk })) });
        } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
        if (!res) res = { ok: false, error: 'No answer from the extension' };
      }
      return { shop, items, merged, res };
    }))).filter(Boolean);
    if (state !== s || s.buy !== b) return;
    b.phase = 'done';
    renderBuy();
  }

  // One shop's outcome -> { added, problems: [text] } using what the shop answered per item.
  function judge(r) {
    const byId = new Map((r.res.results || []).map((x) => [x.id, x]));
    let added = 0;
    const problems = [];
    for (const i of r.items) {
      if (!i.id) { problems.push(`${i.qty}× ${i.name}: no shop id for this copy (use Refresh in the panel, then try again)`); continue; }
      if (!r.res.ok) continue;
      const x = byId.get(i.id);
      if (!x || x.error) { problems.push(`${i.qty}× ${i.name}: not added${x && x.error ? ' (' + x.error + ')' : ''}`); continue; }
      added += Math.min(x.added, i.qty);
      if (x.added < i.qty) problems.push(`${i.name}: ${x.added} of ${i.qty} added (the shop has fewer now)`);
      if (x.priceCzk > i.priceCzk + 0.5) problems.push(`${i.name}: price rose from ${czk(i.priceCzk)} to ${czk(x.priceCzk)}`);
    }
    return { added, problems };
  }

  function renderBuyResult() {
    const b = state.buy;
    const blocks = b.results.map((r) => {
      const { added, problems } = judge(r);
      const total = r.items.reduce((n, i) => n + i.qty, 0);
      const failed = !r.res.ok;
      const copy = el('button', { onclick: (e) => {
        navigator.clipboard.writeText(shopList(r.items, r.shop.id)).then(
          () => { e.target.textContent = 'Copied'; }, () => { e.target.textContent = 'Copy failed'; });
      }, title: 'Copy this shop\'s part of the plan as text' }, 'Copy list');
      // The shop's tab stays open (also after a failure, to see what happened there): bring it forward.
      const open = Number.isInteger(r.res.tabId)
        ? el('button', { onclick: () => { browser.runtime.sendMessage({ type: 'showTab', tabId: r.res.tabId }).catch(() => {}); } }, 'Show cart')
        : '';
      const allow = r.res.needsAccess
        ? el('button', { class: 'go', onclick: () => { browser.runtime.sendMessage({ type: 'grantAccess' }).catch(() => {}); } }, 'Allow access')
        : '';
      return el('div', { class: 'shop' },
        el('h4', {}, r.shop.label + ' — ',
          failed ? el('span', { class: 'err' }, 'could not fill the cart')
            : el('span', { class: problems.length ? 'some' : 'ok' }, `${added} of ${total} copies in the cart`)),
        failed ? el('div', { class: 'err' }, r.res.needsAccess
          ? r.res.error + '. Click Allow access, allow it in Firefox, then add to the carts again (or use the list).'
          : r.res.error + '. Use the list to add them yourself.') : '',
        problems.length ? el('ul', {}, ...problems.map((t) => el('li', { class: 'some' }, t))) : '',
        el('div', { class: 'acts' }, allow, open, copy));
    });
    if (!blocks.length) blocks.push(el('p', { class: 'muted', style: 'padding:14px' }, 'Nothing to add.'));
    b.main.replaceChildren(
      el('div', { class: 'body' }, ...blocks,
        el('p', { class: 'muted', style: 'padding:10px 14px' },
          'Nothing is bought yet: the shops are open in new tabs, check the carts and pay there.')),
      el('footer', {}, el('span', { class: 'sp' }), el('button', { onclick: closeBuy }, 'Close')));
  }

  loadPrefs().then(sync);
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[PREFS_KEY]) prefs = { ...DEFAULT_PREFS, ...(changes[PREFS_KEY].newValue || {}) };
  });
  let lastDeck = deckIdFromUrl(), tick = 0;
  setInterval(() => {
    const deck = deckIdFromUrl();
    if (deck !== lastDeck) { // switched to another deck (or left): the open panel is stale
      lastDeck = deck;
      deckSeenAt = 0;
      closeState();
    }
    sync();
    // Moxfield re-renders freely; every 2 s make sure its fixed elements still make room for the panel,
    // and that the floating panel still sits above the deck bar.
    if (++tick % 4 === 0) {
      if (docked) shiftFixed(docked);
      if (state && !state.panel.hidden) placeAboveBar();
    }
    // Keep "checked N min ago" current.
    if (tick % 60 === 0 && state && !state.panel.hidden && !state.running) renderFooter();
  }, 500);
})();
