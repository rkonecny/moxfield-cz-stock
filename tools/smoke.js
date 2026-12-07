#!/usr/bin/env node
/* Smoke test: headless Firefox + this extension (temporary add-on) on a public Moxfield deck, live shop data.
 *
 * Talks to Firefox over its built-in Marionette protocol with Node's own `net` module, so it needs no
 * Selenium, geckodriver or npm packages. Uses a throwaway Firefox profile, never your own.
 *   node tools/smoke.js [deck_url] [--screenshot out.png] [--show] [--rows] [--timeout 180] [--grant] [--fill]
 *   (or: npm run smoke -- [options])
 */
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');

const FIREFOX = process.env.FIREFOX || '/Applications/Firefox.app/Contents/MacOS/firefox';
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_DECK = 'https://moxfield.com/decks/YAC51MrA7kW1cXPsVAjTKw';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fmt = (x) => JSON.stringify(x);
const now = () => Date.now() / 1000;

// ---------- Firefox ----------

// A port nobody listens on right now, so a leftover Firefox can never answer instead of ours.
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function newProfile(port) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mcz-ff-'));
  fs.writeFileSync(path.join(profile, 'user.js'), [
    `user_pref("marionette.port", ${port});`,
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("app.update.auto", false);',
    // MCZ_FF_LOG=file: Firefox's console output (also the extension's console.log) goes to that file.
    ...(process.env.MCZ_FF_LOG ? ['user_pref("devtools.console.stdout.content", true);', 'user_pref("devtools.console.stdout.chrome", true);'] : []),
    '',
  ].join('\n'));
  return profile;
}

function launch(profile, headless) {
  const args = ['--marionette', '-no-remote', '-profile', profile];
  if (headless) args.push('--headless');
  const log = process.env.MCZ_FF_LOG ? fs.openSync(process.env.MCZ_FF_LOG, 'w') : 'ignore';
  // System access lets --grant read the extension's internal id and see Firefox's own permission prompt.
  const ff = spawn(FIREFOX, args, { stdio: ['ignore', log, log], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  ff.on('error', (e) => { ff.failed = `could not start ${FIREFOX} (${e.message}); set FIREFOX=/path/to/firefox`; });
  return ff;
}

// Firefox may restart itself (e.g. right after it updated), so the process we started is not a reliable
// handle: find "our" Firefox by its throwaway profile folder instead.
function running(profile) {
  return spawnSync('pgrep', ['-f', '--', '-profile ' + profile], { encoding: 'utf8' }).stdout.trim() !== '';
}

function stopSync(profile, ff) {
  if (ff && ff.exitCode === null) ff.kill();
  spawnSync('pkill', ['-f', '--', '-profile ' + profile]);
  for (let i = 0; i < 50 && running(profile); i++) spawnSync('sleep', ['0.2']);
  if (running(profile)) spawnSync('pkill', ['-9', '-f', '--', '-profile ' + profile]);
  fs.rmSync(profile, { recursive: true, force: true });
}

// ---------- Marionette (length-prefixed JSON over TCP: "<bytes>:<json>") ----------

class Marionette {
  static async connect(port, failed = () => null) {
    for (let i = 0; i < 100; i++) {
      if (failed()) throw new Error(failed());
      const sock = await new Promise((resolve) => {
        const s = net.createConnection({ host: '127.0.0.1', port });
        s.once('connect', () => resolve(s));
        s.once('error', () => resolve(null));
      });
      if (sock) {
        const m = new Marionette(sock);
        await m.handshake;
        return m;
      }
      await sleep(300);
    }
    throw Object.assign(new Error(`Firefox did not open Marionette port ${port}`), { connection: true });
  }

  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.id = 0;
    this.pending = new Map(); // id -> { resolve, reject, name, timer }
    let gotHandshake;
    this.handshake = new Promise((r) => { gotHandshake = r; });
    this.onHandshake = gotHandshake;
    sock.on('data', (chunk) => this.onData(chunk));
    const fail = (why) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(Object.assign(new Error(why), { connection: true }));
      }
      this.pending.clear();
    };
    sock.on('close', () => fail('Firefox closed the Marionette connection'));
    sock.on('error', (e) => fail('Marionette connection error: ' + e.message));
  }

  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const colon = this.buf.indexOf(0x3a); // ':'
      if (colon < 0) return;
      const n = parseInt(this.buf.subarray(0, colon).toString(), 10);
      if (this.buf.length < colon + 1 + n) return;
      const msg = JSON.parse(this.buf.subarray(colon + 1, colon + 1 + n).toString('utf8'));
      this.buf = this.buf.subarray(colon + 1 + n);
      if (this.onHandshake) { this.onHandshake(msg); this.onHandshake = null; continue; }
      // [1, id, error, result]
      const p = Array.isArray(msg) && msg[0] === 1 && this.pending.get(msg[1]);
      if (!p) continue;
      this.pending.delete(msg[1]);
      clearTimeout(p.timer);
      if (msg[2]) p.reject(new Error(`${p.name}: ${msg[2].message || JSON.stringify(msg[2])}`));
      else p.resolve(msg[3]);
    }
  }

  cmd(name, params = {}, timeoutMs = 180000) {
    const id = ++this.id;
    const data = Buffer.from(JSON.stringify([0, id, name, params]), 'utf8');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${name}: no answer from Firefox in ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, name, timer });
      this.sock.write(Buffer.concat([Buffer.from(data.length + ':'), data]));
    });
  }

  async js(script, ...args) {
    const r = await this.cmd('WebDriver:ExecuteScript', { script, args });
    return r && r.value;
  }

  close() {
    this.sock.destroy();
  }
}

// Connect, load the extension, open url. Retries if Firefox restarts itself on the way.
async function startSession(port, profile, ff, url, attempts = 3) {
  for (let attempt = 0; ; attempt++) {
    let m;
    try {
      m = await Marionette.connect(port, () => ff.failed);
      await m.cmd('WebDriver:NewSession', { capabilities: {} });
      const addon = (await m.cmd('Addon:Install', { path: ROOT, temporary: true })).value;
      await m.cmd('WebDriver:Navigate', { url });
      return { m, addon };
    } catch (e) {
      if (m) m.close();
      if (ff.failed) throw new Error(ff.failed);
      if (!e.connection || attempt === attempts - 1 || !running(profile)) {
        throw new Error(`Firefox went away while starting (${e.message})`);
      }
      await sleep(2000); // it is restarting: connect to the new process
    }
  }
}

// ---------- the test ----------

async function run(a, m) {
  const fails = [];
  const check = (cond, what) => {
    console.log((cond ? '  ok   ' : '  FAIL ') + what);
    if (!cond) fails.push(what);
  };

  // --grant: a fresh install has every shop site, so no access page opens by itself; with one site taken away,
  // the extension's access page lists it and its button asks Firefox (the prompt itself is Firefox's own UI).
  if (a.grant) {
    const handles = (r) => (r && r.value !== undefined ? r.value : r);
    check(handles(await m.cmd('WebDriver:GetWindowHandles')).length === 1, 'a fresh install with all sites opens no access page');
    await m.cmd('Marionette:SetContext', { value: 'chrome' });
    const uuids = JSON.parse(await m.js(`return Services.prefs.getStringPref('extensions.webextensions.uuids');`));
    await m.cmd('Marionette:SetContext', { value: 'content' });
    const page = `moz-extension://${uuids['{ea617dee-6864-402b-adb6-bbac1e845a96}']}/src/grant.html`;
    await m.cmd('WebDriver:Navigate', { url: page });
    await sleep(500);
    const all = await m.js(`return { sites: document.getElementById('sites').innerText, status: document.getElementById('status').innerText };`);
    console.log('  access page with every site allowed:', fmt(all));
    check(/Done/.test(all.status) && !all.sites.trim(), 'the access page says everything is allowed');
    const removed = (await m.cmd('WebDriver:ExecuteAsyncScript', { script: `const done = arguments[arguments.length - 1];
      (window.wrappedJSObject || window).browser.permissions.remove({ origins: ['https://www.najada.games/*'] }).then((r) => done(r), (e) => done(String(e)));`, args: [] })).value;
    console.log('  took www.najada.games away:', removed);
    await m.cmd('WebDriver:Navigate', { url: page });
    await sleep(500);
    const one = await m.js(`return { sites: document.getElementById('sites').innerText.trim(), button: !document.getElementById('allow').hidden };`);
    console.log('  access page now:', fmt(one));
    check(one.sites === 'www.najada.games' && one.button, 'the access page lists the missing site with its Allow button');
    const btn = (await m.cmd('WebDriver:FindElement', { using: 'css selector', value: '#allow' })).value;
    await m.cmd('WebDriver:ElementClick', { id: btn['element-6066-11e4-a52e-4f735466cecf'] || btn.ELEMENT || Object.values(btn)[0] });
    await sleep(1000);
    await m.cmd('Marionette:SetContext', { value: 'chrome' });
    const prompt = await m.js(`const n = document.querySelector('#addon-webext-permissions-notification, popupnotification[id*="webext-permissions"]');
      return n ? { id: n.id, text: n.textContent.replace(/\\s+/g, ' ').trim().slice(0, 200) } : null;`);
    await m.cmd('Marionette:SetContext', { value: 'content' });
    const after = await m.js(`return document.getElementById('status').innerText;`);
    console.log('  Firefox prompt:', fmt(prompt), '| page status:', fmt(after));
    check(prompt && !/did not|Error/i.test(after), 'clicking Allow access shows Firefox\'s own permission prompt');
    if (prompt) { // accept it, as the user would
      await m.cmd('Marionette:SetContext', { value: 'chrome' });
      await m.js(`document.getElementById('addon-webext-permissions-notification').button.click();`);
      await m.cmd('Marionette:SetContext', { value: 'content' });
      await sleep(1000);
      const granted = await m.js(`return document.getElementById('status').innerText;`);
      console.log('  after allowing:', fmt(granted));
      check(/Done/.test(granted), 'after Allow in Firefox\'s prompt the page says the carts can be filled');
    }
    console.log('RESULT:', fails.length ? `FAIL (${fails.length})` : 'OK');
    return fails.length ? 1 : 0;
  }

  const screenshot = async (suffix) => {
    if (!a.screenshot) return;
    const png = (await m.cmd('WebDriver:TakeScreenshot', { full: false })).value;
    const file = suffix ? a.screenshot.replace(/\.[^./]*$/, '') + suffix : a.screenshot;
    fs.writeFileSync(file, Buffer.from(png, 'base64'));
    console.log('screenshot:', file);
  };

  let button = null, seenFloating = false;
  for (let i = 0; i < 300; i++) {
    button = await m.js(`
      const h = document.getElementById('mcz-stock-btn');
      if (!h || !h.isConnected) return null;
      if (h.classList.contains('floating')) return 'floating';
      const b = h.shadowRoot.querySelector('.btn').getBoundingClientRect();
      const bar = h.parentElement.getBoundingClientRect();
      return {text: h.shadowRoot.querySelector('.btn').textContent, inBar: true,
              offCenterPx: Math.round(((b.top + b.bottom) - (bar.top + bar.bottom)) / 2)};`);
    if (button === 'floating') seenFloating = true;
    else if (button) break;
    await sleep(100);
  }
  console.log('button:', fmt(button));
  if (!button || typeof button !== 'object') throw new Error('button not shown in the deck bar');
  if (a.screenshot) {
    // Hide (not accept) Moxfield's consent dialog in this throwaway profile so the bar is visible.
    await m.js(`for (const e of document.querySelectorAll('body *')) {
                  if (/You control your privacy/.test(e.textContent) && e.children.length &&
                      getComputedStyle(e).position === 'fixed') e.style.display = 'none'; }`);
    await screenshot('-bar.png');
  }

  const panelJs = `
    const r = document.getElementById('mcz-stock-host').shadowRoot;
    const p = r.querySelector('.panel'), f = r.querySelector('footer'), b = r.querySelector('.body');
    const rows = [...r.querySelectorAll('tbody tr')].filter(tr => !tr.hidden)
      .map(tr => [...tr.cells].map(c => c.textContent));
    const footer = f ? f.innerText : '';
    return {hidden: !p || p.hidden, footer, body: b ? b.innerText.slice(0, 300) : '', rows,
            done: !!rows.length && !footer.startsWith('Checking') && !rows.some(r => r.includes('…'))};`;
  const panel = () => m.js(panelJs);

  const waitDone = async (started = false) => {
    const t0 = now(), end = t0 + a.timeout;
    let seenChecking = started;
    while (now() < end) {
      const st = await panel();
      seenChecking = seenChecking || st.footer.startsWith('Checking');
      if (st.done && seenChecking) return [st, now() - t0];
      if (!st.rows.length && st.body.includes('HTTP')) return [st, now() - t0];
      await sleep(200);
    }
    return [await panel(), now() - t0];
  };

  const clickMainButton = () => m.js("document.getElementById('mcz-stock-btn').shadowRoot.querySelector('.btn').click();");

  const clickText = async (selector, text) => {
    const ok = await m.js(`const [sel, text] = arguments;
      const e = [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll(sel)]
        .find(x => x.textContent.includes(text) || (x.getAttribute('aria-label') || '').includes(text));
      if (!e) return false; (e.querySelector('input') || e).click(); return true;`, selector, text);
    if (!ok) throw new Error(`no ${selector} with text ${fmt(text)}`);
  };

  const setFoil = (value) => m.js(`const s = document.getElementById('mcz-stock-host').shadowRoot.querySelector('select');
    s.value = arguments[0]; s.dispatchEvent(new Event('change'));`, value);

  const have = (st, shop) => {
    for (const line of st.footer.split('\n')) {
      if (line.startsWith(shop + ':')) return parseInt(line.split(':').slice(1).join(':').split('/')[0], 10);
    }
    return null;
  };
  const SHOP_NAMES = ['Černý rytíř', 'Najáda'];
  const totals = (st) => Object.fromEntries(SHOP_NAMES.map((sh) => [sh, have(st, sh)]));

  check(!seenFloating, 'button never showed up outside the purple bar while the page loaded');

  // src/page-hook.js caught Moxfield's own deck request: ask it the way content.js does.
  const hook = (await m.cmd('WebDriver:ExecuteAsyncScript', { script: `
    const done = arguments[arguments.length - 1];
    const id = location.pathname.split('/')[2];
    const t = setTimeout(() => done(null), 3000);
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (d && d.source === 'mcz-hook' && d.kind === 'deck' && d.id === id) {
        clearTimeout(t);
        const cards = Object.values(d.data.boards || {}).reduce((n, b) => n + Object.keys(b.cards || {}).length, 0);
        done({name: d.data.name, cards});
      }
    });
    window.postMessage({source: 'mcz-content', kind: 'ask', id}, location.origin);`, args: [] })).value;
  check(!!(hook && hook.cards), `page hook captured the deck from Moxfield's own request (${fmt(hook)})`);

  const settingsJs = `
    const r = document.getElementById('mcz-stock-host').shadowRoot;
    const g = [...r.querySelectorAll('header button')].find(b => b.getAttribute('aria-label').startsWith('Settings'));
    return {open: !r.querySelector('.settings').hidden, dot: g.classList.contains('changed'),
            label: g.getAttribute('aria-label')};`;

  // --fill: really add one card from each shop to its cart (the throwaway profile has its own anonymous carts),
  // then look at the carts the way the user would (the shops' own pages), then empty them again.
  async function fillTest() {
    const R = `const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');`;
    await clickText('footer button', 'Buy');
    await sleep(500);
    const kept = await m.js(R + `
      const rows = [...v.querySelectorAll('tbody tr')];
      const pick = (shop) => { const r = rows.find((x) => [...x.querySelectorAll('.copy')].some((c) => c.textContent.includes(shop))); return r && r.children[1].firstChild.textContent; };
      const names = [pick('Černý rytíř'), pick('Najáda')].filter(Boolean);
      for (let i = 0; i < 600; i++) {
        const tr = [...v.querySelectorAll('tbody tr')].find((x) => !names.includes(x.children[1].firstChild.textContent) && !x.querySelector('.step button:first-child').disabled);
        if (!tr) break;
        tr.querySelector('.step button:first-child').click();
      }
      return { names, footer: v.querySelector('footer').textContent };`);
    console.log('  kept:', fmt(kept));
    // Copies in a shop's cart are held back from other buyers for a while: never put more than 2 in.
    const copies = (kept.footer.match(/Total:\s*(\d+) copies/) || [])[1];
    if (copies !== '2') {
      check(false, `the plan to fill is exactly 2 copies (one per shop), found ${copies}: not filling`);
      console.log('RESULT: FAIL');
      return 1;
    }
    await clickText('.buy button', 'Add to shop carts');
    const tFill = now();
    let text = '';
    for (let i = 0; i < 200; i++) {
      await sleep(300);
      text = await m.js(R + `return v.querySelector('.shop') ? v.querySelector('.body').innerText : '';`);
      if (text) break;
    }
    if (!text) text = 'NO RESULT VIEW; dialog says: ' + await m.js(R + `return v.innerText.slice(0, 400);`);
    console.log(`  fill took ${(now() - tFill).toFixed(1)}s`);
    console.log('  result view:\n    ' + text.replace(/\n/g, '\n    '));

    // The user's view: the shop tabs the extension opened (they stay open) show the filled carts.
    // Whatever goes wrong below, the test carts are emptied again (copies in a cart are held for a while).
    const val = (r) => (r && r.value !== undefined ? r.value : r);
    const shopTabs = {};
    let na = null, cr = null, crUid = null;
    try {
      const deckTab = val(await m.cmd('WebDriver:GetWindowHandle'));
      const tabs = val(await m.cmd('WebDriver:GetWindowHandles')).filter((h) => h !== deckTab);
      for (const h of tabs) {
        await m.cmd('WebDriver:SwitchToWindow', { handle: h, focus: false });
        const host = await m.js('return location.hostname;');
        shopTabs[/cernyrytir/.test(host) ? 'cr' : 'na'] = h;
      }
      console.log('  shop tabs opened:', Object.keys(shopTabs).join(', ') || 'none');
      check(shopTabs.cr && shopTabs.na, 'the extension opened a tab for each shop and left it open');

      if (shopTabs.na) {
        await m.cmd('WebDriver:SwitchToWindow', { handle: shopTabs.na, focus: true });
        for (let i = 0; i < 30; i++) { // the cart page lists each article with a link to its card
          na = await m.js(`let lines = -1;
            try { lines = window.wrappedJSObject.document.querySelector('#__nuxt').__vue__.$store.state.cart.cart.items.length; } catch (e) { /* not started */ }
            return { url: location.href, lines, text: (document.querySelector('main') || document.body).innerText.replace(/\\s+/g, ' ').slice(0, 200) };`);
          if (na && na.lines > 0) break;
          await sleep(500);
        }
        console.log('  Najáda tab:', fmt(na));
        check(na && na.lines > 0, 'the Najáda tab shows the copies in its cart');
      }
      if (shopTabs.cr) {
        await m.cmd('WebDriver:SwitchToWindow', { handle: shopTabs.cr, focus: true });
        for (let i = 0; i < 30; i++) {
          cr = await m.js(`return { uid: localStorage.getItem('standard_basket_uuid'),
            basket: [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter((t) => /^\\d[\\d\\s]*Kč$/.test(t)) };`);
          if (cr && cr.uid) crUid = cr.uid;
          if (cr && cr.basket.some((t) => !/^0\s*Kč$/.test(t))) break;
          await sleep(500);
        }
        console.log('  Černý rytíř tab:', fmt(cr));
        check(cr && cr.basket.some((t) => !/^0\s*Kč$/.test(t)), 'the Černý rytíř tab shows the copies in its basket (without a reload)');
      }
    } catch (e) {
      check(false, 'looking at the shop tabs: ' + e.message);
    } finally {
      // the Najáda cart: same site as the API, with the browser's session cookie
      try {
        await m.cmd('WebDriver:Navigate', { url: 'https://najada.games/' });
        const left = val(await m.cmd('WebDriver:ExecuteAsyncScript', { script: `const done = arguments[arguments.length - 1];
          fetch('https://najada.games/api/v1/najada2/own-cart-items/empty/', { method: 'POST', credentials: 'include' })
            .then(async () => { const r = await fetch('https://najada.games/api/v1/najada2/own-cart-items/', { credentials: 'include' }); done((await r.json()).items.length); },
              (e) => done(String(e)));`, args: [] }));
        console.log('  emptied the Najáda test cart, items left:', left);
        check(left === 0, 'the Najáda test cart is empty again');
      } catch (e) { check(false, 'emptying the Najáda test cart: ' + e.message); }
      // the Černý rytíř basket: its id is in the shop's localStorage
      try {
        await m.cmd('WebDriver:Navigate', { url: 'https://cernyrytir.cz/' });
        const uid = crUid || await m.js(`return localStorage.getItem('standard_basket_uuid');`);
        if (uid) {
          const del = val(await m.cmd('WebDriver:ExecuteAsyncScript', { script: `const done = arguments[arguments.length - 1];
            fetch('https://eshop-api.cernyrytir.eu/api/public/basket/' + arguments[0] + '/delete', { method: 'DELETE' }).then((r) => done(r.status), (e) => done(String(e)));`, args: [uid] }));
          console.log('  deleted the Černý rytíř test basket:', del);
          check(del >= 200 && del < 300, 'the Černý rytíř test basket is deleted again');
        } else {
          check(false, 'the Černý rytíř basket id was not found, so the test basket was not deleted');
        }
      } catch (e) { check(false, 'deleting the Černý rytíř test basket: ' + e.message); }
    }
    console.log('RESULT:', fails.length ? `FAIL (${fails.length})` : 'OK');
    return fails.length ? 1 : 0;
  }

  await clickMainButton();
  const [st, tFirst] = await waitDone();
  console.log(`first check: ${tFirst.toFixed(1)}s`);
  console.log('footer:\n  ' + st.footer.replace(/\n/g, '\n  '));
  for (const row of (a.rows ? st.rows : st.rows.slice(0, 8))) console.log('  ' + row.join(' | '));
  if (!a.rows && st.rows.length > 8) console.log(`  … ${st.rows.length - 8} more rows (--rows to print all)`);
  const errors = st.rows.filter((r) => r.includes('error'));
  check(st.rows.length && !errors.length, `all lookups succeeded (${st.rows.length} rows, ${errors.length} with errors)`);
  const base = totals(st);
  check(Object.values(base).every((v) => v !== null), 'footer totals for both shops: ' + fmt(base));
  if (a.fill) return await fillTest();
  const mix = have(st, 'Cheapest mix');
  console.log('  ' + (st.footer.split('\n').find((l) => l.startsWith('Cheapest mix:')) || ''));
  check(mix !== null && mix >= Math.max(...Object.values(base).map((v) => v || 0)),
    `cheapest mix covers at least as many cards as the better shop (${mix} vs ${fmt(base)})`);

  // Hover preview: hovering a shop cell shows that shop's printing over Moxfield's card image,
  // or beside the panel when Moxfield's image is off screen.
  const hoverJs = `
    const r = document.getElementById('mcz-stock-host').shadowRoot;
    const cell = arguments[2] ? r.querySelectorAll('tbody tr:not([hidden]) td:nth-child(2)')[arguments[0]]
      : [...r.querySelectorAll('tbody td.s.ok')][arguments[0]];
    if (!cell) return null;
    cell.dispatchEvent(new MouseEvent(arguments[1] ? 'mouseenter' : 'mouseleave'));
    return true;`;
  const previewJs = `
    const r = document.getElementById('mcz-stock-host').shadowRoot, box = r.querySelector('.preview');
    const w = document.querySelector('.deckview-image-container .deckview-image-wrapper');
    const rr = (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width].map(Math.round); };
    if (!box) return null;
    const img = box.querySelector('img');
    return { shown: !box.hidden, rect: rr(box), slot: w ? rr(w) : null, panel: rr(r.querySelector('.panel')),
             src: img.src, loaded: img.complete && img.naturalWidth > 0, cap: box.querySelector('.cap').textContent,
             vh: innerHeight };`;
  const hoverPreview = async (i = 0, name = false) => {
    await m.js(hoverJs, i, true, name);
    let pv = null;
    for (let k = 0; k < 50; k++) { // the image comes from the network
      pv = await m.js(previewJs);
      if (pv && pv.loaded) break;
      await sleep(200);
    }
    return pv;
  };

  let pv = await hoverPreview();
  console.log('  preview:', fmt(pv));
  check(pv && pv.shown && pv.loaded && pv.src.startsWith('https://'),
    `hovering a shop cell shows that printing's image (loaded: ${pv && pv.src})`);
  check(pv && pv.cap.includes(' Kč · '), `the preview caption names shop, price and copy (${pv && pv.cap})`);
  const slotVisible = pv && pv.slot && pv.slot[2] > 0 && pv.slot[1] >= 0 && pv.slot[1] + pv.slot[2] * 1.4 <= pv.vh;
  if (pv && !slotVisible) {
    check(pv.rect[0] + pv.rect[2] <= pv.panel[0],
      `Moxfield's image is off screen: the preview sits left of the panel (${fmt(pv.rect)}, panel ${fmt(pv.panel)})`);
  }
  await m.js(hoverJs, 0, false);
  check(!(await m.js(previewJs)).shown, 'leaving the cell hides the preview');
  pv = await hoverPreview(0, true);
  check(pv && pv.shown && pv.loaded && pv.src.startsWith('https://assets.moxfield.net/cards/') && pv.cap.startsWith('In deck'),
    `hovering a card name shows the deck's printing (${pv && pv.cap}, ${pv && pv.src})`);
  await m.js(hoverJs, 0, false, true);
  await m.js("document.querySelector('.deckview-image-container').scrollIntoView({block: 'start'}); window.scrollBy(0, -20);");
  await sleep(500);
  pv = await hoverPreview(1);
  check(pv && pv.shown && pv.slot && same(pv.rect, pv.slot),
    `with Moxfield's card image on screen, the preview covers it exactly (${fmt(pv && pv.rect)} vs ${fmt(pv && pv.slot)})`);
  await screenshot('-preview.png');
  await m.js(hoverJs, 1, false);
  await m.js('window.scrollTo(0, 0);');

  check(!(await m.js(settingsJs)).open, 'settings are hidden when the panel opens');
  await clickText('header button', 'Settings');
  check((await m.js(settingsJs)).open, 'the gear button shows the settings');
  let ownedUi = await m.js(`return [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('.settings label')]
    .slice(-2).map(l => ({text: l.textContent, disabled: l.querySelector('input').disabled, title: l.title}));`);
  check(ownedUi.length === 2 && ownedUi[0].text === 'Skip cards I own' && ownedUi.every((x) => x.disabled),
    'logged out: the owned-cards settings are shown but disabled ' + fmt(ownedUi));
  await clickText('label', 'Include worse than NM');
  check((await m.js(settingsJs)).dot, 'gear shows a dot while a setting differs from the defaults');
  const worse = totals(await panel());
  check(SHOP_NAMES.every((k) => worse[k] >= base[k]), `worse conditions: covered cards ${fmt(base)} -> ${fmt(worse)}`);
  await clickText('label', 'Include worse than NM');
  await setFoil('foil');
  const foil = totals(await panel());
  check(SHOP_NAMES.every((k) => foil[k] <= base[k]), `foil only: covered cards ${fmt(base)} -> ${fmt(foil)}`);
  await setFoil('any');
  check(same(totals(await panel()), base), 'settings back to defaults restore the totals');
  check(!(await m.js(settingsJs)).dot, 'no dot on the gear with default settings');

  // Owned cards: we are logged out, so feed content.js a made-up viewer message like page-hook.js sends:
  // all copies of card A owned (but assigned to other decks), 1 copy of card B, and a proxy of card C.
  const rows0 = (await panel()).rows;
  const aName = rows0[0][1];
  const bRow = rows0.slice(1).find((r) => parseInt(r[0], 10) >= 2) || rows0[1];
  const cName = rows0.find((r) => r[1] !== aName && r[1] !== bRow[1])[1];
  await m.js(`const [a, aQty, b, c] = arguments;
    window.postMessage({source: 'mcz-hook', kind: 'viewer', id: location.pathname.split('/')[2], data: {collection: [
      {name: a, quantity: aQty, availableQuantity: 0, assignedHereQuantity: 0, isProxy: false, game: 'paper'},
      {name: b, quantity: 1, availableQuantity: 1, assignedHereQuantity: 0, isProxy: false, game: 'paper'},
      {name: c, quantity: 9, availableQuantity: 9, assignedHereQuantity: 0, isProxy: true, game: 'paper'}]}},
      location.origin);`, aName, parseInt(rows0[0][0], 10), bRow[1], cName);
  await sleep(300);
  ownedUi = await m.js(`return [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('.settings label')]
    .slice(-2).map(l => l.querySelector('input').disabled);`);
  check(same(ownedUi, [false, true]), `with collection data, "Skip cards I own" is enabled (${fmt(ownedUi)})`);
  await clickText('label', 'Skip cards I own');
  const rowJs = `const n = arguments[0];
    const tr = [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('tbody tr')]
      .find(t => t.cells[1].textContent === n);
    return {cells: [...tr.cells].map(c => c.textContent), owned: tr.classList.contains('owned')};`;
  const ra = await m.js(rowJs, aName), rb = await m.js(rowJs, bRow[1]), rc = await m.js(rowJs, cName);
  const footer = (await panel()).footer;
  check(ra.owned && same(ra.cells.slice(2), ['owned', 'owned']), 'fully owned card is dimmed and marked owned ' + fmt(ra));
  // In a singleton deck the 1 owned copy covers card B completely.
  check(rb.cells[0] === `${parseInt(bRow[0], 10) - 1}/${bRow[0]}` && rb.owned === (bRow[0] === '1'),
    `owning 1 copy: the # column shows copies to buy / in deck (${fmt(rb.cells.slice(0, 2))})`);
  check(!rc.owned && !rc.cells[0].includes('/'), `proxies do not count as owned (${fmt(rc.cells.slice(0, 2))})`);
  check(footer.includes(`you own ${parseInt(rows0[0][0], 10) + 1} cards (not counted)`), 'footer counts owned cards');
  await clickText('label', 'Not copies in my other decks');
  const ra2 = await m.js(rowJs, aName); // it was checked before "Skip cards I own" went on, so results are there
  check(!ra2.owned && !ra2.cells.includes('owned') && !ra2.cells.includes('…'),
    `copies assigned to other decks stop counting (${fmt(ra2.cells)})`);
  await clickText('label', 'Not copies in my other decks');
  await clickText('label', 'Skip cards I own');
  check(same(totals(await panel()), base) && !(await m.js(rowJs, aName)).owned,
    'turning "Skip cards I own" off restores the totals');
  check(!(await m.js(settingsJs)).dot, 'no dot on the gear after turning the owned settings off');

  await clickText('header button', 'Settings');
  check(!(await m.js(settingsJs)).open, 'the gear button hides the settings again');

  await clickText('header button', 'Close');
  check((await panel()).hidden, 'Close hides the panel');
  await clickMainButton();
  const st2 = await panel();
  check(!st2.hidden && st2.done && have(st2, 'Najáda') === base['Najáda'],
    'reopening shows the same results without re-checking');

  const layoutJs = `
    const r = document.getElementById('mcz-stock-host').shadowRoot, p = r.querySelector('.panel');
    const pr = p.getBoundingClientRect();
    const btn = document.getElementById('mcz-stock-btn');
    const bar = btn && btn.parentElement ? btn.parentElement.closest('*') : null;
    let fixedBar = bar; while (fixedBar && getComputedStyle(fixedBar).position !== 'fixed') fixedBar = fixedBar.parentElement;
    const main = document.getElementById('maincontent');
    return {vw: innerWidth, vh: innerHeight, panelLeft: Math.round(pr.left), panelWidth: Math.round(pr.width),
            panelTop: Math.round(pr.top), panelBottom: Math.round(pr.bottom), panelHeight: Math.round(pr.height),
            barTop: fixedBar ? Math.round(fixedBar.getBoundingClientRect().top) : null, hidden: p.hidden,
            docked: p.classList.contains('docked'),
            htmlMargin: getComputedStyle(document.documentElement).marginRight,
            barRight: fixedBar ? Math.round(fixedBar.getBoundingClientRect().right) : null,
            mainRight: main ? Math.round(main.getBoundingClientRect().right) : null,
            moved: document.querySelectorAll('[data-mcz-dock-right]').length,
            buttons: [...r.querySelectorAll('header button')].map(b => b.getAttribute('aria-label').split(/[:,]/)[0]
              + (b.getAttribute('aria-pressed') === 'true' ? ' (on)' : '')).join(' | ')};`;

  const exact = st2.rows.reduce((n, r) => n + r.slice(2).filter((c) => c.includes('⌖')).length, 0);
  check(exact > 0 && !st2.rows.some((r) => r.some((c) => c.includes('★'))), `exact-printing mark is ⌖ (${exact} cells), no ★`);

  const before = await m.js(layoutJs);
  console.log('  floating layout:', fmt(before));
  check(before.panelWidth <= before.vw / 2,
    `floating panel is at most half the window wide (${before.panelWidth} of ${before.vw} px)`);
  check(before.panelHeight <= before.vh / 2 + 1,
    `floating panel is at most half the window tall (${before.panelHeight} of ${before.vh} px)`);
  check(before.barTop !== null && before.panelBottom <= before.barTop,
    `floating panel ends above the purple deck bar (panel bottom ${before.panelBottom}, bar top ${before.barTop})`);
  await clickText('header button', 'Dock to the side');
  const d = await m.js(layoutJs);
  console.log('  docked layout:', fmt(d));
  check(d.docked && d.htmlMargin === `${d.panelWidth}px`, `Dock: page gets a right margin as wide as the panel (${d.htmlMargin})`);
  check(d.barRight !== null && d.barRight <= d.panelLeft + 1,
    `Dock: purple deck bar ends where the panel starts (${d.barRight} <= ${d.panelLeft})`);
  check(d.mainRight !== null && d.mainRight <= d.panelLeft + 1,
    `Dock: deck content ends where the panel starts (${d.mainRight} <= ${d.panelLeft})`);
  await screenshot('-docked.png');
  await clickText('header button', 'Close');
  const c = await m.js(layoutJs);
  check(c.htmlMargin === before.htmlMargin && c.moved === 0 && c.barRight === before.barRight,
    'Close while docked gives the page its full width back');
  await clickMainButton();
  check((await m.js(layoutJs)).docked, 'reopening keeps it docked');

  await m.cmd('WebDriver:Refresh');
  for (let i = 0; i < 60; i++) {
    if (await m.js("const h=document.getElementById('mcz-stock-btn'); return !!h && !h.classList.contains('floating');")) break;
    await sleep(500);
  }
  await clickMainButton();
  const [st3, tCached] = await waitDone(true);
  check(tCached < Math.max(3, tFirst / 4) && have(st3, 'Najáda') === base['Najáda'],
    `after page reload, results come from the cache (${tCached.toFixed(1)}s vs ${tFirst.toFixed(1)}s first time)`);

  check((await m.js(layoutJs)).docked, 'Dock setting is remembered after a page reload');
  await clickText('header button', 'click to float');
  const f = await m.js(layoutJs);
  check(!f.docked && f.htmlMargin === before.htmlMargin && f.moved === 0 && f.barRight === before.barRight,
    'Float restores the page exactly ' + fmt(f));

  // Stop: start a fresh check, hover the spinning refresh button (it turns into ⊗), click it.
  const refreshJs = `
    const b = document.getElementById('mcz-stock-host').shadowRoot.querySelector('header button');
    const r = b.getBoundingClientRect(), shown = [...b.querySelectorAll('svg')]
      .filter(x => getComputedStyle(x).display !== 'none').map(x => x.getAttribute('class'));
    return {label: b.getAttribute('aria-label'), disabled: b.disabled, spinning: b.classList.contains('spinning'),
            shown, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};`;
  await clickText('header button', 'Refresh');
  await sleep(4000);
  const rbtn = await m.js(refreshJs);
  check(rbtn.spinning && !rbtn.disabled && rbtn.label.startsWith('Stop'),
    'while checking, the refresh button is a clickable "Stop checking" button');
  await m.cmd('WebDriver:PerformActions', { actions: [{ type: 'pointer', id: 'mouse',
    parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', duration: 0, origin: 'viewport', x: rbtn.x, y: rbtn.y }] }] });
  const hovered = await m.js(refreshJs);
  check(same(hovered.shown, ['i-stop']), `hovering it shows the stop icon instead of the spinner (${fmt(hovered.shown)})`);
  await screenshot('-stop-hover.png');
  const beforeStop = (await panel()).footer;
  await clickText('header button', 'Stop checking');
  const [stStop, tStop] = await waitDone(true);
  const unchecked = stStop.rows.reduce((n, r) => n + r.slice(2).filter((x) => x === '?').length, 0);
  console.log(`  before stop: ${beforeStop.split('\n')[0]} | stopped in ${tStop.toFixed(1)}s`);
  console.log(`  after stop:  ${stStop.footer.split('\n')[0]}`);
  check(stStop.footer.startsWith('Stopped:') && unchecked > 0 && tStop < 10,
    `Stop ends the check within seconds, keeps found results, marks ${unchecked} unchecked cells with ?`);
  await m.cmd('WebDriver:ReleaseActions');
  check((await m.js(refreshJs)).label.startsWith('Continue'), 'after stopping, the button continues the check');

  const foundBefore = new Map();
  for (const r of stStop.rows) r.slice(2).forEach((x, i) => { if (x !== '?') foundBefore.set(r[1] + '\0' + i, x); });
  await clickText('header button', 'Continue');
  await sleep(300);
  const first = (await panel()).footer.split('\n')[0];
  const total = first.startsWith('Checking') ? parseInt(first.split('/')[1], 10) : null;
  const [stCont, tCont] = await waitDone(true);
  const kept = stCont.rows.every((r) => r.slice(2).every((x, i) => !foundBefore.has(r[1] + '\0' + i) || foundBefore.get(r[1] + '\0' + i) === x));
  const left = stCont.rows.reduce((n, r) => n + r.slice(2).filter((x) => x === '?').length, 0);
  console.log(`  continue: ${first} -> ${stCont.footer.split('\n')[0]} (${tCont.toFixed(1)}s)`);
  check(total === unchecked, `Continue looks up only the ${unchecked} unchecked cells (progress total ${total})`);
  check(kept && left === 0 && !stCont.footer.startsWith('Stopped'),
    `Continue keeps the results found before and fills in every ? (${left} left)`);
  check((await m.js(refreshJs)).label.startsWith('Refresh'), 'once complete, the button is a full Refresh again');

  await clickText('header button', 'Refresh');
  const [st4, tRefresh] = await waitDone();
  check(st4.done && !st4.rows.some((r) => r.includes('error')), `Refresh re-checks the shops (${tRefresh.toFixed(1)}s)`);
  check(st4.footer.includes('just now'), 'after Refresh the footer says "checked just now"');

  const nRows = st4.rows.length;
  await clickText('label', 'Skip basic lands');
  const [st5] = await waitDone();
  const names4 = new Set(st4.rows.map((r) => r[1]));
  const added = st5.rows.map((r) => r[1]).filter((n) => !names4.has(n));
  check(st5.rows.length > nRows && st5.done && !st5.rows.some((r) => r.includes('error')),
    `unticking "Skip basic lands" checks the basics too (+${added.length} rows: ${added.join(', ')})`);
  const multiNames = new Set(st5.rows.filter((r) => /^\d+$/.test(r[0]) && parseInt(r[0], 10) > 1).map((r) => r[1]));
  const widthJs = `document.getElementById('mcz-stock-host').shadowRoot.querySelector('.panel').style.width = arguments[0];`;
  const measureJs = `
    const b = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.body');
    return { over: b.scrollWidth - b.clientWidth, wrap: b.querySelector('table').classList.contains('wrap') };`;
  // Measured on a narrow panel (480 px, e.g. a ~960 px window), where long cells would overflow;
  // the panel re-fits its table on the next frame.
  const overflow = async () => {
    await m.js(widthJs, '480px');
    await sleep(300);
    const { over } = await m.js(measureJs);
    await m.js(widthJs, '');
    await sleep(300);
    return over;
  };
  check(multiNames.size && !st5.rows.some((r) => multiNames.has(r[1]) && r.slice(2).some((x) => x.includes('×'))),
    `by default, cards with several copies show the price of one copy (${[...multiNames].sort().join(', ')})`);
  check(await overflow() <= 1, 'the table fits a narrow panel without scrolling sideways');
  check(!(await m.js(measureJs)).wrap, 'on a wide panel, price cells stay on one line');
  await clickText('label', 'Price for all copies');
  await sleep(300);
  const multi = (await panel()).rows.filter((r) => multiNames.has(r[1]));
  console.log('  several copies:', fmt(multi.slice(0, 3)));
  check(multi.length && multi.every((r) => r.slice(2).every((x) => x.includes('×') || x === '—')),
    '"Price for all copies" shows what the copies cost together ("N× = …")');
  const over = await overflow();
  check(over <= 1, `with "Price for all copies" the table still fits without scrolling sideways (${over}px over)`);
  await clickText('label', 'Price for all copies');
  await clickText('label', 'Skip basic lands');
  check((await panel()).rows.length === nRows, 'ticking it again hides them');

  // Buy dialog: review only. Nothing is added to any cart (that would change the shops' state).
  const buyState = () => m.js(`const r = document.getElementById('mcz-stock-host').shadowRoot;
    const v = r.querySelector('.modal .buy');
    if (!v) return null;
    const body = v.querySelector('.body');
    const box = v.getBoundingClientRect();
    return { rows: [...v.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => c.textContent.trim())),
      footer: v.querySelector('footer').textContent, modes: [...v.querySelectorAll('.seg button')].map((b) => b.textContent),
      on: [...v.querySelectorAll('.seg button.on')].map((b) => b.textContent),
      w: Math.round(box.width), h: Math.round(box.height), vw: innerWidth, vh: innerHeight,
      scrollOver: body.scrollWidth - body.clientWidth, hasPv: !!v.querySelector('.pv') };`);
  const btn = await m.js(`const b = document.getElementById('mcz-stock-host').shadowRoot.querySelector('footer .buyBtn');
    if (!b) return null; const r = b.getBoundingClientRect(), p = b.closest('.panel').getBoundingClientRect(), cs = getComputedStyle(b);
    return { text: b.textContent, bg: cs.backgroundColor, right: Math.round(p.right - r.right) };`);
  console.log('  buy button:', fmt(btn));
  check(btn && btn.text === 'Buy' && btn.bg === 'rgb(46, 125, 74)' && btn.right < 24, 'the Buy button is green, labelled "Buy", at the right of the footer');
  await clickText('footer button', 'Buy');
  await sleep(300);
  let buy = await buyState();
  console.log('  buy:', fmt({ modes: buy && buy.modes, rows: buy && buy.rows.length, size: buy && [buy.w, buy.h], footer: buy && buy.footer.slice(0, 160) }));
  check(buy && buy.rows.length > 10 && buy.w > 600 && buy.h > buy.vh * 0.6, 'Buy opens a large dialog, one row per card');
  check(buy && buy.hasPv, 'the dialog has a preview pane');
  check(buy && fmt(buy.on) === fmt(['Cheapest mix']), 'the review starts on the cheapest mix');
  check(buy && /Total: \d+ copies/.test(buy.footer) && buy.scrollOver <= 1, 'the review shows totals and fits the dialog');
  // Copies stepper: + and − change a card's amount and the total.
  const buyTotal = () => m.js(`const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');
    return parseInt(v.querySelector('footer').textContent.match(/Total: (\\d+) copies/)[1], 10);`);
  const t0 = await buyTotal();
  const stepped = await m.js(`const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');
    const tr = [...v.querySelectorAll('tbody tr')].find((r) => !r.classList.contains('miss') && !r.querySelector('.step button:last-child').disabled);
    if (!tr) return null; const name = tr.children[1].firstChild.textContent;
    tr.querySelector('.step button:last-child').click(); return name;`);
  await sleep(200);
  const t1 = await buyTotal();
  check(stepped && t1 === t0 + 1, `+ raises a card's amount by one (${stepped}: ${t0} -> ${t1} copies)`);
  await m.js(`const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');
    const tr = [...v.querySelectorAll('tbody tr')].find((r) => r.children[1].firstChild.textContent === arguments[0]);
    tr.querySelector('.step button:first-child').click();`, stepped);
  await sleep(200);
  const t2 = await buyTotal();
  await m.js(`const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');
    const tr = [...v.querySelectorAll('tbody tr')].find((r) => r.children[1].firstChild.textContent === arguments[0]);
    tr.querySelector('.step button:first-child').click();`, stepped);
  await sleep(200);
  const t3 = await buyTotal();
  check(t2 === t0 && t3 === t0 - 1, `− lowers it again (${t1} -> ${t2} -> ${t3} copies)`);
  // Hovering a copy line shows that printing in the pane.
  const hov = await m.js(`const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');
    const c = v.querySelector('.copy'); if (!c) return null;
    c.dispatchEvent(new MouseEvent('mouseenter')); const img = v.querySelector('.pv img');
    return { cap: v.querySelector('.pv .cap').textContent, shown: !img.hidden, src: img.getAttribute('src') };`);
  console.log('  hover copy:', fmt(hov));
  check(hov && hov.shown && /Kč/.test(hov.cap) && /^https:/.test(hov.src || ''), 'hovering a copy shows its exact version in the pane');
  // Hovering a copy lists every printing in stock for that card in the pane; clicking the line lets you choose one.
  const dlgJs = `const v = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.modal .buy');`;
  const listed = await m.js(dlgJs + `
    // a card with several printings in stock, so there is something to choose
    for (const tr of v.querySelectorAll('tbody tr')) {
      const line = tr.querySelector('.copy'); if (!line) continue;
      line.dispatchEvent(new MouseEvent('mouseenter'));
      const opts = v.querySelectorAll('.pv .opt');
      if (opts.length >= 2) { tr.dataset.pick = '1'; return { name: tr.children[1].firstChild.textContent, n: opts.length,
        head: v.querySelector('.pv h5').textContent, marked: [...opts].filter((o) => o.classList.contains('cur')).length }; }
    }
    return null;`);
  console.log('  printings pane:', fmt(listed));
  check(listed && listed.n >= 2 && listed.marked >= 1 && /All printings in stock/.test(listed.head),
    `hovering a copy lists all printings in stock in the pane (${listed && listed.name}: ${listed && listed.n}, current marked)`);
  const chosen = await m.js(dlgJs + `
    const tr = v.querySelector('tbody tr[data-pick="1"]');
    const before = { line: tr.querySelector('.copy').textContent, price: tr.querySelector('td.r').textContent };
    tr.querySelector('.copy').click();
    const box = v.getRootNode().querySelector('.chooser');
    if (!box) return { before, error: 'no chooser' };
    const opts = [...box.querySelectorAll('button.opt')];
    const other = opts.find((o) => !o.classList.contains('cur'));
    return { before, count: opts.length, otherText: other.textContent, token: (() => { other.dataset.go = '1'; return 1; })() };`);
  console.log('  chooser:', fmt(chosen));
  check(chosen && chosen.count >= 2, `clicking a copy line opens a chooser with its printings (${chosen && chosen.count})`);
  if (a.screenshot) {
    await m.js(`for (const e of document.querySelectorAll('body *')) {
                  if (/You control your privacy/.test(e.textContent) && e.children.length &&
                      getComputedStyle(e).position === 'fixed') e.style.display = 'none'; }`);
  }
  await screenshot('-chooser.png');
  const after = await m.js(dlgJs + `
    v.getRootNode().querySelector('.chooser button[data-go="1"]').click();
    const tr = [...v.querySelectorAll('tbody tr')].find((r) => r.querySelector('.copy .pen'));
    return tr ? { line: tr.querySelector('.copy').textContent, price: tr.querySelector('td.r').textContent,
      chooser: !!v.getRootNode().querySelector('.chooser') } : null;`);
  console.log('  after choosing:', fmt(after));
  check(after && !after.chooser && /✎/.test(after.line), 'choosing a printing marks the line as chosen and closes the chooser');
  await m.js(dlgJs + `v.querySelector('tbody tr .copy .pen').closest('.copy').click();`);
  await sleep(100);
  const esc = await m.js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const r = document.getElementById('mcz-stock-host').shadowRoot;
    return { chooser: !!r.querySelector('.chooser'), dialog: !!r.querySelector('.modal') };`);
  check(esc && !esc.chooser && esc.dialog, 'Esc closes the chooser first, the dialog stays');
  await clickText('.buy button', 'Reset amounts & printings');
  await sleep(100);
  await clickText('.buy .seg button', 'All Černý rytíř');
  await sleep(200);
  const crOnly = await buyState();
  check(crOnly && crOnly.rows.every((r) => !r[1].includes('· Najáda')), 'All from Černý rytíř takes no copy from Najáda');
  await clickText('.buy .seg button', 'Cheapest mix');
  if (a.screenshot) {
    await m.js(`for (const e of document.querySelectorAll('body *')) {
                  if (/You control your privacy/.test(e.textContent) && e.children.length &&
                      getComputedStyle(e).position === 'fixed') e.style.display = 'none'; }`);
  }
  await screenshot('-buy.png');
  await clickText('.buy footer button', 'Close');
  await sleep(200);
  check(!(await buyState()) && (await panel()).rows.length === nRows, 'Close returns to the list');

  await screenshot('');
  console.log('RESULT:', fails.length ? `FAIL (${fails.length})` : 'OK');
  return fails.length ? 1 : 0;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      screenshot: { type: 'string' },
      show: { type: 'boolean', default: false }, // show the Firefox window instead of headless
      timeout: { type: 'string', default: '180' },
      rows: { type: 'boolean', default: false }, // print every result row
      grant: { type: 'boolean', default: false }, // check the page that asks Firefox for missing shop sites
      fill: { type: 'boolean', default: false }, // really fill the shops' carts (one card each), check them, empty them again
    },
  });
  const a = { ...values, timeout: Number(values.timeout), deck: positionals[0] || DEFAULT_DECK };
  if (a.screenshot) a.screenshot = path.resolve(a.screenshot);

  const port = await freePort();
  const profile = newProfile(port);
  const ff = launch(profile, !a.show);
  let cleaned = false;
  const cleanup = () => { if (!cleaned) { cleaned = true; stopSync(profile, ff); } };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  let m;
  try {
    const s = await startSession(port, profile, ff, a.deck);
    m = s.m;
    console.log('add-on:', fmt(s.addon));
    return await run(a, m);
  } catch (e) {
    console.log('FAIL:', e.message);
    return 1;
  } finally {
    if (m) m.close();
    cleanup();
  }
}

main().then((code) => process.exit(code));
