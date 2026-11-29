/* Najáda adapter: search the catalog API and return in-stock copies in the common shape. */
'use strict';

const NAJADA_API = 'https://najada.games/api/v1/najada2/catalog/mtg-singles/';
const NAJADA_MTG_GAME = '40e972fe-c136-4d66-b61a-89f6be0f93d5';
const NAJADA_MAX_PAGES = 5;
const NAJADA_CART_API = 'https://najada.games/api/v1/najada2/own-cart-items/';

// "Sol Ring (V.2 - Fantastic Four)" -> "Sol Ring"; "Delver of Secrets / Insectile Aberration" -> "... // ..."
function najadaBaseName(name) {
  let n = (name || '').replace(/\s+\/\s+/g, ' // ');
  while (/\s*\([^()]*\)\s*$/.test(n)) n = n.replace(/\s*\([^()]*\)\s*$/, '');
  return n.trim();
}

const najada = {
  id: 'najada',
  label: 'Najáda',

  searchUrl(name) {
    return 'https://www.najada.games/en/single-cards/magic-the-gathering/sell/search?q=' + encodeURIComponent(name);
  },

  cartUrl: 'https://www.najada.games/en/checkout/cart-contents',

  // Put copies into the cart of the browser's Najáda session (anonymous, or the session cookie's customer).
  // items: [{ id, qty }] (id = an offer's itemId). -> [{ id, qty, added, priceCzk, error? }] like Černý rytíř's.
  // One bulk request; if the shop refuses it (e.g. one copy is gone) each item is added on its own to tell which.
  async addToCart(items) {
    const opts = (body) => ({
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const lines = (data) => (Array.isArray(data) ? data : (data && data.items) || []);
    const result = (it, data) => {
      const line = lines(data).find((l) => l.article && l.article.id === it.id);
      return line
        ? { id: it.id, qty: it.qty, added: line.count, priceCzk: Number(line.effective_unit_price_czk) }
        : { id: it.id, qty: it.qty, added: 0, error: 'not in the cart' };
    };
    // A first request makes sure the session (cookie) exists before anything is added to it.
    await fetch(NAJADA_CART_API, { credentials: 'include', headers: { accept: 'application/json' } }).catch(() => {});
    const bulk = await fetch(NAJADA_CART_API + 'bulk/', opts(items.map((it) => ({ article: it.id, count: it.qty }))));
    if (bulk.ok) {
      const data = await bulk.json();
      return items.map((it) => result(it, data));
    }
    const out = [];
    for (const it of items) {
      try {
        const r = await fetch(NAJADA_CART_API + 'bulk/', opts([{ article: it.id, count: it.qty }]));
        if (!r.ok) throw new Error('HTTP ' + r.status);
        out.push(result(it, await r.json()));
      } catch (e) {
        out.push({ id: it.id, qty: it.qty, added: 0, error: String((e && e.message) || e) });
      }
    }
    return out;
  },

  // -> [{ shop, itemId, name, set, image, foil, condition, language, priceCzk, available }]
  async search(name) {
    const front = name.split(' // ')[0].trim();
    let url = NAJADA_API + '?' + new URLSearchParams({
      expansion__game: NAJADA_MTG_GAME, in_stock: 'true', q: front, o: 'price', limit: '50', offset: '0',
    });
    const out = [];
    for (let page = 0; url && page < NAJADA_MAX_PAGES; page++) {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (r.status === 429) throw Object.assign(new Error('Najáda is rate limiting'), { retry: true });
      if (!r.ok) throw new Error('Najáda: HTTP ' + r.status);
      const data = await r.json();
      for (const card of data.results || []) {
        const full = card.name || '';
        if (!nameMatches(najadaBaseName(full), name) && !nameMatches(full, name)) continue;
        const exp = card.expansion || {};
        for (const a of card.articles || []) {
          if (!(a.total_availability > 0)) continue;
          out.push({
            shop: 'najada',
            itemId: a.id || '',
            name: full,
            set: (exp.short_code || '').toLowerCase(),
            image: a.image_url || card.image_url || '', // usually Scryfall's; the copy's own photo if it has one
            foil: !!(a.additional_properties && a.additional_properties.is_foil),
            condition: a.condition, // NM | EX | GD | LP | PL | HP
            language: a.language_code,
            priceCzk: a.effective_price_czk,
            // Najáda caps how many copies of an article one customer may order.
            available: a.per_user_limit > 0 ? Math.min(a.total_availability, a.per_user_limit) : a.total_availability,
          });
        }
      }
      // Follow the next page only if it's the same API endpoint.
      url = typeof data.next === 'string' && data.next.startsWith(NAJADA_API) ? data.next : null;
    }
    return out;
  },
};
