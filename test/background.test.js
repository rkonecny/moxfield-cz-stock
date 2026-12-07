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
  const tabs = { created: [], removed: [], updated: [] };
  return {
    data, tabs,
    send: (msg, sender = { id: EXT_ID }) => listener(msg, sender),
    browser: {
      runtime: { id: EXT_ID, onMessage: { addListener: (fn) => { listener = fn; } } },
      tabs: {
        create: async (opts) => { tabs.created.push(opts); return { id: 7 }; },
        remove: async (id) => { tabs.removed.push(id); },
        update: async (id, props) => { tabs.updated.push([id, props]); return { id }; },
      },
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
    'cache:najada:fresh': { offers: [], cachedAt: Date.now(), v: 2 },
    'cache:najada:noversion': { offers: [], cachedAt: Date.now() }, // from before item ids: dropped too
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
test('cached offers from before item ids existed are ignored and fetched again', async () => {
  const bg = start({ 'cache:najada:sol ring': { offers: [{ shop: 'najada', priceCzk: 1, available: 1 }], cachedAt: Date.now() } });
  const res = await bg.send({ type: 'search', shop: 'najada', name: 'Sol Ring' });
  assert.equal(res.fromCache, undefined);
  assert.equal(bg.calls.length, 1);
  await tick();
  assert.equal(bg.data['cache:najada:sol ring'].v, 2);
});

test('fillCart: rejects other extensions\' items, unknown shops and bad items without opening a tab', async () => {
  const bg = start();
  assert.match((await bg.send({ type: 'fillCart', shop: 'nope', items: [] })).error, /Unknown shop/);
  assert.match((await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [] })).error, /Nothing to add/);
  assert.match((await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p', qty: 0 }] })).error, /Nothing to add/);
  assert.equal(await bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p', qty: 1 }] }, { id: 'other' }), undefined);
  assert.equal(bg.tabs.created.length, 0);
  assert.equal(bg.calls.length, 0);
});

const deckTab = { id: EXT_ID, tab: { id: 2, index: 4 }, frameId: 0 };
const from = (tab, frameId = 0) => ({ id: EXT_ID, tab: { id: tab }, frameId });

test('fillCart: opens the shop next to the deck, the tab takes the job once and reports back; the tab stays open', async () => {
  const bg = start();
  const pending = bg.send({ type: 'fillCart', shop: 'cernyrytir', items: [{ id: 'p1', qty: 1, priceCzk: 5 }] }, deckTab);
  await tick(); await tick();
  assert.deepEqual(plain(bg.tabs.created), [{ url: 'https://cernyrytir.cz/basket', active: false, openerTabId: 2, index: 5 }]);
  assert.deepEqual(plain(await bg.send({ type: 'fillJobGet' }, from(7, 3))), { items: null }); // an iframe never gets it
  assert.deepEqual(plain(await bg.send({ type: 'fillJobGet' }, from(9))), { items: null });    // nor another tab
  assert.deepEqual(plain(await bg.send({ type: 'fillJobGet' }, from(7))), { items: [{ id: 'p1', qty: 1 }] });
  // the page reloaded itself before adding: it asks again and still gets the job
  assert.deepEqual(plain(await bg.send({ type: 'fillJobGet' }, from(7))), { items: [{ id: 'p1', qty: 1 }] });
  assert.equal(await bg.send({ type: 'fillJobStart' }, from(9)), false);
  assert.equal(await bg.send({ type: 'fillJobStart' }, from(7)), true);
  // once the copies are going in, no reload or second load runs the job again
  assert.equal(await bg.send({ type: 'fillJobStart' }, from(7)), false);
  assert.deepEqual(plain(await bg.send({ type: 'fillJobGet' }, from(7))), { items: null });
  await bg.send({ type: 'fillJobDone', results: [{ id: 'p1', qty: 1, added: 1, priceCzk: 10 }] }, from(9)); // ignored
  await bg.send({ type: 'fillJobDone', results: [{ id: 'p1', qty: 1, added: 1, priceCzk: 10 }] }, from(7));
  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(res.tabId, 7);
  assert.equal(res.cartUrl, 'https://cernyrytir.cz/basket');
  assert.deepEqual(plain(res.results), [{ id: 'p1', qty: 1, added: 1, priceCzk: 10 }]);
  assert.deepEqual(plain(bg.tabs.removed), []);
  assert.equal(bg.calls.length, 0); // the background itself sends nothing to the shop
});

test('fillCart: a page that fails reports the error, with the tab to look at', async () => {
  const bg = start();
  const pending = bg.send({ type: 'fillCart', shop: 'najada', items: [{ id: 'a1', qty: 1 }] }, deckTab);
  await tick(); await tick();
  assert.match(bg.tabs.created[0].url, /^https:\/\/www\.najada\.games\//);
  assert.equal(await bg.send({ type: 'fillJobStart' }, from(7)), true);
  await bg.send({ type: 'fillJobDone', error: 'the shop page did not start' }, from(7));
  const res = await pending;
  assert.equal(res.ok, false);
  assert.equal(res.tabId, 7);
  assert.match(res.error, /Najáda: the shop page did not start/);
});

test('showTab brings the shop tab forward', async () => {
  const bg = start();
  assert.equal(await bg.send({ type: 'showTab', tabId: 7 }), true);
  assert.equal(await bg.send({ type: 'showTab', tabId: 'x' }), false);
  assert.deepEqual(plain(bg.tabs.updated), [[7, { active: true }]]);
});

test('fillCart: without Firefox\'s permission for the shop\'s cart page, it says how to allow it and opens nothing', async () => {
  const bg = start();
  const asked = [];
  bg.browser.permissions = { contains: async (p) => { asked.push(p); return false; } };
  const res = await bg.send({ type: 'fillCart', shop: 'najada', items: [{ id: 'a1', qty: 1 }] }, deckTab);
  assert.equal(res.ok, false);
  assert.equal(res.needsAccess, true);
  assert.match(res.error, /not allowed the extension on www\.najada\.games/);
  assert.deepEqual(plain(asked), [{ origins: ['https://www.najada.games/*'] }]);
  assert.equal(bg.tabs.created.length, 0);
});

test('grantAccess opens the extension\'s page that asks Firefox for the shop sites', async () => {
  const bg = start();
  bg.browser.runtime.getURL = (p) => 'moz-extension://x/' + p;
  assert.equal(await bg.send({ type: 'grantAccess' }), true);
  assert.deepEqual(plain(bg.tabs.created), [{ url: 'moz-extension://x/src/grant.html' }]);
});
