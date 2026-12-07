/* Pure logic of the content script: reading the deck, owned copies, matching offers to the settings and
 * pricing. No DOM, no requests, no globals beyond these functions, so test/ can run it in Node. */
'use strict';

// Boards that are checked; the maybeboard never is.
const DECK_BOARDS = ['commanders', 'companions', 'mainboard', 'sideboard'];

// The image Moxfield itself shows for a printing (its card id + image version).
function moxfieldImage(card) {
  if (!card || typeof card.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(card.id)) return '';
  return `https://assets.moxfield.net/cards/card-${card.id}-normal.webp` +
    (Number.isInteger(card.image_seq) ? '?' + card.image_seq : '');
}

// Moxfield deck JSON -> { name, cards: [{ name, qty, set, cn, finish, image, basic, owned }] }, one entry per
// card name (the same card in several boards or printings is added up; the first printing is the one shown),
// sorted by name.
function deckCards(deck) {
  const byName = new Map();
  const cardsOf = (b) => Object.values((deck && deck.boards && deck.boards[b] && deck.boards[b].cards) || {});
  // A companion is also kept in the sideboard (it starts the game there): don't count it twice.
  const sideNames = new Set(cardsOf('sideboard').map((e) => e && e.card && e.card.name));
  for (const b of DECK_BOARDS) {
    for (const e of cardsOf(b)) {
      const c = (e && e.card) || {};
      if (typeof c.name !== 'string' || !(e.quantity > 0)) continue;
      if (b === 'companions' && sideNames.has(c.name)) continue;
      const prev = byName.get(c.name);
      if (prev) prev.qty += e.quantity;
      else byName.set(c.name, {
        name: c.name, qty: e.quantity, set: String(c.set || '').toLowerCase(), cn: String(c.cn || ''),
        finish: String(e.finish || ''), image: moxfieldImage(c), basic: /^Basic Land/.test(c.type_line || ''), owned: 0,
      });
    }
  }
  return {
    name: String((deck && deck.name) || ''),
    cards: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function positive(x) {
  return Number.isFinite(x) && x > 0 ? x : 0;
}

// Copies you own per card name, all printings together. Proxies and non-paper copies don't count.
// freeOnly: copies assigned to other decks don't count either.
function ownedByName(viewer, freeOnly) {
  const map = new Map();
  for (const e of (viewer && Array.isArray(viewer.collection) ? viewer.collection : [])) {
    if (!e || typeof e !== 'object' || typeof e.name !== 'string' || e.isProxy || (e.game && e.game !== 'paper')) continue;
    const n = freeOnly ? positive(e.availableQuantity) + positive(e.assignedHereQuantity) : positive(e.quantity);
    map.set(e.name, (map.get(e.name) || 0) + n);
  }
  return map;
}

// Does a shop offer match the settings? (prefs: worseConditions, otherLanguages, foil = any | nonfoil | foil)
function offerFits(o, prefs) {
  if (!prefs.worseConditions && o.condition !== 'NM') return false;
  if (!prefs.otherLanguages && o.language !== 'EN') return false;
  if (prefs.foil === 'nonfoil' && o.foil) return false;
  if (prefs.foil === 'foil' && !o.foil) return false;
  return true;
}

function byPrice(a, b) {
  return a.priceCzk - b.priceCzk;
}

// Take the cheapest copies first until `want` are covered (offers sorted by price).
// -> { have, cost, taken: [{ o, n }] }
function fillCheapest(offers, want) {
  let left = want, cost = 0;
  const taken = [];
  for (const o of offers) {
    if (left <= 0) break;
    const n = Math.min(left, o.available);
    if (!(n > 0)) continue;
    taken.push({ o, n });
    cost += n * o.priceCzk;
    left -= n;
  }
  return { have: want - left, cost, taken };
}

// One shop's offers for a card, `want` copies still needed, `set` = the deck's printing.
// -> { fit, want, have, cost, taken, available, cheapest, exact }
function evaluateOffers(offers, want, set, prefs) {
  const fit = offers.filter((o) => offerFits(o, prefs)).sort(byPrice);
  return {
    fit,
    want,
    ...fillCheapest(fit, want),
    available: fit.reduce((s, o) => s + o.available, 0),
    cheapest: fit.length ? fit[0].priceCzk : null,
    exact: !!set && fit.some((o) => o.set === set),
  };
}

// Cheapest copies across shops: evs = each shop's evaluateOffers() result (missing ones skipped).
function cheapestMix(evs, want) {
  return fillCheapest(evs.flatMap((ev) => (ev ? ev.fit : [])).sort(byPrice), want);
}

// Where the hover preview of a shop's printing goes -> { left, top, width } (viewport px).
// slot: Moxfield's own card preview (null if missing); panel: our panel; both DOMRect-like.
// Over Moxfield's preview when it is fully on screen and clear of the panel; otherwise beside the panel.
const PREVIEW_WIDTH = 250, PREVIEW_GAP = 12;
const CARD_RATIO = 680 / 488; // height / width of a card image
function previewPlacement(slot, panel, vw, vh) {
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  if (slot && slot.width >= 100 && slot.left >= 0 && slot.right <= vw && slot.top >= 0 && slot.bottom <= vh &&
      !(panel && overlaps(slot, panel))) {
    return { left: Math.round(slot.left), top: Math.round(slot.top), width: Math.round(slot.width) };
  }
  const width = PREVIEW_WIDTH;
  const height = Math.round(width * CARD_RATIO) + 30; // image + caption
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
  if (!panel) return { left: PREVIEW_GAP, top: PREVIEW_GAP, width };
  // Left of the panel if there is room, else right of it, else over the page's left edge.
  let left = panel.left - PREVIEW_GAP - width;
  if (left < PREVIEW_GAP) left = panel.right + PREVIEW_GAP + width <= vw - PREVIEW_GAP ? panel.right + PREVIEW_GAP : PREVIEW_GAP;
  return { left: Math.round(left), top: Math.round(clamp(panel.top, PREVIEW_GAP, vh - height - PREVIEW_GAP)), width };
}

// ---------- buying ----------

// Identifies one shop listing (the item id where the shop gave one).
function offerKey(o) {
  return o.shop + '|' + (o.itemId || [o.set, o.condition, o.language, o.foil, o.priceCzk].join('/'));
}

// What to buy for one card. evs = each shop's evaluateOffers() result by shop id (missing ones skipped);
// choice = 'mix' (cheapest copies at any shop) or one shop id; copy = 'exact' (the deck's printing first, if in
// stock) or 'cheapest'; pins = [{ key, n }]: copies the user picked by hand (offerKey), taken first (as far as
// the listing has them), the rest follows the copy rule.
// -> { choice, copy, have, cost, taken: [{ o, n, pin? }], missing, hasExact, cheapestCost, exactCost, available, pool }
// taken[].pin = index into pins; cheapestCost / exactCost: what the whole pick would cost with each copy rule, so
// the UI can say what the other saves; available: copies the chosen shop(s) have in all, the most `want` can be
// raised to; pool: every matching listing of the chosen shop(s), cheapest first.
function planCard(evs, want, set, choice, copy, pins) {
  const ids = choice === 'mix' ? Object.keys(evs) : [choice];
  const pool = ids.flatMap((id) => (evs[id] ? evs[id].fit : [])).sort(byPrice);
  const pinned = [], used = new Map();
  let left = want, pinnedCost = 0;
  (pins || []).forEach((p, pin) => {
    const o = pool.find((x) => offerKey(x) === p.key);
    if (!o || left <= 0) return;
    const n = Math.min(p.n, o.available - (used.get(p.key) || 0), left);
    if (!(n > 0)) return;
    pinned.push({ o, n, pin });
    used.set(p.key, (used.get(p.key) || 0) + n);
    left -= n;
    pinnedCost += n * o.priceCzk;
  });
  const rest = pool.map((o) => (used.has(offerKey(o)) ? { ...o, available: o.available - used.get(offerKey(o)) } : o))
    .filter((o) => o.available > 0);
  const cheapest = fillCheapest(rest, left);
  const hasExact = !!set && pool.some((o) => o.set === set);
  const exact = hasExact
    ? fillCheapest([...rest.filter((o) => o.set === set), ...rest.filter((o) => o.set !== set)], left)
    : cheapest;
  const picked = copy === 'cheapest' ? cheapest : exact;
  const have = want - left + picked.have;
  return {
    choice, copy, have, cost: pinnedCost + picked.cost, taken: [...pinned, ...picked.taken], missing: want - have,
    hasExact, cheapestCost: pinnedCost + cheapest.cost, exactCost: pinnedCost + exact.cost,
    available: pool.reduce((n, o) => n + o.available, 0), pool,
  };
}

// Sums of many plans: -> { cost, copies, missing, byShop: { [shop]: { cost, copies } } }
function buyTotals(plans, shopIds) {
  const byShop = Object.fromEntries(shopIds.map((id) => [id, { cost: 0, copies: 0 }]));
  let cost = 0, copies = 0, missing = 0;
  for (const p of plans) {
    missing += p.missing;
    for (const { o, n } of p.taken) {
      const s = byShop[o.shop] || (byShop[o.shop] = { cost: 0, copies: 0 });
      s.cost += n * o.priceCzk;
      s.copies += n;
      cost += n * o.priceCzk;
      copies += n;
    }
  }
  return { cost, copies, missing, byShop };
}

// One shop's part of the plans as cart items, one per shop item (copies of a card taken from the same listing
// are one line; the same listing for two cards can't happen). plans: [{ name, plan }]
// -> [{ id, qty, priceCzk, name, set, label }]; `id` is '' for an offer without a shop item id.
function shopItems(plans, shop) {
  const items = [];
  for (const { name, plan } of plans) {
    for (const { o, n } of plan.taken) {
      if (o.shop !== shop) continue;
      items.push({
        id: o.itemId || '', qty: n, priceCzk: o.priceCzk, name: o.name || name, set: o.set || '',
        label: `${o.condition} ${o.language}${o.foil ? ' foil' : ''}`,
      });
    }
  }
  return items;
}

// A list to copy: "2x Sol Ring [C21] NM EN · 30 Kč", then the total. Černý rytíř gets a plain
// decklist ("2 Sol Ring (C21)"), without its "DSC-C " name prefix, prices or total.
function shopList(items, shop) {
  if (shop === 'cernyrytir') {
    return items.map((i) => `${i.qty} ${i.name.replace(/^[A-Z0-9]{2,5}-[A-Z0-9]{1,3}\s+/, '')}${i.set ? ' (' + i.set.toUpperCase() + ')' : ''}`).join('\n');
  }
  const kc = (n) => Math.round(n) + ' Kč';
  const lines = items.map((i) => `${i.qty}x ${i.name}${i.set ? ' [' + i.set.toUpperCase() + ']' : ''} ${i.label} · ${kc(i.priceCzk)}`);
  const total = items.reduce((s, i) => s + i.qty * i.priceCzk, 0);
  return [...lines, `Total: ${kc(total)}`].join('\n');
}
