/* Background script: does all shop requests for the content script (content scripts are bound by CORS),
 * with a 1-hour cache in storage.local so reopening a deck is instant, and has the shops' carts filled from shop tabs. */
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

// The carts are filled from a shop tab the extension opens next to the deck: src/shop-tab.js (extension side)
// and src/shop-page.js (the page's own world) add the copies with the shop's own cart code, so a logged-in
// customer's cart (which follows a token only the page has) and the page's basket are the ones filled,
// and the tab then shows the filled cart. The tab stays open for the user to check out.
const FILL_TIMEOUT_MS = 60 * 1000;
const fillJobs = new Map();          // tabId -> { items, started, resolve }
const opening = new Set();           // tabs being opened: their jobs aren't registered until tabs.create answers

async function tabFill(shopId, items, from) {
  const shop = SHOPS[shopId];
  // The scripts that fill the cart run only where Firefox lets the extension in. A site permission added in an
  // update (www.najada.games) is not granted by itself: without it the tab would just sit there.
  const host = new URL(shop.cartUrl).hostname;
  if (browser.permissions && !(await browser.permissions.contains({ origins: [`https://${host}/*`] }).catch(() => true))) {
    return { ok: false, needsAccess: true, error: `Firefox has not allowed the extension on ${host} yet` };
  }
  let resolve;
  const reported = new Promise((r) => { resolve = r; });
  let tab;
  const open = (async () => {
    const opts = { url: shop.cartUrl, active: false };
    if (from && from.tab) { opts.openerTabId = from.tab.id; opts.index = from.tab.index + 1; }
    tab = await browser.tabs.create(opts);
    fillJobs.set(tab.id, { items, started: false, resolve });
  })();
  const settled = open.catch(() => {});
  opening.add(settled);
  try { await open; } finally { opening.delete(settled); }
  try {
    const res = await Promise.race([reported, new Promise((r) => setTimeout(() => r(null), FILL_TIMEOUT_MS))]);
    if (!res) return { ok: false, error: `The ${shop.label} tab did not answer in time (look at that tab)`, tabId: tab.id };
    if (res.error) return { ok: false, error: `${shop.label}: ${res.error}`, tabId: tab.id };
    return { ok: true, results: res.results, cartUrl: shop.cartUrl, tabId: tab.id };
  } finally {
    fillJobs.delete(tab.id);
  }
}

// Only the top frame of the tab opened for a job gets it.
async function fillJob(sender) {
  if (!sender || !sender.tab || sender.frameId !== 0) return null;
  await Promise.all([...opening]);
  return fillJobs.get(sender.tab.id) || null;
}

// The page that asks Firefox for the missing shop sites (src/grant.html): opened after an install or update
// that lacks one, and from "Allow access" in the Buy dialog.
const GRANT_PAGE = 'src/grant.html';
async function missingAccess() {
  const out = [];
  for (const o of browser.runtime.getManifest().host_permissions || []) {
    if (!(await browser.permissions.contains({ origins: [o] }))) out.push(o);
  }
  return out;
}
const openGrantPage = () => browser.tabs.create({ url: browser.runtime.getURL(GRANT_PAGE) });
if (browser.runtime.onInstalled) {
  browser.runtime.onInstalled.addListener(async () => {
    try { if ((await missingAccess()).length) await openGrantPage(); } catch (e) { /* asked again from the Buy dialog */ }
  });
}

async function fillCart(shopId, items, from) {
  const ok = Array.isArray(items) && items.length > 0 && items.every((it) =>
    it && typeof it.id === 'string' && it.id && Number.isInteger(it.qty) && it.qty > 0);
  if (!ok) return { ok: false, error: 'Nothing to add' };
  try {
    return await tabFill(shopId, items.map((it) => ({ id: it.id, qty: it.qty })), from);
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
  if (msg && msg.type === 'fillJobGet') {
    const job = await fillJob(sender);
    return { items: job && !job.started ? job.items : null };
  }
  if (msg && msg.type === 'fillJobStart') { // the page is ready: the copies go in now, once
    const job = await fillJob(sender);
    if (!job || job.started) return false;
    job.started = true;
    return true;
  }
  if (msg && msg.type === 'fillJobDone') {
    const job = await fillJob(sender);
    if (job && job.started) job.resolve(Array.isArray(msg.results) ? { results: msg.results } : { error: String(msg.error || 'failed') });
    return undefined;
  }
  if (msg && msg.type === 'fillCart') {
    if (!Object.hasOwn(SHOPS, msg.shop)) return { ok: false, error: 'Unknown shop ' + msg.shop };
    return fillCart(msg.shop, msg.items, sender);
  }
  if (msg && msg.type === 'grantAccess') {
    try { await openGrantPage(); return true; } catch (e) { return false; }
  }
  if (msg && msg.type === 'showTab') { // "Show cart" in the result: bring the filled shop tab forward
    if (!Number.isInteger(msg.tabId)) return false;
    try { await browser.tabs.update(msg.tabId, { active: true }); return true; } catch (e) { return false; }
  }
  return undefined;
});
