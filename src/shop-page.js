/* Runs in the shop page's own world (cernyrytir.cz, www.najada.games): adds copies to the cart through the
 * shop's own front-end store, the way its "add to cart" button does. That way the page's own login token
 * (a logged-in customer's cart follows it, and only the page has it) and basket id are used, and the
 * page shows the new cart at once. src/shop-tab.js (the extension's side) sends the job by postMessage.
 *
 * items: [{ id, qty }] -> [{ id, qty, added, priceCzk, error? }]: `added` = copies of that item now in the
 * cart (the shops clamp to their stock), `priceCzk` = the price the shop charges now. */
'use strict';

var mczShopFill = (() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const why = (e) => String((e && e.message) || e || 'failed');

  // The shop's store once its app is running (null after ~20 s).
  async function waitFor(get, tries = 100, ms = 200) {
    for (let i = 0; i < tries; i++) {
      let got = null;
      try { got = get(); } catch (e) { /* app not mounted yet */ }
      if (got) return got;
      await sleep(ms);
    }
    return null;
  }

  // Černý rytíř: a Vue 3 app with a Pinia store "useBasketStore".
  const crStore = () => {
    const app = document.querySelector('#app').__vue_app__;
    const s = app.config.globalProperties.$pinia._s.get('useBasketStore');
    return s && typeof s.insertBasketItem === 'function' ? s : null;
  };

  async function crAdd(store, items) {
    const out = [];
    for (const it of items) {
      try {
        // (eshop language, eshop mode, product, quantity, sort): the store reads and keeps the basket id itself.
        const r = await store.insertBasketItem('CZ', 'STANDARD', it.id, it.qty, 'INSERTED_AT');
        const line = r && r.status === 'OK' && ((r.basketRecord || {}).itemList || []).find((l) => l.productUid === it.id);
        if (!line) throw new Error((r && ((r.basketItemOperationResult || {}).operationType || r.status)) || 'refused by the shop');
        out.push({ id: it.id, qty: it.qty, added: line.quantity, priceCzk: line.unitPrice });
      } catch (e) {
        out.push({ id: it.id, qty: it.qty, added: 0, error: why(e) });
      }
    }
    return out;
  }

  // Najáda: a Nuxt 2 app with a Vuex store, cart module "cart".
  const najadaStore = () => {
    const s = document.querySelector('#__nuxt').__vue__.$store;
    return s && s._actions['cart/insertItemToCartBulk'] ? s : null;
  };

  const najadaLines = (data) => (Array.isArray(data) ? data : (data && (data.items || data.cart_items)) || []);

  async function najadaAdd(store, items) {
    const result = (it, lines) => {
      const line = lines.find((l) => l && l.article && l.article.id === it.id);
      return line
        ? { id: it.id, qty: it.qty, added: line.count, priceCzk: Number(line.effective_unit_price_czk) }
        : { id: it.id, qty: it.qty, added: 0, error: 'not in the cart' };
    };
    const bulk = (list) => store.dispatch('cart/insertItemToCartBulk', { articles: list.map((it) => ({ id: it.id, count: it.qty })) });
    let out;
    try {
      const lines = najadaLines(await bulk(items));
      out = items.map((it) => result(it, lines));
    } catch (e) {
      // The shop refused the whole list (e.g. one copy is gone): one by one, to tell which.
      out = [];
      for (const it of items) {
        try { out.push(result(it, najadaLines(await bulk([it])))); } catch (e2) { out.push({ id: it.id, qty: it.qty, added: 0, error: why(e2) }); }
      }
    }
    try { await store.dispatch('cart/refreshCart'); } catch (e) { /* the cart shows up on the next load */ }
    // An answer without cart lines: read the copies from the page's refreshed cart instead.
    const cart = najadaLines(store.state && store.state.cart && store.state.cart.cart);
    return out.map((r, i) => (r.error === 'not in the cart' && cart.length ? result(items[i], cart) : r));
  }

  const SHOPS = { cernyrytir: [crStore, crAdd], najada: [najadaStore, najadaAdd] };

  // Waits for the shop's app, then asks `go()` (the extension) whether to add: the page can still reload
  // itself while starting, and the job must run only once, so it is claimed only when the copies go in.
  async function run(shop, items, go) {
    const [find, add] = SHOPS[shop];
    const store = await waitFor(find);
    if (!store) throw new Error('the shop page did not start');
    await sleep(1000); // let the page finish loading its own cart first
    if (!(await go())) return null;
    return add(store, items);
  }

  const post = (msg) => window.postMessage({ source: 'mcz-shop-page', ...msg }, location.origin);

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (ev.source !== window || !d || d.source !== 'mcz-shop-tab' || d.kind !== 'fill') return;
      if (!Object.hasOwn(SHOPS, d.shop) || !Array.isArray(d.items)) return;
      const go = () => new Promise((resolve) => {
        const on = (e) => {
          const g = e.data;
          if (e.source !== window || !g || g.source !== 'mcz-shop-tab' || g.kind !== 'go' || g.id !== d.id) return;
          window.removeEventListener('message', on);
          resolve(g.ok === true);
        };
        window.addEventListener('message', on);
        post({ kind: 'ready', id: d.id });
      });
      run(d.shop, d.items, go).then(
        (results) => { if (results) post({ kind: 'done', id: d.id, results }); },
        (e) => post({ kind: 'done', id: d.id, error: why(e) }));
    });
  }

  return { crAdd, najadaAdd };
})();
