/* Background script: message checks and the 1-hour cache, with a fake browser.storage and fetch. */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain, fakeFetch } = require('./helpers');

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
    { fetch: f.fetch, browser: fb.browser });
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
