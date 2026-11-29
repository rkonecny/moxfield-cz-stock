/* Background script: does all shop requests for the content script (content scripts are bound by CORS),
 * with a 1-hour cache in storage.local so reopening a deck is instant, and fills the shops' carts. */
'use strict';

const SHOPS = { cernyrytir, najada };
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_PREFIX = 'cache:';

const cacheKey = (shop, name) => CACHE_PREFIX + shop + ':' + norm(name);

async function cacheGet(key) {
  const got = await browser.storage.local.get(key);
  const hit = got[key];
  return hit && Date.now() - hit.cachedAt < CACHE_TTL_MS ? hit : null;
}

// Drop expired entries (on startup) so storage doesn't grow forever.
async function cachePrune() {
  const all = await browser.storage.local.get(null);
  const old = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX) && !(Date.now() - all[k].cachedAt < CACHE_TTL_MS));
  if (old.length) await browser.storage.local.remove(old);
}
cachePrune().catch(() => {});

// ---------- carts ----------

// Černý rytíř keeps the anonymous basket's id in the localStorage of cernyrytir.cz. src/cr-basket.js (running
// there) tells us the id it sees; we add to that basket, or to a new one that the page is told to adopt
// (`crPending`) the next time cernyrytir.cz opens.
const CR_BASKET_KEY = 'crBasket';   // { uid } as last seen on cernyrytir.cz
const CR_PENDING_KEY = 'crPending'; // { uid, at } the basket cernyrytir.cz should switch to
const CR_PENDING_TTL_MS = 10 * 60 * 1000;

async function crBasketSync(seen) {
  const got = await browser.storage.local.get([CR_PENDING_KEY]);
  const pending = got[CR_PENDING_KEY];
  const fresh = pending && Date.now() - pending.at < CR_PENDING_TTL_MS ? pending : null;
  if (typeof seen === 'string' && /^[0-9a-f-]{36}$/.test(seen)) await browser.storage.local.set({ [CR_BASKET_KEY]: { uid: seen } });
  if (fresh && fresh.uid === seen) await browser.storage.local.remove(CR_PENDING_KEY);
  else if (pending && !fresh) await browser.storage.local.remove(CR_PENDING_KEY);
  return { uid: fresh && fresh.uid !== seen ? fresh.uid : null };
}

async function fillCart(shopId, items) {
  const shop = SHOPS[shopId];
  const ok = Array.isArray(items) && items.length > 0 && items.every((it) =>
    it && typeof it.id === 'string' && it.id && Number.isInteger(it.qty) && it.qty > 0);
  if (!ok) return { ok: false, error: 'Nothing to add' };
  let uid;
  if (shopId === 'cernyrytir') {
    const got = await browser.storage.local.get(CR_BASKET_KEY);
    uid = (got[CR_BASKET_KEY] && got[CR_BASKET_KEY].uid) || crypto.randomUUID();
    await browser.storage.local.set({ [CR_PENDING_KEY]: { uid, at: Date.now() } });
  }
  try {
    return { ok: true, results: await shop.addToCart(items, uid), cartUrl: shop.cartUrl };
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
      browser.storage.local.set({ [key]: { offers, cachedAt } }).catch(() => {});
      return { ok: true, offers, url: shop.searchUrl(msg.name), cachedAt };
    } catch (e) {
      return { ok: false, error: String(e.message || e), retry: !!e.retry };
    }
  }
  if (msg && msg.type === 'crBasketSync') return crBasketSync(msg.uid).catch(() => ({ uid: null }));
  if (msg && msg.type === 'fillCart') {
    if (!Object.hasOwn(SHOPS, msg.shop) || typeof SHOPS[msg.shop].addToCart !== 'function') {
      return { ok: false, error: 'Unknown shop ' + msg.shop };
    }
    return fillCart(msg.shop, msg.items);
  }
  return undefined;
});
