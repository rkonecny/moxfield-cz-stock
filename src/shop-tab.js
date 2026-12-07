/* Runs on the shops' sites (extension side). When the extension opened this tab to fill the cart, it asks the
 * background script for the job, hands it to src/shop-page.js (the page's own world, which uses the shop's
 * own cart code) and reports the results back. In any other shop tab it does nothing.
 *
 * The page may reload itself while it starts; every load asks again, and the copies go in only after the page
 * said it is ready and the background script granted the job (once per job), so they are never added twice. */
'use strict';

(function () {
  const SHOP = /(^|\.)cernyrytir\.cz$/.test(location.hostname) ? 'cernyrytir' : 'najada';
  const send = (msg) => window.postMessage({ source: 'mcz-shop-tab', ...msg }, location.origin);

  (async () => {
    if (window.top !== window) return;
    let job;
    try { job = await browser.runtime.sendMessage({ type: 'fillJobGet' }); } catch (e) { return; }
    if (!job || !Array.isArray(job.items)) return;
    const id = Math.random().toString(36).slice(2);
    window.addEventListener('message', async (ev) => {
      const d = ev.data;
      if (ev.source !== window || !d || d.source !== 'mcz-shop-page' || d.id !== id) return;
      if (d.kind === 'ready') {
        let ok = false;
        try { ok = (await browser.runtime.sendMessage({ type: 'fillJobStart' })) === true; } catch (e) { /* no answer: don't add */ }
        send({ kind: 'go', id, ok });
      } else if (d.kind === 'done') {
        const res = Array.isArray(d.results) ? { results: d.results } : { error: String(d.error || 'failed') };
        browser.runtime.sendMessage({ type: 'fillJobDone', ...res }).catch(() => {});
      }
    });
    send({ kind: 'fill', id, shop: SHOP, items: job.items });
  })();
})();
