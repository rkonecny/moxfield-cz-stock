#!/usr/bin/env python3
"""Smoke test: headless Firefox + this extension (temporary add-on) on a public Moxfield deck.

Uses Firefox's built-in Marionette protocol, so it needs no Node, Selenium or geckodriver.
  python3 tools/ff_test.py [deck_url] [--screenshot out.png] [--show]
"""
import argparse
import base64
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time

FIREFOX = os.environ.get('FIREFOX', '/Applications/Firefox.app/Contents/MacOS/firefox')
ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_DECK = 'https://moxfield.com/decks/YAC51MrA7kW1cXPsVAjTKw'


def free_port():
    """A port nobody listens on right now, so a leftover Firefox can never answer instead of ours."""
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def new_profile(port):
    profile = tempfile.mkdtemp(prefix='mcz-ff-')
    pathlib.Path(profile, 'user.js').write_text(
        'user_pref("marionette.port", %d);\n'
        'user_pref("browser.shell.checkDefaultBrowser", false);\n'
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n'
        'user_pref("browser.aboutwelcome.enabled", false);\n'
        'user_pref("app.update.auto", false);\n' % port)
    return profile


def launch(profile, headless):
    args = [FIREFOX, '--marionette', '-no-remote', '-profile', profile]
    if headless:
        args.append('--headless')
    return subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# Firefox may restart itself (e.g. right after it updated), so the process we started is not a reliable
# handle: find "our" Firefox by its throwaway profile folder instead.
def running(profile):
    out = subprocess.run(['pgrep', '-f', '--', '-profile ' + profile], capture_output=True, text=True).stdout
    return bool(out.strip())


def stop(profile, ff=None):
    if ff and ff.poll() is None:
        ff.terminate()
    subprocess.run(['pkill', '-f', '--', '-profile ' + profile], capture_output=True)
    for _ in range(50):
        if not running(profile):
            break
        time.sleep(0.2)
    else:
        subprocess.run(['pkill', '-9', '-f', '--', '-profile ' + profile], capture_output=True)
    shutil.rmtree(profile, ignore_errors=True)


def start_session(port, profile, url, attempts=3):
    """Connect, load the extension, open url. Retries if Firefox restarts itself on the way."""
    for attempt in range(attempts):
        try:
            m = Marionette(port)
            m.cmd('WebDriver:NewSession', {'capabilities': {}})
            addon = m.cmd('Addon:Install', {'path': str(ROOT), 'temporary': True}).get('value')
            m.cmd('WebDriver:Navigate', {'url': url})
            return m, addon
        except (ConnectionError, OSError) as e:
            if attempt == attempts - 1 or not running(profile):
                raise SystemExit('Firefox went away while starting (%s)' % e)
            time.sleep(2)  # it is restarting: connect to the new process


class Marionette:
    def __init__(self, port):
        for _ in range(100):
            try:
                self.sock = socket.create_connection(('127.0.0.1', port), timeout=5)
                break
            except OSError:
                time.sleep(0.3)
        else:
            raise ConnectionError('Firefox did not open Marionette port %d' % port)
        self.sock.settimeout(180)
        self.buf = b''
        self.id = 0
        self._read()  # handshake

    def _recv(self):
        chunk = self.sock.recv(65536)
        if not chunk:
            raise ConnectionError('Firefox closed the Marionette connection')
        return chunk

    def _read(self):
        while b':' not in self.buf:
            self.buf += self._recv()
        n, rest = self.buf.split(b':', 1)
        n = int(n)
        while len(rest) < n:
            rest += self._recv()
        self.buf = rest[n:]
        return json.loads(rest[:n])

    def cmd(self, name, params=None):
        self.id += 1
        data = json.dumps([0, self.id, name, params or {}]).encode()
        self.sock.sendall(str(len(data)).encode() + b':' + data)
        while True:
            msg = self._read()
            if msg[0] == 1 and msg[1] == self.id:
                if msg[2]:
                    raise RuntimeError('%s: %s' % (name, msg[2].get('message', msg[2])))
                return msg[3]

    def js(self, script, *args):
        return self.cmd('WebDriver:ExecuteScript', {'script': script, 'args': list(args)}).get('value')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('deck', nargs='?', default=DEFAULT_DECK)
    ap.add_argument('--screenshot')
    ap.add_argument('--show', action='store_true', help='show the Firefox window instead of headless')
    ap.add_argument('--timeout', type=int, default=180)
    ap.add_argument('--rows', action='store_true', help='print every result row')
    a = ap.parse_args()

    port = free_port()
    profile = new_profile(port)
    ff = launch(profile, headless=not a.show)
    try:
        m, addon = start_session(port, profile, a.deck)
        print('add-on:', addon)

        button, seen_floating = None, False
        for _ in range(300):
            button = m.js("""
              const h = document.getElementById('mcz-stock-btn');
              if (!h || !h.isConnected) return null;
              if (h.classList.contains('floating')) return 'floating';
              const b = h.shadowRoot.querySelector('.btn').getBoundingClientRect();
              const bar = h.parentElement.getBoundingClientRect();
              return {text: h.shadowRoot.querySelector('.btn').textContent, inBar: true,
                      offCenterPx: Math.round(((b.top + b.bottom) - (bar.top + bar.bottom)) / 2)};""")
            if button == 'floating':
                seen_floating = True
            elif button:
                break
            time.sleep(0.1)
        print('button:', button)
        if not isinstance(button, dict):
            raise SystemExit('FAIL: button not shown in the deck bar')
        if a.screenshot:
            # Hide (not accept) Moxfield's consent dialog in this throwaway profile so the bar is visible.
            m.js("""for (const e of document.querySelectorAll('body *')) {
                       if (/You control your privacy/.test(e.textContent) && e.children.length &&
                           getComputedStyle(e).position === 'fixed') e.style.display = 'none'; }""")
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            bar_png = a.screenshot.rsplit('.', 1)[0] + '-bar.png'
            pathlib.Path(bar_png).write_bytes(base64.b64decode(png))
            print('screenshot:', bar_png)
        panel_js = """
          const r = document.getElementById('mcz-stock-host').shadowRoot;
          const p = r.querySelector('.panel'), f = r.querySelector('footer'), b = r.querySelector('.body');
          const rows = [...r.querySelectorAll('tbody tr')].filter(tr => !tr.hidden)
            .map(tr => [...tr.cells].map(c => c.textContent));
          const footer = f ? f.innerText : '';
          return {hidden: !p || p.hidden, footer, body: b ? b.innerText.slice(0, 300) : '', rows,
                  done: !!rows.length && !footer.startsWith('Checking') && !rows.some(r => r.includes('…'))};"""

        def panel():
            return m.js(panel_js)

        def wait_done(started=False):
            t0, end, seen_checking = time.time(), time.time() + a.timeout, started
            while time.time() < end:
                st = panel()
                seen_checking = seen_checking or st['footer'].startswith('Checking')
                if st['done'] and seen_checking:
                    return st, time.time() - t0
                if not st['rows'] and 'HTTP' in st['body']:
                    return st, time.time() - t0
                time.sleep(0.2)
            return panel(), time.time() - t0

        def click_main_button():
            m.js("document.getElementById('mcz-stock-btn').shadowRoot.querySelector('.btn').click();")

        def click_text(selector, text):
            ok = m.js("""const [sel, text] = arguments;
              const e = [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll(sel)]
                .find(x => x.textContent.includes(text) || (x.getAttribute('aria-label') || '').includes(text));
              if (!e) return false; (e.querySelector('input') || e).click(); return true;""", selector, text)
            if not ok:
                raise SystemExit('FAIL: no %s with text %r' % (selector, text))

        def set_foil(value):
            m.js("""const s = document.getElementById('mcz-stock-host').shadowRoot.querySelector('select');
              s.value = arguments[0]; s.dispatchEvent(new Event('change'));""", value)

        def have(st, shop):
            for line in st['footer'].splitlines():
                if line.startswith(shop + ':'):
                    return int(line.split(':', 1)[1].split('/')[0])
            return None

        fails = []

        def check(cond, what):
            print(('  ok   ' if cond else '  FAIL ') + what)
            if not cond:
                fails.append(what)

        check(not seen_floating, 'button never showed up outside the purple bar while the page loaded')

        # src/page-hook.js caught Moxfield's own deck request: ask it the way content.js does.
        hook = m.cmd('WebDriver:ExecuteAsyncScript', {'script': """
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
          window.postMessage({source: 'mcz-content', kind: 'ask', id}, location.origin);""", 'args': []}).get('value')
        check(bool(hook and hook['cards']), "page hook captured the deck from Moxfield's own request (%s)" % hook)

        settings_js = """
          const r = document.getElementById('mcz-stock-host').shadowRoot;
          const g = [...r.querySelectorAll('header button')].find(b => b.getAttribute('aria-label').startsWith('Settings'));
          return {open: !r.querySelector('.settings').hidden, dot: g.classList.contains('changed'),
                  label: g.getAttribute('aria-label')};"""

        click_main_button()
        st, t_first = wait_done()
        print('first check: %.1fs' % t_first)
        print('footer:\n  ' + st['footer'].replace('\n', '\n  '))
        for row in (st['rows'] if a.rows else st['rows'][:8]):
            print('  ' + ' | '.join(row))
        if not a.rows and len(st['rows']) > 8:
            print('  … %d more rows (--rows to print all)' % (len(st['rows']) - 8))
        errors = [r for r in st['rows'] if 'error' in r]
        check(st['rows'] and not errors, 'all lookups succeeded (%d rows, %d with errors)' % (len(st['rows']), len(errors)))
        base = {sh: have(st, sh) for sh in ('Černý rytíř', 'Najáda')}
        check(all(v is not None for v in base.values()), 'footer totals for both shops: %s' % base)
        mix = have(st, 'Cheapest mix')
        mix_line = next((l for l in st['footer'].splitlines() if l.startswith('Cheapest mix:')), '')
        print('  ' + mix_line)
        check(mix is not None and mix >= max(v or 0 for v in base.values()),
              'cheapest mix covers at least as many cards as the better shop (%s vs %s)' % (mix, base))

        # Hover preview: hovering a shop cell shows that shop's printing over Moxfield's card image,
        # or beside the panel when Moxfield's image is off screen.
        hover_js = """
          const r = document.getElementById('mcz-stock-host').shadowRoot;
          const cell = arguments[2] ? r.querySelectorAll('tbody tr:not([hidden]) td:nth-child(2)')[arguments[0]]
            : [...r.querySelectorAll('tbody td.s.ok')][arguments[0]];
          if (!cell) return null;
          cell.dispatchEvent(new MouseEvent(arguments[1] ? 'mouseenter' : 'mouseleave'));
          return true;"""
        preview_js = """
          const r = document.getElementById('mcz-stock-host').shadowRoot, box = r.querySelector('.preview');
          const w = document.querySelector('.deckview-image-container .deckview-image-wrapper');
          const rr = (e) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.width].map(Math.round); };
          if (!box) return null;
          const img = box.querySelector('img');
          return { shown: !box.hidden, rect: rr(box), slot: w ? rr(w) : null, panel: rr(r.querySelector('.panel')),
                   src: img.src, loaded: img.complete && img.naturalWidth > 0, cap: box.querySelector('.cap').textContent,
                   vh: innerHeight };"""

        def hover_preview(i=0, name=False):
            m.js(hover_js, i, True, name)
            for _ in range(50):  # the image comes from the network
                pv = m.js(preview_js)
                if pv and pv['loaded']:
                    break
                time.sleep(0.2)
            return pv

        pv = hover_preview()
        print('  preview:', pv)
        check(pv and pv['shown'] and pv['loaded'] and pv['src'].startswith('https://'),
              'hovering a shop cell shows that printing\'s image (loaded: %s)' % (pv and pv['src']))
        check(pv and ' Kč · ' in pv['cap'], 'the preview caption names shop, price and copy (%s)' % (pv and pv['cap']))
        slot_visible = pv and pv['slot'] and pv['slot'][2] > 0 and 0 <= pv['slot'][1] and pv['slot'][1] + pv['slot'][2] * 1.4 <= pv['vh']
        if pv and not slot_visible:
            check(pv['rect'][0] + pv['rect'][2] <= pv['panel'][0],
                  'Moxfield\'s image is off screen: the preview sits left of the panel (%s, panel %s)' % (pv['rect'], pv['panel']))
        m.js(hover_js, 0, False)
        check(not m.js(preview_js)['shown'], 'leaving the cell hides the preview')
        pv = hover_preview(0, name=True)
        check(pv and pv['shown'] and pv['loaded'] and pv['src'].startswith('https://assets.moxfield.net/cards/')
              and pv['cap'].startswith('In deck'),
              'hovering a card name shows the deck\'s printing (%s, %s)' % (pv and pv['cap'], pv and pv['src']))
        m.js(hover_js, 0, False, True)
        m.js("document.querySelector('.deckview-image-container').scrollIntoView({block: 'start'}); window.scrollBy(0, -20);")
        time.sleep(0.5)
        pv = hover_preview(1)
        check(pv and pv['shown'] and pv['slot'] and pv['rect'] == pv['slot'],
              'with Moxfield\'s card image on screen, the preview covers it exactly (%s vs %s)' % (pv and pv['rect'], pv and pv['slot']))
        if a.screenshot:
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            preview_png = a.screenshot.rsplit('.', 1)[0] + '-preview.png'
            pathlib.Path(preview_png).write_bytes(base64.b64decode(png))
            print('screenshot:', preview_png)
        m.js(hover_js, 1, False)
        m.js('window.scrollTo(0, 0);')

        check(not m.js(settings_js)['open'], 'settings are hidden when the panel opens')
        click_text('header button', 'Settings')
        check(m.js(settings_js)['open'], 'the gear button shows the settings')
        owned_ui = m.js("""return [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('.settings label')]
          .slice(-2).map(l => ({text: l.textContent, disabled: l.querySelector('input').disabled, title: l.title}));""")
        check(len(owned_ui) == 2 and owned_ui[0]['text'] == 'Skip cards I own' and all(x['disabled'] for x in owned_ui),
              'logged out: the owned-cards settings are shown but disabled (%s)' % owned_ui)
        click_text('label', 'Include worse than NM')
        check(m.js(settings_js)['dot'], 'gear shows a dot while a setting differs from the defaults')
        worse = {sh: have(panel(), sh) for sh in base}
        check(all(worse[k] >= base[k] for k in base), 'worse conditions: covered cards %s -> %s' % (base, worse))
        click_text('label', 'Include worse than NM')
        set_foil('foil')
        foil = {sh: have(panel(), sh) for sh in base}
        check(all(foil[k] <= base[k] for k in base), 'foil only: covered cards %s -> %s' % (base, foil))
        set_foil('any')
        check({sh: have(panel(), sh) for sh in base} == base, 'settings back to defaults restore the totals')
        check(not m.js(settings_js)['dot'], 'no dot on the gear with default settings')
        # Owned cards: we are logged out, so feed content.js a made-up viewer message like page-hook.js sends:
        # all copies of card A owned (but assigned to other decks), 1 copy of card B, and a proxy of card C.
        rows0 = panel()['rows']
        a_name = rows0[0][1]
        b_row = next((r for r in rows0[1:] if int(r[0]) >= 2), rows0[1])
        c_name = next(r[1] for r in rows0 if r[1] not in (a_name, b_row[1]))
        m.js("""const [a, aQty, b, c] = arguments;
          window.postMessage({source: 'mcz-hook', kind: 'viewer', id: location.pathname.split('/')[2], data: {collection: [
            {name: a, quantity: aQty, availableQuantity: 0, assignedHereQuantity: 0, isProxy: false, game: 'paper'},
            {name: b, quantity: 1, availableQuantity: 1, assignedHereQuantity: 0, isProxy: false, game: 'paper'},
            {name: c, quantity: 9, availableQuantity: 9, assignedHereQuantity: 0, isProxy: true, game: 'paper'}]}},
            location.origin);""", a_name, int(rows0[0][0]), b_row[1], c_name)
        time.sleep(0.3)
        owned_ui = m.js("""return [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('.settings label')]
          .slice(-2).map(l => l.querySelector('input').disabled);""")
        check(owned_ui == [False, True], 'with collection data, "Skip cards I own" is enabled (%s)' % owned_ui)
        click_text('label', 'Skip cards I own')
        row_js = """const n = arguments[0];
          const tr = [...document.getElementById('mcz-stock-host').shadowRoot.querySelectorAll('tbody tr')]
            .find(t => t.cells[1].textContent === n);
          return {cells: [...tr.cells].map(c => c.textContent), owned: tr.classList.contains('owned')};"""
        ra, rb, rc = (m.js(row_js, n) for n in (a_name, b_row[1], c_name))
        footer = panel()['footer']
        check(ra['owned'] and ra['cells'][2:] == ['owned', 'owned'], 'fully owned card is dimmed and marked owned (%s)' % ra)
        # In a singleton deck the 1 owned copy covers card B completely.
        check(rb['cells'][0] == '%d/%s' % (int(b_row[0]) - 1, b_row[0]) and rb['owned'] == (b_row[0] == '1'),
              'owning 1 copy: the # column shows copies to buy / in deck (%s)' % rb['cells'][:2])
        check(not rc['owned'] and '/' not in rc['cells'][0], 'proxies do not count as owned (%s)' % rc['cells'][:2])
        check('you own %d cards (not counted)' % (int(rows0[0][0]) + 1) in footer, 'footer counts owned cards')
        click_text('label', 'Not copies in my other decks')
        ra2 = m.js(row_js, a_name)  # it was checked before "Skip cards I own" went on, so results are there
        check(not ra2['owned'] and 'owned' not in ra2['cells'] and '…' not in ra2['cells'],
              'copies assigned to other decks stop counting (%s)' % ra2['cells'])
        click_text('label', 'Not copies in my other decks')
        click_text('label', 'Skip cards I own')
        check({sh: have(panel(), sh) for sh in base} == base and not m.js(row_js, a_name)['owned'],
              'turning "Skip cards I own" off restores the totals')
        check(not m.js(settings_js)['dot'], 'no dot on the gear after turning the owned settings off')

        click_text('header button', 'Settings')
        check(not m.js(settings_js)['open'], 'the gear button hides the settings again')

        click_text('header button', 'Close')
        check(panel()['hidden'], 'Close hides the panel')
        click_main_button()
        st2 = panel()
        check(not st2['hidden'] and st2['done'] and have(st2, 'Najáda') == base['Najáda'],
              'reopening shows the same results without re-checking')

        layout_js = """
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
                    + (b.getAttribute('aria-pressed') === 'true' ? ' (on)' : '')).join(' | ')};"""

        exact = sum(1 for r in st2['rows'] for c in r[2:] if '⌖' in c)
        check(exact > 0 and not any('★' in c for r in st2['rows'] for c in r), 'exact-printing mark is ⌖ (%d cells), no ★' % exact)

        before = m.js(layout_js)
        print('  floating layout:', before)
        check(before['panelWidth'] <= before['vw'] / 2, 'floating panel is at most half the window wide (%d of %d px)'
              % (before['panelWidth'], before['vw']))
        check(before['panelHeight'] <= before['vh'] / 2 + 1, 'floating panel is at most half the window tall (%d of %d px)'
              % (before['panelHeight'], before['vh']))
        check(before['barTop'] is not None and before['panelBottom'] <= before['barTop'],
              'floating panel ends above the purple deck bar (panel bottom %s, bar top %s)'
              % (before['panelBottom'], before['barTop']))
        click_text('header button', 'Dock to the side')
        d = m.js(layout_js)
        print('  docked layout:', d)
        check(d['docked'] and d['htmlMargin'] == '%dpx' % d['panelWidth'],
              'Dock: page gets a right margin as wide as the panel (%s)' % d['htmlMargin'])
        check(d['barRight'] is not None and d['barRight'] <= d['panelLeft'] + 1,
              'Dock: purple deck bar ends where the panel starts (%s <= %s)' % (d['barRight'], d['panelLeft']))
        check(d['mainRight'] is not None and d['mainRight'] <= d['panelLeft'] + 1,
              'Dock: deck content ends where the panel starts (%s <= %s)' % (d['mainRight'], d['panelLeft']))
        if a.screenshot:
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            dock_png = a.screenshot.rsplit('.', 1)[0] + '-docked.png'
            pathlib.Path(dock_png).write_bytes(base64.b64decode(png))
            print('screenshot:', dock_png)
        click_text('header button', 'Close')
        c = m.js(layout_js)
        check(c['htmlMargin'] == before['htmlMargin'] and c['moved'] == 0 and c['barRight'] == before['barRight'],
              'Close while docked gives the page its full width back')
        click_main_button()
        check(m.js(layout_js)['docked'], 'reopening keeps it docked')

        m.cmd('WebDriver:Refresh')
        for _ in range(60):
            if m.js("const h=document.getElementById('mcz-stock-btn'); return !!h && !h.classList.contains('floating');"):
                break
            time.sleep(0.5)
        click_main_button()
        st3, t_cached = wait_done(started=True)
        check(t_cached < max(3.0, t_first / 4) and have(st3, 'Najáda') == base['Najáda'],
              'after page reload, results come from the cache (%.1fs vs %.1fs first time)' % (t_cached, t_first))

        check(m.js(layout_js)['docked'], 'Dock setting is remembered after a page reload')
        click_text('header button', 'click to float')
        f = m.js(layout_js)
        check(not f['docked'] and f['htmlMargin'] == before['htmlMargin'] and f['moved'] == 0
              and f['barRight'] == before['barRight'], 'Float restores the page exactly (%s)' % f)

        # Stop: start a fresh check, hover the spinning refresh button (it turns into ⊗), click it.
        refresh_js = """
          const b = document.getElementById('mcz-stock-host').shadowRoot.querySelector('header button');
          const r = b.getBoundingClientRect(), shown = [...b.querySelectorAll('svg')]
            .filter(x => getComputedStyle(x).display !== 'none').map(x => x.getAttribute('class'));
          return {label: b.getAttribute('aria-label'), disabled: b.disabled, spinning: b.classList.contains('spinning'),
                  shown, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2)};"""
        click_text('header button', 'Refresh')
        time.sleep(4)
        rb = m.js(refresh_js)
        check(rb['spinning'] and not rb['disabled'] and rb['label'].startswith('Stop'),
              'while checking, the refresh button is a clickable "Stop checking" button')
        m.cmd('WebDriver:PerformActions', {'actions': [{'type': 'pointer', 'id': 'mouse',
              'parameters': {'pointerType': 'mouse'}, 'actions': [
                  {'type': 'pointerMove', 'duration': 0, 'origin': 'viewport', 'x': rb['x'], 'y': rb['y']}]}]})
        hovered = m.js(refresh_js)
        check(hovered['shown'] == ['i-stop'], 'hovering it shows the stop icon instead of the spinner (%s)' % hovered['shown'])
        if a.screenshot:
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            hover_png = a.screenshot.rsplit('.', 1)[0] + '-stop-hover.png'
            pathlib.Path(hover_png).write_bytes(base64.b64decode(png))
            print('screenshot:', hover_png)
        before_stop = panel()['footer']
        click_text('header button', 'Stop checking')
        st_stop, t_stop = wait_done(started=True)
        unchecked = sum(1 for r in st_stop['rows'] for c in r[2:] if c == '?')
        print('  before stop:', before_stop.splitlines()[0], '| stopped in %.1fs' % t_stop)
        print('  after stop: ', st_stop['footer'].splitlines()[0])
        check(st_stop['footer'].startswith('Stopped:') and unchecked > 0 and t_stop < 10,
              'Stop ends the check within seconds, keeps found results, marks %d unchecked cells with ?' % unchecked)
        m.cmd('WebDriver:ReleaseActions')
        check(m.js(refresh_js)['label'].startswith('Continue'), 'after stopping, the button continues the check')

        found_before = {(r[1], i): c for r in st_stop['rows'] for i, c in enumerate(r[2:]) if c != '?'}
        click_text('header button', 'Continue')
        time.sleep(0.3)
        first = panel()['footer'].splitlines()[0]
        total = int(first.split('/')[1].split()[0]) if first.startswith('Checking') else None
        st_cont, t_cont = wait_done(started=True)
        kept = all(c == found_before[(r[1], i)] for r in st_cont['rows'] for i, c in enumerate(r[2:])
                   if (r[1], i) in found_before)
        left = sum(1 for r in st_cont['rows'] for c in r[2:] if c == '?')
        print('  continue: %s -> %s (%.1fs)' % (first, st_cont['footer'].splitlines()[0], t_cont))
        check(total == unchecked, 'Continue looks up only the %s unchecked cells (progress total %s)' % (unchecked, total))
        check(kept and left == 0 and not st_cont['footer'].startswith('Stopped'),
              'Continue keeps the results found before and fills in every ? (%d left)' % left)
        check(m.js(refresh_js)['label'].startswith('Refresh'), 'once complete, the button is a full Refresh again')

        click_text('header button', 'Refresh')
        st4, t_refresh = wait_done()
        check(st4['done'] and not [r for r in st4['rows'] if 'error' in r],
              'Refresh re-checks the shops (%.1fs)' % t_refresh)

        check('just now' in st4['footer'], 'after Refresh the footer says "checked just now"')

        n_rows = len(st4['rows'])
        click_text('label', 'Skip basic lands')
        st5, _ = wait_done()
        added = [r[1] for r in st5['rows'] if r[1] not in {x[1] for x in st4['rows']}]
        check(len(st5['rows']) > n_rows and st5['done'] and not [r for r in st5['rows'] if 'error' in r],
              'unticking "Skip basic lands" checks the basics too (+%d rows: %s)' % (len(added), ', '.join(added)))
        multi_names = {r[1] for r in st5['rows'] if r[0].isdigit() and int(r[0]) > 1}
        width_js = """
          const p = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.panel');
          p.style.width = arguments[0];"""
        measure_js = """
          const b = document.getElementById('mcz-stock-host').shadowRoot.querySelector('.body');
          return { over: b.scrollWidth - b.clientWidth, wrap: b.querySelector('table').classList.contains('wrap') };"""

        def overflow():
            # Measured on a narrow panel (480 px, e.g. a ~960 px window), where long cells would overflow;
            # the panel re-fits its table on the next frame.
            m.js(width_js, '480px')
            time.sleep(0.3)
            over = m.js(measure_js)['over']
            m.js(width_js, '')
            time.sleep(0.3)
            return over
        check(multi_names and not [c for r in st5['rows'] if r[1] in multi_names for c in r[2:] if '×' in c],
              'by default, cards with several copies show the price of one copy (%s)' % ', '.join(sorted(multi_names)))
        check(overflow() <= 1, 'the table fits a narrow panel without scrolling sideways')
        check(not m.js(measure_js)['wrap'], 'on a wide panel, price cells stay on one line')
        click_text('label', 'Price for all copies')
        time.sleep(0.3)
        st6 = panel()
        multi = [r for r in st6['rows'] if r[1] in multi_names]
        print('  several copies:', multi[:3])
        check(multi and all('×' in c or c == '—' for r in multi for c in r[2:]),
              '"Price for all copies" shows what the copies cost together ("N× = …")')
        over = overflow()
        check(over <= 1, 'with "Price for all copies" the table still fits without scrolling sideways (%spx over)' % over)
        click_text('label', 'Price for all copies')
        click_text('label', 'Skip basic lands')
        check(len(panel()['rows']) == n_rows, 'ticking it again hides them')

        if a.screenshot:
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            pathlib.Path(a.screenshot).write_bytes(base64.b64decode(png))
            print('screenshot:', a.screenshot)
        print('RESULT:', 'FAIL (%d)' % len(fails) if fails else 'OK')
        return 1 if fails else 0
    finally:
        stop(profile, ff)


if __name__ == '__main__':
    sys.exit(main())
