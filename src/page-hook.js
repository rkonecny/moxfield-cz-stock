/* Runs inside the Moxfield page (MAIN world) before Moxfield's own code.
 *
 * Moxfield's frontend loads the deck and the viewer data (your collection counts for that deck's cards)
 * with XHR, sending your login token. We don't call those endpoints ourselves: we read the responses the
 * page already receives and pass a trimmed copy (names and numbers only, never headers) to the extension's
 * content script with window.postMessage. Everything is wrapped in try/catch, so a problem here can never
 * break Moxfield's own loading.
 */
(function () {
  'use strict';
  const DECK_RE = /^https:\/\/api2\.moxfield\.com\/v3\/decks\/all\/([A-Za-z0-9_-]+)(?:[?#]|$)/;
  const VIEWER_RE = /^https:\/\/api2\.moxfield\.com\/v2\/decks\/all\/([A-Za-z0-9_-]+)\/viewer(?:[?#]|$)/;
  const store = new Map(); // deck id -> { deck, viewer }

  function trimDeck(d) {
    const boards = {};
    for (const [b, board] of Object.entries((d && d.boards) || {})) {
      const cards = {};
      for (const [k, e] of Object.entries((board && board.cards) || {})) {
        const c = (e && e.card) || {};
        cards[k] = {
          quantity: e.quantity, finish: e.finish,
          card: { name: c.name, set: c.set, cn: c.cn, type_line: c.type_line, id: c.id, image_seq: c.image_seq },
        };
      }
      boards[b] = { cards };
    }
    return { name: d && d.name, boards };
  }

  function trimViewer(v) {
    const collection = [];
    for (const list of Object.values((v && v.collection) || {})) {
      for (const e of [].concat(list || [])) {
        collection.push({
          name: e.name, quantity: e.quantity, availableQuantity: e.availableQuantity,
          assignedHereQuantity: e.assignedHereQuantity, isProxy: !!e.isProxy, game: e.game,
        });
      }
    }
    return { collection };
  }

  function send(id, kind, data) {
    window.postMessage({ source: 'mcz-hook', kind, id, data }, location.origin);
  }

  function capture(url, body) {
    let m, kind;
    if ((m = DECK_RE.exec(url))) kind = 'deck';
    else if ((m = VIEWER_RE.exec(url))) kind = 'viewer';
    else return;
    const json = typeof body === 'string' ? JSON.parse(body) : body;
    if (!json || typeof json !== 'object') return;
    const data = kind === 'deck' ? trimDeck(json) : trimViewer(json);
    const id = m[1];
    const entry = store.get(id) || {};
    entry[kind] = data;
    store.set(id, entry);
    send(id, kind, data);
  }

  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;
  XHR.open = function (method, url) {
    try { this.__mczUrl = String(url); } catch (e) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };
  XHR.send = function () {
    try {
      const url = this.__mczUrl;
      if (url && (DECK_RE.test(url) || VIEWER_RE.test(url))) {
        this.addEventListener('load', () => {
          try {
            if (this.status !== 200) return;
            const t = this.responseType;
            capture(url, t === '' || t === 'text' ? this.responseText : t === 'json' ? this.response : null);
          } catch (e) { /* not our business to break the page */ }
        });
      }
    } catch (e) { /* ignore */ }
    return origSend.apply(this, arguments);
  };

  // The content script starts later and asks for what it missed.
  window.addEventListener('message', (ev) => {
    try {
      const d = ev.data;
      if (ev.source !== window || !d || d.source !== 'mcz-content' || d.kind !== 'ask') return;
      const entry = store.get(d.id);
      if (!entry) return;
      if (entry.deck) send(d.id, 'deck', entry.deck);
      if (entry.viewer) send(d.id, 'viewer', entry.viewer);
    } catch (e) { /* ignore */ }
  });
})();
