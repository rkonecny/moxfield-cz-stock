'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain } = require('./helpers');

const get = load(['src/logic.js']);
const deckCards = get('deckCards');
const moxfieldImage = get('moxfieldImage');
const ownedByName = get('ownedByName');
const offerFits = get('offerFits');
const fillCheapest = get('fillCheapest');
const evaluateOffers = get('evaluateOffers');
const cheapestMix = get('cheapestMix');
const previewPlacement = get('previewPlacement');
const planCard = get('planCard');
const offerKey = get('offerKey');
const buyTotals = get('buyTotals');
const shopItems = get('shopItems');
const shopList = get('shopList');

const DEFAULTS = { worseConditions: false, otherLanguages: false, foil: 'any' };
const offer = (priceCzk, available, more = {}) =>
  ({ shop: 'najada', priceCzk, available, condition: 'NM', language: 'EN', foil: false, set: 'm10', ...more });

test('deckCards: adds up a card across boards, skips the maybeboard and empty entries, sorts by name', () => {
  const entry = (name, quantity, card = {}) => ({ quantity, card: { name, set: 'M10', type_line: 'Instant', ...card } });
  const deck = {
    name: 'Test',
    boards: {
      commanders: { cards: { a: entry('Zur', 1) } },
      mainboard: { cards: {
        b: { ...entry('Lightning Bolt', 2, { id: 'J9OvR', image_seq: 334977851, cn: '146' }), finish: 'foil' },
        c: entry('Island', 10, { type_line: 'Basic Land — Island' }),
        d: entry('Zero Copies', 0),
        e: { quantity: 1, card: {} }, // no name
      } },
      sideboard: { cards: { f: entry('Lightning Bolt', 1, { set: 'LEA' }) } },
      maybeboard: { cards: { g: entry('Maybe Card', 1) } },
    },
  };
  assert.deepEqual(plain(deckCards(deck)), {
    name: 'Test',
    cards: [
      { name: 'Island', qty: 10, set: 'm10', cn: '', finish: '', image: '', basic: true, owned: 0 },
      // the first printing is the one shown
      { name: 'Lightning Bolt', qty: 3, set: 'm10', cn: '146', finish: 'foil',
        image: 'https://assets.moxfield.net/cards/card-J9OvR-normal.webp?334977851', basic: false, owned: 0 },
      { name: 'Zur', qty: 1, set: 'm10', cn: '', finish: '', image: '', basic: false, owned: 0 },
    ],
  });
});

test('deckCards: a companion that is also in the sideboard is counted once', () => {
  const entry = (name, quantity) => ({ quantity, card: { name, set: 'IKO', type_line: 'Creature' } });
  const deck = { boards: {
    companions: { cards: { a: entry('Lurrus of the Dream-Den', 1), b: entry('Jegantha', 1) } },
    sideboard: { cards: { c: entry('Lurrus of the Dream-Den', 1) } },
  } };
  const qty = Object.fromEntries(deckCards(deck).cards.map((c) => [c.name, c.qty]));
  // Lurrus is mirrored in the sideboard; Jegantha only exists as a companion, so it still counts
  assert.deepEqual(plain(qty), { 'Jegantha': 1, 'Lurrus of the Dream-Den': 1 });
});

test('moxfieldImage: the image Moxfield shows for a printing, nothing for an odd id', () => {
  assert.equal(moxfieldImage({ id: 'loWKe', image_seq: 322882301 }), 'https://assets.moxfield.net/cards/card-loWKe-normal.webp?322882301');
  assert.equal(moxfieldImage({ id: 'loWKe' }), 'https://assets.moxfield.net/cards/card-loWKe-normal.webp');
  assert.equal(moxfieldImage({ id: '../x' }), '');
  assert.equal(moxfieldImage({}), '');
  assert.equal(moxfieldImage(undefined), '');
});

test('deckCards: tolerates a deck without boards', () => {
  assert.deepEqual(plain(deckCards({})), { name: '', cards: [] });
  assert.deepEqual(plain(deckCards(null)), { name: '', cards: [] });
});

test('ownedByName: sums printings, ignores proxies, non-paper copies and junk', () => {
  const viewer = { collection: [
    { name: 'Sol Ring', quantity: 2, availableQuantity: 0, assignedHereQuantity: 1, game: 'paper' },
    { name: 'Sol Ring', quantity: 1, availableQuantity: 1, assignedHereQuantity: 0 },
    { name: 'Sol Ring', quantity: 5, isProxy: true },
    { name: 'Sol Ring', quantity: 3, game: 'mtgo' },
    { name: 'Bad', quantity: -4 },
    { quantity: 9 },
    null,
  ] };
  assert.deepEqual(plain(ownedByName(viewer, false)), { 'Sol Ring': 3, Bad: 0 });
  // Free copies only: available + assigned to this deck.
  assert.deepEqual(plain(ownedByName(viewer, true)), { 'Sol Ring': 2, Bad: 0 });
  assert.deepEqual(plain(ownedByName(undefined, false)), {});
});

test('offerFits: defaults are Near Mint, English, any finish', () => {
  assert.equal(offerFits(offer(10, 1), DEFAULTS), true);
  assert.equal(offerFits(offer(10, 1, { condition: 'LP' }), DEFAULTS), false);
  assert.equal(offerFits(offer(10, 1, { language: 'DE' }), DEFAULTS), false);
  assert.equal(offerFits(offer(10, 1, { foil: true }), DEFAULTS), true);
});

test('offerFits: each setting widens or narrows the match', () => {
  assert.equal(offerFits(offer(10, 1, { condition: 'PL' }), { ...DEFAULTS, worseConditions: true }), true);
  assert.equal(offerFits(offer(10, 1, { language: 'JP' }), { ...DEFAULTS, otherLanguages: true }), true);
  assert.equal(offerFits(offer(10, 1, { foil: true }), { ...DEFAULTS, foil: 'nonfoil' }), false);
  assert.equal(offerFits(offer(10, 1), { ...DEFAULTS, foil: 'foil' }), false);
  assert.equal(offerFits(offer(10, 1, { foil: true }), { ...DEFAULTS, foil: 'foil' }), true);
});

test('fillCheapest: 4 copies spread over several price levels cost the sum of the cheapest ones', () => {
  const f = fillCheapest([offer(30, 1), offer(50, 2), offer(120, 5)], 4);
  assert.equal(f.have, 4);
  assert.equal(f.cost, 30 + 2 * 50 + 120);
  assert.deepEqual(plain(f.taken.map(({ o, n }) => [o.priceCzk, n])), [[30, 1], [50, 2], [120, 1]]);
});

test('fillCheapest: not enough copies covers what there is', () => {
  const f = fillCheapest([offer(30, 1), offer(50, 1)], 4);
  assert.equal(f.have, 2);
  assert.equal(f.cost, 80);
});

test('fillCheapest: nothing wanted, nothing taken; offers with no stock are skipped', () => {
  assert.deepEqual(plain(fillCheapest([offer(30, 3)], 0)), { have: 0, cost: 0, taken: [] });
  const f = fillCheapest([offer(5, 0), offer(30, 3)], 1);
  assert.equal(f.cost, 30);
  assert.equal(f.taken.length, 1);
});

test('evaluateOffers: filters by the settings, sorts by price and reports the totals', () => {
  const offers = [offer(90, 2), offer(10, 1, { condition: 'LP' }), offer(40, 1, { set: 'lea' }), offer(60, 3)];
  const ev = evaluateOffers(offers, 3, 'lea', DEFAULTS);
  assert.deepEqual(plain(ev.fit.map((o) => o.priceCzk)), [40, 60, 90]); // the LP copy doesn't fit
  assert.equal(ev.want, 3);
  assert.equal(ev.have, 3);
  assert.equal(ev.cost, 40 + 2 * 60);
  assert.equal(ev.available, 6);
  assert.equal(ev.cheapest, 40);
  assert.equal(ev.exact, true);
});

test('evaluateOffers: no fitting offers', () => {
  const ev = evaluateOffers([offer(10, 1, { language: 'DE' })], 1, 'm10', DEFAULTS);
  assert.equal(ev.fit.length, 0);
  assert.equal(ev.have, 0);
  assert.equal(ev.cheapest, null);
  assert.equal(ev.exact, false);
});

test('evaluateOffers: no set in the deck means no exact-printing mark', () => {
  assert.equal(evaluateOffers([offer(10, 1, { set: '' })], 1, '', DEFAULTS).exact, false);
});

test('cheapestMix: covers a card that no single shop has enough of', () => {
  const rytir = evaluateOffers([offer(30, 2, { shop: 'cernyrytir' })], 4, '', DEFAULTS);
  const najada = evaluateOffers([offer(40, 2)], 4, '', DEFAULTS);
  const mix = cheapestMix([rytir, najada], 4);
  assert.equal(mix.have, 4);
  assert.equal(mix.cost, 2 * 30 + 2 * 40);
});

test('cheapestMix: takes the cheaper shop first and skips shops without a result', () => {
  const rytir = evaluateOffers([offer(30, 5, { shop: 'cernyrytir' })], 2, '', DEFAULTS);
  const najada = evaluateOffers([offer(20, 1), offer(50, 5)], 2, '', DEFAULTS);
  const mix = cheapestMix([rytir, najada, undefined], 2);
  assert.equal(mix.cost, 20 + 30);
  assert.deepEqual(plain(mix.taken.map(({ o }) => o.shop)), ['najada', 'cernyrytir']);
});

// ---------- hover preview placement ----------

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
const VW = 1366, VH = 768;
const floating = rect(794, 270, 560, 340); // panel bottom right

test('previewPlacement: over Moxfield\'s card image when it is fully on screen', () => {
  assert.deepEqual(plain(previewPlacement(rect(51, 100, 251, 350), floating, VW, VH)), { left: 51, top: 100, width: 251 });
});

test('previewPlacement: beside the panel when Moxfield\'s image is missing, hidden or off screen', () => {
  const beside = { left: 794 - 12 - 250, top: 270, width: 250 };
  assert.deepEqual(plain(previewPlacement(null, floating, VW, VH)), beside);
  assert.deepEqual(plain(previewPlacement(rect(0, 0, 0, 0), floating, VW, VH)), beside); // display: none
  assert.deepEqual(plain(previewPlacement(rect(51, 600, 251, 350), floating, VW, VH)), beside); // below the fold
  assert.deepEqual(plain(previewPlacement(rect(51, -200, 251, 350), floating, VW, VH)), beside); // scrolled past
});

test('previewPlacement: beside the panel when the panel covers Moxfield\'s image', () => {
  const p = previewPlacement(rect(900, 100, 251, 350), floating, VW, VH);
  assert.equal(p.width, 250);
  assert.equal(p.left, 794 - 12 - 250);
});

test('previewPlacement: stays inside the window', () => {
  const docked = rect(866, 0, 500, VH);
  const p = previewPlacement(null, docked, VW, VH);
  assert.equal(p.top, 12); // panel top 0 -> clamped to the margin
  assert.ok(p.left >= 12 && p.left + p.width <= docked.left);
  // a panel low in a short window: moved up so the whole card shows
  const low = previewPlacement(null, rect(794, 500, 560, 200), VW, 700);
  assert.ok(low.top + Math.round(250 * 680 / 488) + 30 <= 700 - 12);
  // no room left of the panel: to its right
  const right = previewPlacement(null, rect(100, 100, 300, 300), 1000, VH);
  assert.equal(right.left, 412);
  // no room on either side: the left edge of the page
  assert.equal(previewPlacement(null, rect(100, 100, 700, 300), 900, VH).left, 12);
});

// ---------- buying ----------

const buyOffer = (shop, priceCzk, available, more = {}) =>
  offer(priceCzk, available, { shop, itemId: shop + '-' + priceCzk + '-' + (more.set || 'm10'), name: 'Sol Ring', ...more });
const evsOf = (byShop, want) => Object.fromEntries(Object.entries(byShop)
  .map(([id, offers]) => [id, evaluateOffers(offers, want, 'c21', DEFAULTS)]));

test('planCard: mix takes the cheapest copies at either shop', () => {
  const evs = evsOf({ a: [buyOffer('a', 30, 1, { set: 'c21' })], b: [buyOffer('b', 20, 1, { set: 'c21' }), buyOffer('b', 50, 5, { set: 'c21' })] }, 2);
  const p = planCard(evs, 2, 'c21', 'mix', 'exact');
  assert.equal(p.have, 2);
  assert.equal(p.cost, 50);
  assert.deepEqual(plain(p.taken.map(({ o, n }) => [o.shop, o.priceCzk, n])), [['b', 20, 1], ['a', 30, 1]]);
  assert.equal(p.missing, 0);
  assert.equal(p.available, 7); // 1 + 1 + 5: how far the amount can be raised
  assert.equal(planCard(evs, 0, 'c21', 'mix', 'exact').have, 0); // 0 copies: nothing taken, nothing missing
  assert.equal(planCard(evs, 0, 'c21', 'mix', 'exact').missing, 0);
  assert.equal(planCard(evs, 4, 'c21', 'a', 'exact').available, 1);
});

test('planCard: one shop only; what it lacks is missing', () => {
  const evs = evsOf({ a: [buyOffer('a', 30, 1)], b: [buyOffer('b', 20, 5)] }, 3);
  const p = planCard(evs, 3, 'c21', 'a', 'exact');
  assert.equal(p.have, 1);
  assert.equal(p.missing, 2);
  assert.deepEqual(plain(p.taken.map(({ o }) => o.shop)), ['a']);
  assert.equal(planCard(evs, 3, 'c21', 'none-such', 'exact').have, 0);
});

test('planCard: the deck\'s printing first, and the cheaper copy it gives up is reported', () => {
  const evs = evsOf({ a: [buyOffer('a', 10, 4, { set: 'm10' }), buyOffer('a', 25, 4, { set: 'c21' })] }, 1);
  const exact = planCard(evs, 1, 'c21', 'mix', 'exact');
  assert.equal(exact.taken[0].o.set, 'c21');
  assert.equal(exact.cost, 25);
  assert.equal(exact.hasExact, true);
  assert.equal(exact.cheapestCost, 10);
  assert.equal(exact.exactCost, 25);
  const cheap = planCard(evs, 1, 'c21', 'mix', 'cheapest');
  assert.equal(cheap.taken[0].o.set, 'm10');
  assert.equal(cheap.cost, 10);
  assert.equal(cheap.exactCost, 25);
});

test('planCard: exact copies run out, the rest is the cheapest others; no exact printing = cheapest', () => {
  const evs = evsOf({ a: [buyOffer('a', 10, 4, { set: 'm10' }), buyOffer('a', 25, 1, { set: 'c21' })] }, 3);
  const p = planCard(evs, 3, 'c21', 'mix', 'exact');
  assert.deepEqual(plain(p.taken.map(({ o, n }) => [o.set, n])), [['c21', 1], ['m10', 2]]);
  const none = planCard(evs, 3, 'zzz', 'mix', 'exact');
  assert.equal(none.hasExact, false);
  assert.equal(none.cost, none.cheapestCost);
});

test('buyTotals and shopItems: per shop sums and cart lines', () => {
  const evs = evsOf({ a: [buyOffer('a', 30, 2, { set: 'c21' })], b: [buyOffer('b', 20, 1, { set: 'c21' })] }, 3);
  const plan = planCard(evs, 3, 'c21', 'mix', 'exact');
  const t = buyTotals([plan, { missing: 1, taken: [] }], ['a', 'b']);
  assert.deepEqual(plain(t), { cost: 80, copies: 3, missing: 1, byShop: { a: { cost: 60, copies: 2 }, b: { cost: 20, copies: 1 } } });
  const items = shopItems([{ name: 'Sol Ring', plan }], 'a');
  assert.deepEqual(plain(items), [{ id: 'a-30-c21', qty: 2, priceCzk: 30, name: 'Sol Ring', set: 'c21', label: 'NM EN' }]);
  assert.deepEqual(plain(shopItems([{ name: 'Sol Ring', plan }], 'nobody')), []);
});

test('shopList: copyable text with the total', () => {
  const text = shopList([
    { id: 'x', qty: 2, priceCzk: 30, name: 'Sol Ring', set: 'c21', label: 'NM EN' },
    { id: 'y', qty: 1, priceCzk: 99.4, name: 'Mana Crypt', set: '', label: 'NM EN foil' },
  ]);
  assert.equal(text, '2x Sol Ring [C21] NM EN · 30 Kč\n1x Mana Crypt NM EN foil · 99 Kč\nTotal: 159 Kč');
});

test('shopList: Černý rytíř gets a plain decklist', () => {
  const text = shopList([
    { id: 'x', qty: 1, priceCzk: 49, name: 'DSC-C Brainstorm', set: 'dsc', label: 'NM EN' },
    { id: 'y', qty: 2, priceCzk: 30, name: 'Sol Ring', set: '', label: 'NM EN' },
  ], 'cernyrytir');
  assert.equal(text, '1 Brainstorm (DSC)\n2 Sol Ring');
});

test('planCard: copies picked by hand come first, the rest follows the copy rule; bad pins are ignored', () => {
  const m10 = buyOffer('a', 10, 4, { set: 'm10' }), c21 = buyOffer('a', 25, 1, { set: 'c21' }), old = buyOffer('b', 60, 9, { set: 'lea' });
  const evs = evsOf({ a: [m10, c21], b: [old] }, 3);
  const pin = (o, n) => ({ key: offerKey(o), n });
  // pick the pricey Alpha copy for 2 of the 3 wanted: the last one is the deck's printing (c21)
  const p = planCard(evs, 3, 'c21', 'mix', 'exact', [pin(old, 2)]);
  assert.deepEqual(plain(p.taken.map(({ o, n, pin }) => [o.set, n, pin])), [['lea', 2, 0], ['c21', 1, null]]);
  assert.equal(p.cost, 145);
  assert.equal(p.have, 3);
  assert.equal(p.pool.length, 3);
  // more than the listing has: the rest is filled automatically, and the pinned copies are not taken twice
  const q = planCard(evs, 4, 'c21', 'mix', 'cheapest', [pin(c21, 3)]);
  assert.deepEqual(plain(q.taken.map(({ o, n }) => [o.set, n])), [['c21', 1], ['m10', 3]]);
  // a pin outside the chosen shop, or for a gone listing, changes nothing
  assert.equal(planCard(evs, 2, 'c21', 'a', 'cheapest', [pin(old, 2)]).cost, 20);
  assert.equal(planCard(evs, 2, 'c21', 'mix', 'cheapest', [{ key: 'x|gone', n: 1 }]).cost, 20);
  assert.equal(planCard(evs, 1, 'c21', 'mix', 'cheapest', [pin(old, 5), pin(m10, 1)]).taken.length, 1); // want reached by the first pin
});
