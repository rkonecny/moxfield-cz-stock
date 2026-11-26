/* Background script: does all shop requests for the content script (content scripts are bound by CORS). */
'use strict';

const SHOPS = { cernyrytir, najada };

browser.runtime.onMessage.addListener(async (msg) => {
  if (msg && msg.type === 'search') {
    const shop = SHOPS[msg.shop];
    if (!shop) return { ok: false, error: 'Unknown shop ' + msg.shop };
    try {
      return { ok: true, offers: await shop.search(msg.name), url: shop.searchUrl(msg.name) };
    } catch (e) {
      return { ok: false, error: String(e.message || e), retry: !!e.retry };
    }
  }
  return undefined;
});
