#!/usr/bin/env python3
"""Open a normal Firefox window with this extension loaded (no about:debugging needed).

Uses a separate, throwaway Firefox profile, so it can run next to your usual Firefox and
nothing in your own profile is touched. The extension is gone when you close the window.
  python3 tools/run_firefox.py [url]
"""
import pathlib
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from ff_test import FIREFOX, PORT, ROOT, Marionette  # noqa: E402

DEFAULT_URL = 'https://moxfield.com/decks/YAC51MrA7kW1cXPsVAjTKw'


def main():
    url = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_URL
    profile = tempfile.mkdtemp(prefix='mcz-ff-')
    pathlib.Path(profile, 'user.js').write_text(
        'user_pref("marionette.port", %d);\n'
        'user_pref("browser.shell.checkDefaultBrowser", false);\n'
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);\n'
        'user_pref("browser.aboutwelcome.enabled", false);\n' % PORT)
    ff = subprocess.Popen([FIREFOX, '--marionette', '-no-remote', '-profile', profile],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        m = Marionette(PORT)
        m.cmd('WebDriver:NewSession', {'capabilities': {}})
        m.cmd('Addon:Install', {'path': str(ROOT), 'temporary': True})
        m.cmd('WebDriver:Navigate', {'url': url})
        # Hand the browser back: end the remote-control session but keep Firefox open.
        m.cmd('WebDriver:DeleteSession')
        m.sock.close()
        print('Firefox is open with the extension loaded. Close that Firefox window (Cmd+Q) when done.')
        ff.wait()
    except KeyboardInterrupt:
        ff.terminate()
    finally:
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == '__main__':
    main()
