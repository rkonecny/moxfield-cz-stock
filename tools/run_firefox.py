#!/usr/bin/env python3
"""Open a normal Firefox window with this extension loaded (no about:debugging needed).

Uses a separate, throwaway Firefox profile, so it can run next to your usual Firefox and
nothing in your own profile is touched. The extension is gone when you close the window.
  python3 tools/run_firefox.py [url]
"""
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from ff_test import free_port, launch, new_profile, running, start_session, stop  # noqa: E402

DEFAULT_URL = 'https://moxfield.com/decks/YAC51MrA7kW1cXPsVAjTKw'


def main():
    url = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_URL
    port = free_port()
    profile = new_profile(port)
    ff = launch(profile, headless=False)
    try:
        m, _ = start_session(port, profile, url)
        # Hand the browser back: end the remote-control session but keep Firefox open.
        m.cmd('WebDriver:DeleteSession')
        m.sock.close()
        print('Firefox is open with the extension loaded. Close that Firefox window (Cmd+Q) when done.', flush=True)
        # Wait for *that* Firefox to quit, found by its profile (it may have restarted itself).
        while running(profile):
            time.sleep(1)
        print('Firefox closed.')
    except KeyboardInterrupt:
        pass
    finally:
        stop(profile, ff)


if __name__ == '__main__':
    main()
