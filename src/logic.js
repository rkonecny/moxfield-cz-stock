/* Pure logic of the content script: reading the deck, owned copies, matching offers to the settings and
 * pricing. No DOM, no requests, no globals beyond these functions, so test/ can run it in Node. */
'use strict';

// Boards that are checked; the maybeboard never is.
const DECK_BOARDS = ['commanders', 'companions', 'mainboard', 'sideboard'];

// Moxfield deck JSON -> { name, cards: [{ name, qty, set, basic, owned }] }, one entry per card name
// (the same card in several boards or printings is added up), sorted by name.
function deckCards(deck) {
  const byName = new Map();
  for (const b of DECK_BOARDS) {
    const board = deck && deck.boards && deck.boards[b];
    for (const e of Object.values((board && board.cards) || {})) {
      const c = (e && e.card) || {};
      if (typeof c.name !== 'string' || !(e.quantity > 0)) continue;
      const prev = byName.get(c.name);
      if (prev) prev.qty += e.quantity;
      else byName.set(c.name, {
        name: c.name, qty: e.quantity, set: String(c.set || '').toLowerCase(),
        basic: /^Basic Land/.test(c.type_line || ''), owned: 0,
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
