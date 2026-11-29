/* Background script: message checks and the 1-hour cache, with a fake browser.storage and fetch. */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain, fakeFetch } = require('./helpers');
const { webcrypto: crypto } = require('node:crypto');

const HOUR = 60 * 60 * 1000;
const EXT_ID = 'test@ext';

function fakeBrowser(initial = {}) {
  const data = { ...initial };
  let listener = null;
  return {
    data,
    send: (msg, sender = { id: EXT_ID }) => listener(msg, sender),
    browser: {
      runtime: { id: EXT_ID, onMessage: { addListener: (fn) => { listener = fn; } } },
      storage: { local: {
        get: async (key) => (key == null ? { ...data } : key in data ? { [key]: data[key] } : {}),
        set: async (obj) => { Object.assign(data, obj); },
        remove: async (keys) => { for (const k of [].concat(keys)) delete data[k]; },
      } },
    },
  };
}

// The background script with Najáda answering one Sol Ring offer (or `handler`).
function start(initial, handler) {
  const fb = fakeBrowser(initial);
  const f = fakeFetch(handler || (() => ({ json: { results: [{ name: 'Sol Ring', expansion: { short_code: 'C21' },
    articles: [{ condition: 'NM', language_code: 'EN', effective_price_czk: 30, total_availability: 4 }] }] } })));
  load(['src/match.js', 'src/shops/cernyrytir.js', 'src/shops/najada.js', 'src/background.js'],
    { fetch: f.fetch, browser: fb.browser, crypto });
  return { ...fb, calls: f.calls };
}

const tick = () => new Promise((r) => setTimeout(r, 0)); // let fire-and-forget storage writes land

test('ignores messages from other extensions and unknown message types', async () => {
  const bg = start();
  assert.equal(await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' }, { id: 'someone-else' }), undefined);
  assert.equal(await bg.send({ type: 'other' }), undefined);
  assert.equal(bg.calls.length, 0);
});

test('rejects unknown shops and missing card names', async () => {
  const bg = start();
  assert.match((await bg.send({ type: 'search', shop: 'toString', name: 'Sol Ring' })).error, /Unknown shop/);
  assert.match((await bg.send({ type: 'search', shop: 'najada', name: '  ' })).error, /Missing card name/);
  assert.match((await bg.send({ type: 'search', shop: 'najada', name: 42 })).error, /Missing card name/);
  assert.equal(bg.calls.length, 0);
});

test('a second search within the hour comes from the cache, with its original time', async () => {
  const bg = start();
  const first = await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' });
  await tick();
  assert.equal(first.ok, true);
  assert.equal(first.fromCache, undefined);
  assert.equal(first.offers.length, 1);
  assert.match(first.url, /najada\.games/);
  const second = await bg.send({ type: 'search', shop: 'najada', name: 'sol  ring' }); // same normalised name
  assert.equal(second.fromCache, true);
  assert.equal(second.cachedAt, first.cachedAt);
  assert.deepEqual(plain(second.offers), plain(first.offers));
  assert.equal(bg.calls.length, 1);
});

test('force skips the cache and refreshes it', async () => {
  const bg = start();
  await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' });
  await tick();
  const forced = await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring', force: true });
  assert.equal(forced.fromCache, undefined);
  assert.equal(bg.calls.length, 2);
});

test('an entry older than an hour is fetched again', async () => {
  const old = { offers: [], cachedAt: Date.now() - HOUR - 1000 };
  const bg = start({ 'cache:najada:sol ring': old });
  const res = await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' });
  assert.equal(res.fromCache, undefined);
  assert.equal(res.offers.length, 1);
  assert.equal(bg.calls.length, 1);
});

test('expired entries are removed at startup, fresh ones and settings are kept', async () => {
  const bg = start({
    'cache:najada:old': { offers: [], cachedAt: Date.now() - 2 * HOUR },
    'cache:najada:broken': { offers: [] },
    'cache:najada:fresh': { offers: [], cachedAt: Date.now() },
    prefs: { docked: true },
  });
  await tick();
  assert.deepEqual(Object.keys(bg.data).sort(), ['cache:najada:fresh', 'prefs']);
});

test('errors are passed on with the retry flag and are not cached', async () => {
  const bg = start({}, () => ({ status: 429, json: {} }));
  const res = await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' });
  await tick();
  assert.equal(res.ok, false);
  assert.equal(res.retry, true);
  assert.deepEqual(Object.keys(bg.data), []);
});

// ---------- carts ----------

const UID = '11111111-2222-3333-4444-555555555555';
const insertOk = (url, init) => {
  const b = JSON.parse(init.body);
  return { json: { status: 'OK', basketRecord: { itemList: [{ productUid: b.productUid, quantity: b.quantity, unitPrice: 10 }] } } };
};

test('fillCart: rejects other extensions\' items, unknown shops and bad items without calling a shop', async () => {
  const bg = start({}, insertOk);
  assert.match((await bg.send({ type: 'fillCart', shop: 'nope', items: [] })).error, /Unknown shop/);
  assert.match((await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [] })).error, /Nothing to add/);
  assert.match((await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p', qty: 0 }] })).error, /Nothing to add/);
  assert.equal(await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p', qty: 1 }] }, { id: 'other' }), undefined);
  assert.equal(bg.calls.length, 0);
});

test('fillCart: Černý rytíř uses the basket last seen on the shop\'s site, or a new one it asks the page to adopt', async () => {
  const bg = start({ crBasket: { uid: UID } }, insertOk);
  const res = await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p1', qty: 2 }] });
  assert.equal(res.ok, true);
  assert.equal(res.cartUrl, 'https://cernyrytir.cz/basket');
  assert.equal(JSON.parse(bg.calls[0].init.body).basketUid, UID);
  assert.equal(bg.data.crPending.uid, UID);

  const fresh = start({}, insertOk);
  await fresh.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p1', qty: 1 }] });
  const used = JSON.parse(fresh.calls[0].init.body).basketUid;
  assert.match(used, /^[0-9a-f-]{36}$/);
  assert.equal(fresh.data.crPending.uid, used);
});

test('crBasketSync: remembers the page\'s basket, hands out a pending one once, ignores stale ones', async () => {
  const bg = start({ crPending: { uid: UID, at: Date.now() } });
  const other = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  // page has another basket: told to switch
  assert.deepEqual(plain(await bg.send({ type: 'crBasketSync', uid: other })), { uid: UID });
  assert.equal(bg.data.crBasket.uid, other);
  // page now has ours: pending is consumed, nothing to do
  assert.deepEqual(plain(await bg.send({ type: 'crBasketSync', uid: UID })), { uid: null });
  assert.equal(bg.data.crPending, undefined);

  const stale = start({ crPending: { uid: UID, at: Date.now() - 11 * 60 * 1000 } });
  assert.deepEqual(plain(await stale.send({ type: 'crBasketSync', uid: other })), { uid: null });
  assert.equal(stale.data.crPending, undefined);
  assert.deepEqual(plain(await stale.send({ type: 'crBasketSync', uid: 'not a uuid' })), { uid: null });
  assert.equal(stale.data.crBasket.uid, other);
});

test('fillCart: Najáda goes through its own adapter', async () => {
  const bg = start({}, (url, init) => init.method === 'POST'
    ? { status: 201, json: { items: [{ article: { id: 'a1' }, count: 1, effective_unit_price_czk: '9' }] } }
    : { json: { items: [] } });
  const res = await bg.send({ type: 'fillCart', shop: 'najada', items: [{ id: 'a1', qty: 1 }] });
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.results), [{ id: 'a1', qty: 1, added: 1, priceCzk: 9 }]);
  assert.match(res.cartUrl, /najada\.games/);
});
