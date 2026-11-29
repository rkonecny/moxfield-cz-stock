'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain } = require('./helpers');

const get = load(['src/logic.js']);
const deckCards = get('deckCards');
const ownedByName = get('ownedByName');
const offerFits = get('offerFits');
const fillCheapest = get('fillCheapest');
const evaluateOffers = get('evaluateOffers');
const cheapestMix = get('cheapestMix');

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
        b: entry('Lightning Bolt', 2),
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
      { name: 'Island', qty: 10, set: 'm10', basic: true, owned: 0 },
      { name: 'Lightning Bolt', qty: 3, set: 'm10', basic: false, owned: 0 }, // first printing's set wins
      { name: 'Zur', qty: 1, set: 'm10', basic: false, owned: 0 },
    ],
  });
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
