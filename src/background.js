/* Background script: does all shop requests for the content script (content scripts are bound by CORS),
 * with a 1-hour cache in storage.local so reopening a deck is instant, and fills the shops' carts. */
'use strict';

const SHOPS = { cernyrytir, najada };
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_PREFIX = 'cache:';
// Bump when the offer shape changes: older entries are ignored (v2 added the shop item ids carts need).
const CACHE_VERSION = 2;

const cacheKey = (shop, name) => CACHE_PREFIX + shop + ':' + norm(name);

async function cacheGet(key) {
  const got = await browser.storage.local.get(key);
  const hit = got[key];
  return hit && hit.v === CACHE_VERSION && Date.now() - hit.cachedAt < CACHE_TTL_MS ? hit : null;
}

// Drop expired entries (on startup) so storage doesn't grow forever.
async function cachePrune() {
  const all = await browser.storage.local.get(null);
  const old = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX) && !(all[k].v === CACHE_VERSION && Date.now() - all[k].cachedAt < CACHE_TTL_MS));
  if (old.length) await browser.storage.local.remove(old);
}
cachePrune().catch(() => {});

// ---------- carts ----------

// Černý rytíř keeps the anonymous basket's id inside its own page (localStorage + memory), so the extension
// can't pick the basket from here: src/cr-basket.js, running on cernyrytir.cz, adds the copies to whatever
// basket that page uses. An open cernyrytir.cz tab does it; otherwise a background tab is opened for it.
const CR_JOB_KEY = 'crJob';          // { items, at }: what a freshly opened shop tab should add
const CR_JOB_TTL_MS = 60 * 1000;
const CR_JOB_TIMEOUT_MS = 45 * 1000;
let crWaiter = null;                 // resolves when the shop tab reports back

async function crFill(items) {
  const shop = SHOPS.cernyrytir;
  for (const t of await browser.tabs.query({ url: 'https://cernyrytir.cz/*' }).catch(() => [])) {
    try {
      const res = await browser.tabs.sendMessage(t.id, { type: 'crRun', items });
      if (res && Array.isArray(res.results)) return { ok: true, results: res.results, cartUrl: shop.cartUrl };
    } catch (e) { /* no content script in that tab (e.g. opened before an update): try the next */ }
  }
  const reported = new Promise((resolve) => { crWaiter = resolve; });
  await browser.storage.local.set({ [CR_JOB_KEY]: { items, at: Date.now() } });
  let tab = null;
  try {
    tab = await browser.tabs.create({ url: shop.cartUrl, active: false });
    const res = await Promise.race([reported, new Promise((r) => setTimeout(() => r(null), CR_JOB_TIMEOUT_MS))]);
    if (!res) return { ok: false, error: 'The Černý rytíř page did not answer in time' };
    return { ok: true, results: res.results, cartUrl: shop.cartUrl };
  } finally {
    crWaiter = null;
    await browser.storage.local.remove(CR_JOB_KEY).catch(() => {});
    if (tab) browser.tabs.remove(tab.id).catch(() => {});
  }
}

// The tab we opened asks for its job when its page loads. The shop's page may navigate a few times first
// (each load starts the content script again), so the tab keeps getting the job until it reports back;
// only the top frame of one tab ever gets it, so the copies are never added twice.
async function crJobGet(sender) {
  if (!sender || !sender.tab || sender.frameId !== 0) return { items: null };
  const got = await browser.storage.local.get(CR_JOB_KEY);
  const job = got[CR_JOB_KEY];
  if (!job || !(Date.now() - job.at < CR_JOB_TTL_MS)) return { items: null };
  if (job.tabId == null) await browser.storage.local.set({ [CR_JOB_KEY]: { ...job, tabId: sender.tab.id } });
  else if (job.tabId !== sender.tab.id) return { items: null };
  return { items: job.items };
}

async function fillCart(shopId, items) {
  const shop = SHOPS[shopId];
  const ok = Array.isArray(items) && items.length > 0 && items.every((it) =>
    it && typeof it.id === 'string' && it.id && Number.isInteger(it.qty) && it.qty > 0);
  if (!ok) return { ok: false, error: 'Nothing to add' };
  try {
    if (shopId === 'cernyrytir') return await crFill(items);
    return { ok: true, results: await shop.addToCart(items), cartUrl: shop.cartUrl };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

browser.runtime.onMessage.addListener(async (msg, sender) => {
  if (sender.id !== browser.runtime.id) return undefined;
  if (msg && msg.type === 'search') {
    if (!Object.hasOwn(SHOPS, msg.shop)) return { ok: false, error: 'Unknown shop ' + msg.shop };
    if (typeof msg.name !== 'string' || !msg.name.trim()) return { ok: false, error: 'Missing card name' };
    const shop = SHOPS[msg.shop];
    const key = cacheKey(msg.shop, msg.name);
    if (!msg.force) {
      const hit = await cacheGet(key).catch(() => null);
      if (hit) return { ok: true, offers: hit.offers, url: shop.searchUrl(msg.name), cachedAt: hit.cachedAt, fromCache: true };
    }
    try {
      const offers = await shop.search(msg.name);
      const cachedAt = Date.now();
      browser.storage.local.set({ [key]: { offers, cachedAt, v: CACHE_VERSION } }).catch(() => {});
      return { ok: true, offers, url: shop.searchUrl(msg.name), cachedAt };
    } catch (e) {
      return { ok: false, error: String(e.message || e), retry: !!e.retry };
    }
  }
  if (msg && msg.type === 'crJobGet') return crJobGet(sender).catch(() => ({ items: null }));
  if (msg && msg.type === 'crJobDone') {
    if (crWaiter && Array.isArray(msg.results)) crWaiter({ results: msg.results });
    return undefined;
  }
  if (msg && msg.type === 'fillCart') {
    if (!Object.hasOwn(SHOPS, msg.shop) || typeof SHOPS[msg.shop].addToCart !== 'function') {
      return { ok: false, error: 'Unknown shop ' + msg.shop };
    }
    return fillCart(msg.shop, msg.items);
  }
  return undefined;
});
