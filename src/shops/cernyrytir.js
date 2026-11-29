/* Černý rytíř adapter: search the e-shop API and return in-stock copies in the common shape. */
'use strict';

const CERNYRYTIR_API = 'https://eshop-api.cernyrytir.eu/api/public/card/list?eshop_mode=STANDARD';
const CERNYRYTIR_BASKET_API = 'https://eshop-api.cernyrytir.eu/api/public/basket/item/insert?basket_sort=INSERTED_AT';

// Scryfall's image of a printing (front face) from its id: cards.scryfall.io/normal/front/a/b/ab….jpg
function scryfallImage(id) {
  return /^[0-9a-f-]{36}$/.test(id || '') ? `https://cards.scryfall.io/normal/front/${id[0]}/${id[1]}/${id}.jpg` : '';
}

const cernyrytir = {
  id: 'cernyrytir',
  label: 'Černý rytíř',

  searchUrl(name) {
    return 'https://cernyrytir.cz/search?q=' + encodeURIComponent(name);
  },

  cartUrl: 'https://cernyrytir.cz/basket',

  // Put copies into the (anonymous) basket `basketUid`; the shop creates the basket on the first insert.
  // items: [{ id, qty, priceCzk }] (id = an offer's itemId). -> [{ id, qty, added, priceCzk, error? }] per item:
  // `added` = copies now in the basket (the shop clamps to its stock), `priceCzk` = the price it charges now.
  async addToCart(items, basketUid) {
    const out = [];
    for (const it of items) {
      try {
        const r = await fetch(CERNYRYTIR_BASKET_API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ basketUid, basketType: 'STANDARD', productUid: it.id, quantity: it.qty, eshopLang: 'CZ' }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        const op = data.basketItemOperationResult || {};
        const line = ((data.basketRecord || {}).itemList || []).find((l) => l.productUid === it.id);
        if (data.status !== 'OK' || !line) throw new Error(op.operationType || data.status || 'rejected');
        out.push({ id: it.id, qty: it.qty, added: line.quantity, priceCzk: line.unitPrice });
      } catch (e) {
        out.push({ id: it.id, qty: it.qty, added: 0, error: String((e && e.message) || e) });
      }
    }
    return out;
  },

  // -> [{ shop, itemId, name, set, scryfallId, image, foil, condition, language, priceCzk, available }]
  async search(name) {
    const front = name.split(' // ')[0].trim();
    const off = (keys) => Object.fromEntries(keys.map((k) => [k, false]));
    const r = await fetch(CERNYRYTIR_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        extendedFilter: {
          cardName: front, inStockOnly: true,
          foil: off(['regular', 'foil', 'etched']),
          rarity: off(['common', 'uncommon', 'rare', 'special', 'mythic', 'bonus', 'token', 'land']),
          condition: off(['nm', 'lp', 'pl']),
          color: off(['white', 'blue', 'black', 'red', 'green', 'colorless', 'multicolor', 'colorCombination', 'onlySelectedColors']),
          price: { min: 0, max: 0 },
          typeLine: off(['artifact', 'battle', 'creature', 'enchantment', 'instant', 'land', 'sorcery', 'planeswalker']),
        },
        pagination: { page: 1, rowsPerPage: 0, rowsNumber: 0, sortBy: 'NONE', descending: false }, // 0 = all rows
      }),
    });
    if (r.status === 429) throw Object.assign(new Error('Černý rytíř is rate limiting'), { retry: true });
    if (!r.ok) throw new Error('Černý rytíř: HTTP ' + r.status + ' ' + (await r.text()).slice(0, 100));
    const data = await r.json();

    const out = [];
    for (const card of data.list || []) {
      if (!nameMatches(card.name, name)) continue;
      const m = (card.scryfallUri || '').match(/\/card\/([^/]+)\//);
      const finish = card.eshopCardId && card.eshopCardId.internalCardsFoil; // REGULAR | FOIL | ETCHED
      for (const v of card.internalCards || []) {
        if (!(v.availEshopQty > 0)) continue;
        out.push({
          shop: 'cernyrytir',
          itemId: v.productUid || '',
          name: card.calculatedName || card.name,
          set: m ? m[1].toLowerCase() : '',
          scryfallId: card.scryfallId || '',
          image: scryfallImage(card.scryfallId),
          foil: finish === 'FOIL' || finish === 'ETCHED',
          condition: v.condition, // NM | LP | PL
          language: v.language,
          priceCzk: v.priceSellDiscounted != null ? v.priceSellDiscounted : v.priceSell,
          available: v.availEshopQty,
        });
      }
    }
    return out;
  },
};
