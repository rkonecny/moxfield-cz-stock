/* Runs on cernyrytir.cz: keeps the shop's page and the extension on the same anonymous basket.
 * The shop stores its basket id in localStorage; we report it, and when the extension has just filled another
 * basket (see fillCart in background.js) we switch the page to that one. */
'use strict';

(function () {
  const KEY = 'standard_basket_uuid';
  const RELOADED = 'mcz_basket_reloaded';

  const read = () => { try { return localStorage.getItem(KEY); } catch (e) { return null; } };

  async function sync() {
    const seen = read();
    let res;
    try { res = await browser.runtime.sendMessage({ type: 'crBasketSync', uid: seen }); } catch (e) { return; }
    if (!res || !res.uid || res.uid === seen) return;
    try {
      localStorage.setItem(KEY, res.uid);
      // The page may have read the old id already: load it again once with the new one.
      if (!sessionStorage.getItem(RELOADED)) {
        sessionStorage.setItem(RELOADED, '1');
        location.reload();
      }
    } catch (e) { /* storage blocked: nothing to do */ }
  }

  sync();
  // The page creates its basket id a moment after loading when it has none yet: report that one too.
  window.addEventListener('load', () => setTimeout(sync, 3000));
})();
