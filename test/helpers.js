/* Test helpers: load extension source files the way Firefox does (plain scripts sharing one global
 * scope) into a Node vm context with stubbed fetch/browser, so nothing touches the network. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

// load(['src/match.js', ...], { fetch, browser }) -> get('name') returns a global of those scripts
// (function, const or class alike).
function load(files, globals = {}) {
  const ctx = vm.createContext({ console, URL, URLSearchParams, setTimeout, clearTimeout, ...globals });
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return (name) => vm.runInContext(name, ctx);
}

// Values made inside the vm have its own Array/Object prototypes, which deepStrictEqual rejects:
// compare plain copies instead. Maps become plain objects.
function plain(x) {
  const isMap = (v) => Object.prototype.toString.call(v) === '[object Map]'; // works across realms
  return JSON.parse(JSON.stringify(x, (k, v) => (isMap(v) ? Object.fromEntries(v) : v)));
}

// A fetch stub: handler(url, init) returns { status?, json } (or throws); every call is recorded.
function fakeFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const r = await handler(String(url), init);
    const status = r.status || 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => r.json,
      text: async () => (typeof r.json === 'string' ? r.json : JSON.stringify(r.json || '')),
    };
  };
  return { fetch, calls };
}

module.exports = { load, plain, fakeFetch };
