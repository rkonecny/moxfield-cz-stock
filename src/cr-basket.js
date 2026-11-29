/* Runs on cernyrytir.cz: adds copies to the basket this page uses (see crFill in background.js).
 * The shop keeps its anonymous basket id in localStorage and in the page's memory, so the one safe way to fill
 * "your" basket is to ask the page's own id and insert into that, from here (same origin as the shop's API
 * allows). Two ways in: an open tab gets a `crRun` message; a tab opened by the extension fetches the job. */
'use strict';

(function () {
  const KEY = 'standard_basket_uuid';
  const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const read = () => { try { return localStorage.getItem(KEY); } catch (e) { return null; } };

  // The page makes its basket id a moment after loading when it has none yet.
  async function pageBasket() {
    for (let i = 0; i < 100; i++) {
      const uid = read();
      if (UID.test(uid || '')) return uid;
      await sleep(150);
    }
    const uid = crypto.randomUUID(); // the page never made one: start the basket ourselves
    try { localStorage.setItem(KEY, uid); } catch (e) { /* storage blocked: the basket won't show up in the page */ }
    return uid;
  }

  const run = async (items) => cernyrytir.addToCart(items, await pageBasket());

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'crRun' || !Array.isArray(msg.items)) return undefined;
    return run(msg.items).then((results) => ({ results }));
  });

  (async () => {
    let job;
    try { job = await browser.runtime.sendMessage({ type: 'crJobGet' }); } catch (e) { return; }
    if (!job || !Array.isArray(job.items)) return;
    const results = await run(job.items);
    browser.runtime.sendMessage({ type: 'crJobDone', results }).catch(() => {});
  })();
})();
