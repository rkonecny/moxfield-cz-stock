/* src/shop-page.js: adding to the cart through the shops' own front-end stores (fake stores here). */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load, plain } = require('./helpers');

const fill = () => load(['src/shop-page.js'])('mczShopFill');

test('Černý rytíř: each item goes through the basket store, with the quantity and price the shop gives', async () => {
  const calls = [];
  const store = { insertBasketItem: async (lang, mode, uid, qty, sort) => {
    calls.push([lang, mode, uid, qty, sort]);
    if (uid === 'gone') return undefined; // the store shows its own error and answers nothing
    if (uid === 'boom') throw new Error('HTTP 500');
    const n = uid === 'low' ? 1 : qty;
    return { status: 'OK', basketItemOperationResult: { actualQuantity: n },
      basketRecord: { itemList: [{ productUid: 'other', quantity: 3, unitPrice: 1 }, { productUid: uid, quantity: n, unitPrice: 40 }] } };
  } };
  const out = await fill().crAdd(store, [{ id: 'ok', qty: 2 }, { id: 'low', qty: 3 }, { id: 'gone', qty: 1 }, { id: 'boom', qty: 1 }]);
  assert.deepEqual(plain(out.slice(0, 2)), [
    { id: 'ok', qty: 2, added: 2, priceCzk: 40 },
    { id: 'low', qty: 3, added: 1, priceCzk: 40 },
  ]);
  assert.equal(out[2].added, 0);
  assert.match(out[2].error, /refused/);
  assert.equal(out[3].added, 0);
  assert.match(out[3].error, /HTTP 500/);
  assert.deepEqual(plain(calls[0]), ['CZ', 'STANDARD', 'ok', 2, 'INSERTED_AT']);
});

test('Najáda: one bulk add through the cart store, then the page\'s cart is refreshed', async () => {
  const calls = [];
  const store = { dispatch: async (action, arg) => {
    calls.push([action, arg]);
    if (action === 'cart/refreshCart') return undefined;
    return [
      { article: { id: 'a1' }, count: 2, effective_unit_price_czk: '30.00' },
      { article: { id: 'a2' }, count: 1, effective_unit_price_czk: '99.00' },
    ];
  } };
  const out = await fill().najadaAdd(store, [{ id: 'a1', qty: 2 }, { id: 'a2', qty: 1 }]);
  assert.deepEqual(plain(out), [
    { id: 'a1', qty: 2, added: 2, priceCzk: 30 },
    { id: 'a2', qty: 1, added: 1, priceCzk: 99 },
  ]);
  assert.deepEqual(plain(calls.map((c) => c[0])), ['cart/insertItemToCartBulk', 'cart/refreshCart']);
  assert.deepEqual(plain(calls[0][1]), { articles: [{ id: 'a1', count: 2 }, { id: 'a2', count: 1 }] });
});

test('Najáda: when the bulk add is refused, items are added one by one to find the bad one', async () => {
  let bulkCalls = 0;
  const store = { dispatch: async (action, arg) => {
    if (action === 'cart/refreshCart') return undefined;
    bulkCalls++;
    const list = arg.articles;
    if (list.length > 1 || list[0].id === 'gone') throw new Error('Request failed with status code 400');
    return { items: [{ article: { id: list[0].id }, count: list[0].count, effective_unit_price_czk: '5' }] };
  } };
  const out = plain(await fill().najadaAdd(store, [{ id: 'ok', qty: 1 }, { id: 'gone', qty: 1 }]));
  assert.deepEqual(out[0], { id: 'ok', qty: 1, added: 1, priceCzk: 5 });
  assert.equal(out[1].added, 0);
  assert.match(out[1].error, /400/);
  assert.equal(bulkCalls, 3);
});

test('Najáda: an answer without cart lines is read from the page\'s refreshed cart', async () => {
  const store = { state: { cart: { cart: { items: [] } } }, dispatch: async (action) => {
    if (action === 'cart/refreshCart') { store.state.cart.cart = { items: [{ article: { id: 'a1' }, count: 1, effective_unit_price_czk: '12' }] }; return undefined; }
    return {};
  } };
  assert.deepEqual(plain(await fill().najadaAdd(store, [{ id: 'a1', qty: 1 }])), [{ id: 'a1', qty: 1, added: 1, priceCzk: 12 }]);
});
