/* Shop adapters against canned API responses (shapes as documented in docs/DESIGN.md). */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain, fakeFetch } = require('./helpers');

function adapters(handler) {
  const f = fakeFetch(handler);
  const get = load(['src/match.js', 'src/shops/cernyrytir.js', 'src/shops/najada.js'], { fetch: f.fetch });
  return { cernyrytir: get('cernyrytir'), najada: get('najada'), NAJADA_API: get('NAJADA_API'), calls: f.calls };
}

// ---------- Najáda ----------

const article = (more = {}) => ({
  id: 'art-1', condition: 'NM', language_code: 'EN', effective_price_czk: 25, total_availability: 3, per_user_limit: 12,
  additional_properties: { is_foil: false }, ...more,
});
const najadaCard = (name, articles, code = 'M10') =>
  ({ name, expansion: { short_code: code }, image_url: 'https://cards.scryfall.io/normal/front/a/b/ab.jpg', articles });

test('Najáda: keeps in-stock copies of the card, in the common shape', async () => {
  const { najada, calls } = adapters(() => ({ json: { next: null, results: [
    najadaCard('Lightning Bolt', [article(), article({ total_availability: 0 })]),
    najadaCard('Lightning Bolt (Retro Frame)', [article({ effective_price_czk: 60, condition: 'EX', language_code: 'DE',
      additional_properties: { is_foil: true }, image_url: 'https://najada.example/photo.webp' })], '2X2'),
    najadaCard('Emeritus of Conflict // Lightning Bolt', [article()]), // fuzzy hit, other card
  ] } }));
  const out = await najada.search('Lightning Bolt');
  assert.deepEqual(plain(out), [
    { shop: 'najada', itemId: 'art-1', name: 'Lightning Bolt', set: 'm10', image: 'https://cards.scryfall.io/normal/front/a/b/ab.jpg', foil: false, condition: 'NM', language: 'EN', priceCzk: 25, available: 3 },
    // the copy's own photo wins over the card's image
    { shop: 'najada', itemId: 'art-1', name: 'Lightning Bolt (Retro Frame)', set: '2x2', image: 'https://najada.example/photo.webp', foil: true, condition: 'EX', language: 'DE', priceCzk: 60, available: 3 },
  ]);
  const url = new URL(calls[0].url);
  assert.equal(url.searchParams.get('q'), 'Lightning Bolt');
  assert.equal(url.searchParams.get('in_stock'), 'true');
});

test('Najáda: stock is capped at the per-customer order limit', async () => {
  const { najada } = adapters(() => ({ json: { results: [najadaCard('Sol Ring', [
    article({ total_availability: 63, per_user_limit: 12 }),
    article({ total_availability: 5, per_user_limit: 12 }),
    article({ total_availability: 7, per_user_limit: null }),
  ])] } }));
  assert.deepEqual(plain((await najada.search('Sol Ring')).map((o) => o.available)), [12, 5, 7]);
});

test('Najáda: searches by the front face of a double-faced card', async () => {
  const { najada, calls } = adapters(() => ({ json: { results: [
    najadaCard('Delver of Secrets / Insectile Aberration', [article()]),
  ] } }));
  const out = await najada.search('Delver of Secrets // Insectile Aberration');
  assert.equal(new URL(calls[0].url).searchParams.get('q'), 'Delver of Secrets');
  assert.equal(out.length, 1);
});

test('Najáda: follows "next" pages on the same API, up to 5 pages', async () => {
  const { najada, NAJADA_API, calls } = adapters((url) => {
    const n = calls.length;
    return { json: { next: NAJADA_API + '?page=' + (n + 1), results: [najadaCard('Sol Ring', [article({ effective_price_czk: n })])] } };
  });
  const out = await najada.search('Sol Ring');
  assert.equal(calls.length, 5);
  assert.equal(out.length, 5);
});

test('Najáda: never follows a "next" link to another site', async () => {
  const { najada, calls } = adapters(() => ({ json: { next: 'https://evil.example/api', results: [] } }));
  await najada.search('Sol Ring');
  assert.equal(calls.length, 1);
});

test('Najáda: HTTP 429 is a retryable error, other failures are not', async () => {
  let r = adapters(() => ({ status: 429, json: {} }));
  await assert.rejects(r.najada.search('Sol Ring'), (e) => e.retry === true && /rate limiting/.test(e.message));
  r = adapters(() => ({ status: 500, json: {} }));
  await assert.rejects(r.najada.search('Sol Ring'), (e) => !e.retry && /HTTP 500/.test(e.message));
});

test('Najáda: search link for the shop site', () => {
  const { najada } = adapters(() => ({ json: {} }));
  assert.match(najada.searchUrl('Urza’s Saga'), /\?q=Urza%E2%80%99s%20Saga$/);
});

// ---------- Černý rytíř ----------

const ID = 'e3285e6b-3e79-4d7c-bf96-d920f973b122';
const IMG = 'https://cards.scryfall.io/normal/front/e/3/' + ID + '.jpg';
const variant = (more = {}) => ({ productUid: 'prod-1', availEshopQty: 2, condition: 'NM', language: 'EN', priceSell: 40, priceSellDiscounted: null, ...more });
const rytirCard = (name, variants, more = {}) => ({
  name, calculatedName: name, scryfallUri: 'https://scryfall.com/card/m10/146/lightning-bolt?utm_source=api',
  scryfallId: ID, eshopCardId: { internalCardsFoil: 'REGULAR' }, internalCards: variants, ...more,
});

test('Černý rytíř: keeps in-stock copies of the card, in the common shape', async () => {
  const { cernyrytir } = adapters(() => ({ json: { list: [
    rytirCard('Lightning Bolt', [variant(), variant({ availEshopQty: 0 }), variant({ condition: 'LP', priceSellDiscounted: 30 })]),
    rytirCard('Lightning Bolt', [variant({ language: 'DE' })], { eshopCardId: { internalCardsFoil: 'ETCHED' }, scryfallUri: '' }),
    rytirCard('Lightning Helix', [variant()]),
  ] } }));
  assert.deepEqual(plain(await cernyrytir.search('Lightning Bolt')), [
    { shop: 'cernyrytir', itemId: 'prod-1', name: 'Lightning Bolt', set: 'm10', scryfallId: ID, image: IMG, foil: false, condition: 'NM', language: 'EN', priceCzk: 40, available: 2 },
    // the discounted price wins
    { shop: 'cernyrytir', itemId: 'prod-1', name: 'Lightning Bolt', set: 'm10', scryfallId: ID, image: IMG, foil: false, condition: 'LP', language: 'EN', priceCzk: 30, available: 2 },
    // etched counts as foil; no Scryfall link -> no set
    { shop: 'cernyrytir', itemId: 'prod-1', name: 'Lightning Bolt', set: '', scryfallId: ID, image: IMG, foil: true, condition: 'NM', language: 'DE', priceCzk: 40, available: 2 },
  ]);
});

test('Černý rytíř: POSTs the front face, in stock only, all rows', async () => {
  const { cernyrytir, calls } = adapters(() => ({ json: { list: [] } }));
  await cernyrytir.search('Delver of Secrets // Insectile Aberration');
  assert.equal(calls[0].init.method, 'POST');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.extendedFilter.cardName, 'Delver of Secrets');
  assert.equal(body.extendedFilter.inStockOnly, true);
  assert.equal(body.pagination.rowsPerPage, 0);
});

test('Černý rytíř: HTTP 429 is a retryable error, other failures are not', async () => {
  let r = adapters(() => ({ status: 429, json: {} }));
  await assert.rejects(r.cernyrytir.search('Sol Ring'), (e) => e.retry === true);
  r = adapters(() => ({ status: 403, json: 'Forbidden' }));
  await assert.rejects(r.cernyrytir.search('Sol Ring'), (e) => !e.retry && /HTTP 403 Forbidden/.test(e.message));
});

test('Černý rytíř: a response without a list is no offers, not a crash', async () => {
  const { cernyrytir } = adapters(() => ({ json: {} }));
  assert.deepEqual(plain(await cernyrytir.search('Sol Ring')), []);
});

test('scryfallImage: the front image URL of a printing, nothing for a bad id', () => {
  const get = load(['src/shops/cernyrytir.js']);
  const scryfallImage = get('scryfallImage');
  assert.equal(scryfallImage(ID), IMG);
  assert.equal(scryfallImage(''), '');
  assert.equal(scryfallImage(undefined), '');
  assert.equal(scryfallImage('../../evil'), '');
});
