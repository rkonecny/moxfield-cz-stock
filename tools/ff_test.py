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
PORT = 2839
DEFAULT_DECK = 'https://moxfield.com/decks/YAC51MrA7kW1cXPsVAjTKw'


class Marionette:
    def __init__(self, port):
        for _ in range(100):
            try:
                self.sock = socket.create_connection(('127.0.0.1', port), timeout=5)
                break
            except OSError:
                time.sleep(0.3)
        else:
            raise SystemExit('Firefox did not open Marionette port %d' % port)
        self.sock.settimeout(180)
        self.buf = b''
        self.id = 0
        self._read()  # handshake

    def _read(self):
        while b':' not in self.buf:
            self.buf += self.sock.recv(65536)
        n, rest = self.buf.split(b':', 1)
        n = int(n)
        while len(rest) < n:
            rest += self.sock.recv(65536)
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
    a = ap.parse_args()

    profile = tempfile.mkdtemp(prefix='mcz-ff-')
    pathlib.Path(profile, 'user.js').write_text(
        'user_pref("marionette.port", %d);\n'
        'user_pref("browser.shell.checkDefaultBrowser", false);\n'
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n' % PORT)
    args = [FIREFOX, '--marionette', '-no-remote', '-profile', profile]
    if not a.show:
        args.append('--headless')
    ff = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        m = Marionette(PORT)
        m.cmd('WebDriver:NewSession', {'capabilities': {}})
        print('add-on:', m.cmd('Addon:Install', {'path': str(ROOT), 'temporary': True}).get('value'))
        m.cmd('WebDriver:Navigate', {'url': a.deck})

        button = None
        for _ in range(60):
            button = m.js("""
              const h = document.getElementById('mcz-stock-btn');
              if (!h || h.classList.contains('floating')) return null;  // wait until it sits in the bar
              const b = h.shadowRoot.querySelector('.btn').getBoundingClientRect();
              const bar = h.parentElement.getBoundingClientRect();
              return {text: h.shadowRoot.querySelector('.btn').textContent, inBar: true,
                      offCenterPx: Math.round(((b.top + b.bottom) - (bar.top + bar.bottom)) / 2)};""")
            if button:
                break
            time.sleep(0.5)
        print('button:', button)
        if not button:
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
        m.js("document.getElementById('mcz-stock-btn').shadowRoot.querySelector('.btn').click();")

        end = time.time() + a.timeout
        state = None
        while time.time() < end:
            state = m.js("""
              const r=document.getElementById('mcz-stock-host').shadowRoot;
              const f=r.querySelector('footer'); const b=r.querySelector('.body');
              return {footer: f ? f.textContent : '', body: b ? b.innerText.slice(0, 300) : '',
                      rows: [...r.querySelectorAll('tbody tr')].map(tr => [...tr.cells].map(c => c.textContent))};""")
            m_ = state['footer'].split(' / ')
            if len(m_) == 2 and m_[0] == m_[1].split(' ')[0] and state['rows']:
                break
            if not state['rows'] and 'HTTP' in state['body']:
                break
            time.sleep(1)
        print('footer:', state['footer'] or state['body'])
        for row in state['rows']:
            print('  ' + ' | '.join(row))
        if a.screenshot:
            png = m.cmd('WebDriver:TakeScreenshot', {'full': False}).get('value')
            pathlib.Path(a.screenshot).write_bytes(base64.b64decode(png))
            print('screenshot:', a.screenshot)
        errors = [r for r in state['rows'] if r and ('HTTP' in r[-1] or 'Error' in r[-1])]
        print('RESULT:', 'FAIL (%d errors)' % len(errors) if errors or not state['rows'] else 'OK')
        return 1 if errors or not state['rows'] else 0
    finally:
        ff.terminate()
        try:
            ff.wait(10)
        except subprocess.TimeoutExpired:
            ff.kill()
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
