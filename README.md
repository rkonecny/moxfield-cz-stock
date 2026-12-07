# Moxfield CZ Stock

A Firefox extension that checks, for every card in a [Moxfield](https://moxfield.com) deck, whether it is in
stock — and for how much — at the Czech shops **[Černý rytíř](https://cernyrytir.cz)** and
**[Najáda](https://najada.games)**.

![CZ stock panel on a Moxfield deck, showing price and stock per card at Černý rytíř and Najáda](docs/screenshot.webp)

## Features

- **CZ stock** button in Moxfield's deck bar; nothing is fetched until you click it.
- Side panel with one column per shop: cheapest matching copy (or, with the "Price for all copies"
  setting, what the copies you need cost together, e.g. "4× = 120 Kč"), number of copies available, ✔ enough / ⚠ not enough / — none, and ⌖ when the deck's exact printing (same set) is in stock.
- Click a cell to open that shop's search for the card; hover it to see the cheapest copies and that
  shop's printing in place of Moxfield's card image (or beside the panel when that image is off screen).
  Hover a card name to see the printing in your deck.
- Totals per shop (cards covered and price), and a **cheapest mix**: each card bought from whichever
  shop has it cheaper (shipping not included).
- **Buy** (green button, bottom right of the panel) opens a large dialog to plan the purchase: *cheapest mix*
  (default), *all from one shop*, or a shop per card; **+ / −** per card to buy more or fewer copies than the
  deck needs; the deck's printing is taken first, and a note says when a cheaper copy exists and by how much.
  Hover a card or a copy to see that exact printing in the dialog, with every printing in stock listed below it;
  click a copy line to choose another printing for it (marked ✎). **Add to shop carts** opens each shop in a
  new tab and adds the copies to its cart there, with the shop's own cart code (so it is your cart, logged in
  or not), then reports per card what was added, reduced (the shop has fewer now) or got more expensive; each
  shop has *Show cart* and *Copy list*. **Copy cart** copies the whole plan as text instead. The extension
  never pays: you check out in the shops.
- Checks the commander(s), companion, main deck and sideboard (not the maybeboard).
- Filters, remembered between visits: condition (Near Mint only or worse conditions too), foil / non-foil,
  languages, skip basic lands.
- **Skip cards I own** (off by default): when you are logged in to Moxfield, subtract the copies in your
  Moxfield collection, so prices and totals cover only what you still need. Fully owned cards are dimmed
  and not checked. Works on other people's decks too. Optionally, copies assigned to your other decks
  don't count as owned. Proxies never count. The collection is read when the deck page loads, so after
  adding cards to your collection, **reload the deck page** for the extension to count them.
- **Dock** mode that narrows Moxfield so the panel sits beside the deck, or a compact floating panel.
- Results cached for 1 hour; **Refresh** re-checks.

Works with public and unlisted decks, and with your own private decks when you are logged in to Moxfield.

## Install

### Temporary (for development)

1. Open `about:debugging#/runtime/this-firefox` in Firefox (140 or newer).
2. Click **Load Temporary Add-on…** and choose `manifest.json` from this folder.
3. Open any deck on `moxfield.com/decks/…` and click **CZ stock**.

The add-on stays loaded until Firefox restarts.

If Firefox hasn't allowed the extension on one of the shop sites (it doesn't grant a site that an update adds),
the extension opens a page with an **Allow access** button; click it and allow it in Firefox's prompt.

### Permanent

Firefox only installs signed add-ons permanently. Sign it as *unlisted* on
[addons.mozilla.org](https://addons.mozilla.org/developers/) (for example with
[`web-ext sign`](https://extensionworkshop.com/documentation/develop/web-ext-command-reference/#web-ext-sign))
and install the resulting `.xpi`. Build the package without the development files:

```bash
npm install
```

```bash
npm run build
```

The package lands in `web-ext-artifacts/` (development files are left out by the `webExt` settings in
`package.json`).

## Development

No build step: plain JavaScript loaded directly by Firefox (Manifest V3). Node is only needed for the
development scripts below.

```
manifest.json            extension manifest
src/rules.json           declarativeNetRequest rule (sets Origin for the Černý rytíř API)
src/page-hook.js         runs in the Moxfield page: passes on the deck and collection data Moxfield loads
src/content.js           button and panel on moxfield.com (Shadow DOM), per-shop request queues
src/logic.js             deck reading, owned copies, offer filters and pricing (no DOM, unit-tested)
src/background.js        shop requests (on behalf of the content script), 1-hour cache, cart jobs for shop tabs
src/match.js             card-name normalisation and matching
src/shops/cernyrytir.js  Černý rytíř adapter (search)
src/shops/najada.js      Najáda adapter (search)
src/shop-tab.js          on the shops' sites: takes a cart job from the background script
src/shop-page.js         in the shops' pages: adds the copies with the shop's own cart code
src/grant.html, grant.js page that asks Firefox for missing shop sites
icons/icon.svg           extension icon
docs/DESIGN.md           how it works: panel, Moxfield data, shop search APIs, testing
docs/BUY.md              the Buy dialog and filling the shops' carts
test/                    unit tests (Node, no network, no Firefox)
tools/smoke.js           Firefox smoke test (Node, no dependencies)
package.json             development scripts (web-ext, tests); not part of the extension
```

After `npm install`:

| Command | What it does |
| --- | --- |
| `npm test` | unit tests: pricing and buy plans, settings, deck and collection reading, name matching, both shop adapters against canned API responses, the background cache and cart jobs, cart filling against fake shop stores. About a second, no network. |
| `npm run lint` | `web-ext lint`, the same validator addons.mozilla.org runs on upload |
| `npm run check` | both of the above |
| `npm run smoke` | the Firefox smoke test (below), about 4 minutes |
| `npm start` | `web-ext run`: Firefox with the extension, reloaded on every file change |
| `npm run build` | the package to sign |

The unit tests load the real source files into a Node `vm` context the way Firefox loads them (plain
scripts sharing one scope), with `fetch` and the `browser` APIs replaced by fakes. The content script's
UI isn't covered there; the Firefox smoke test below covers it against live data.

The smoke test runs the real panel in headless Firefox against live shop data: it loads a public deck,
clicks the button, prints the results table and checks the panel's behaviour (settings, owned cards with a
made-up collection, docking, cache, Stop/Continue, hover previews, table width):

```bash
npm run smoke -- [deck_url] [--screenshot out.png] [--show] [--rows] [--fill] [--grant]
```

It drives Firefox over its built-in Marionette protocol with Node's own `net` module, so it needs no
Selenium, geckodriver or npm packages, and it uses a throwaway profile that never touches your own.
`--show` shows the Firefox window, `--screenshot` also saves shots of the bar, the hover preview, the
docked panel and the Stop button. `--fill` really fills both shops' carts with one copy each in the
throwaway profile and empties them again (copies in a cart are held back from other buyers for a while, so it
never adds more); `--grant` checks the page that asks Firefox for a missing shop site.

Set `FIREFOX=/path/to/firefox` if Firefox is not at `/Applications/Firefox.app` (macOS default).

See [docs/DESIGN.md](docs/DESIGN.md) for how it works and the shop APIs, and [docs/BUY.md](docs/BUY.md) for
buying.

## Privacy

When you click **CZ stock**, the extension reads the open deck from Moxfield and sends the names of its cards
to the Černý rytíř and Najáda search APIs — nothing else, and nothing before you click. Nothing is sent to the
author or any other server. Settings and the 1-hour result cache are stored locally in the browser.

To support private decks and owned cards, `src/page-hook.js` runs inside the Moxfield page and reads the deck
and collection data that Moxfield's own page requests anyway (as you, when you are logged in). It passes only
card names, set codes and quantities to the extension; it never reads or stores your login token, and the
collection counts are kept in memory for the open tab only.

When you click **Add to shop carts**, the extension opens the shops' cart pages and adds the planned copies
there, through the shops' own pages (as you, when you are logged in to the shop). Its scripts on the shops'
sites do nothing else, and only in the tabs the extension opened for that.

The Černý rytíř API only answers requests whose `Origin` is its own web shop, so `src/rules.json` sets that header
on requests to `eshop-api.cernyrytir.eu` (declarativeNetRequest, limited to that one host).

## Disclaimer

Unofficial project, not affiliated with Moxfield, Černý rytíř or Najáda. It uses the shops' public web APIs,
which may change without notice. Prices and stock shown are only indicative — always check on the shop's site.

## License

[MIT](LICENSE)
