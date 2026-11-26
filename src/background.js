/* Background script: does all shop requests for the content script (content scripts are bound by CORS),
 * with a 1-hour cache in storage.local so reopening a deck is instant. */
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
  return undefined;
});
