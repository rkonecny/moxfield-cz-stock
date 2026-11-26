# Moxfield → CZ stock (Firefox extension)

On a Moxfield deck page, on request, show for each card whether it is in stock
(and for how much) at **Černý rytíř** (cernyrytir.cz) and **Najáda** (najada.games).

## User experience

1. Open any deck on `moxfield.com/decks/<id>`.
2. A floating **"CZ stock"** button appears (right edge, vertically centred, so it doesn't depend on Moxfield's layout).
3. Click it → a side panel opens listing the deck's cards with one column per shop:

   | Qty | Card | Černý rytíř | Najáda |
   |---|---|---|---|
   | 4 | Lightning Bolt | **12 Kč** · 7 ks ✔ | **49 Kč** · 18 ks ✔ |
   | 1 | Ragavan | — | **1 290 Kč** · 1 ks ⚠ (need 1, have 1) |

   - Cell = cheapest in-stock copy that matches the filters, plus how many are available across all matching copies.
   - ✔ enough copies for the deck's quantity, ⚠ some but not enough, — none.
   - A ⌖ marks when the *exact printing* from the deck (same set) is available (not ★ — that reads as "foil").
   - Clicking a cell opens that shop's search for the card in a new tab.
4. Footer totals: "Černý rytíř: 61/75 cards, 1 840 Kč · Najáda: 70/75, 2 310 Kč".
5. Panel filters (remembered): boards (main + commander + sideboard by default, maybeboard off),
   conditions (**Near Mint only** by default; checkbox "Include worse conditions" adds
   LP/PL on Černý rytíř and EX/GD/… on Najáda), foil (**foil + non-foil** by default, cheapest wins;
   settings can switch to non-foil only or foil only), languages (**English only** by default; settings
   can add other languages), "skip basic lands" (on). Maybeboard is never included.
6. **Dock / Float** button in the panel header (remembered): docked, the page gets narrower so the panel sits
   beside Moxfield instead of covering it (fixed elements like the purple bar are narrowed/moved too).
7. Results are cached for ~1 hour so reopening the panel is instant; a **Refresh** button re-checks.

Nothing is fetched until the button is clicked.

## Architecture

```
moxfield.com tab                         extension background script
┌─────────────────────────┐   message    ┌──────────────────────────────┐
│ content script          │ ───────────► │ shop adapters                │
│  - reads deck JSON from │              │  - cernyrytir.js  (POST API) │
│    Moxfield API         │ ◄─────────── │  - najada.js      (GET API)  │
│  - renders panel        │   results    │  - queue: ≤3 parallel/shop   │
│    (Shadow DOM)         │              │  - cache (storage.local)     │
└─────────────────────────┘              └──────────────────────────────┘
```

- **Content script** (`moxfield.com/decks/*`): reads the deck from
  `https://api2.moxfield.com/v3/decks/all/<publicId>` (same-origin for the page, works for public decks;
  verified). Each card gives `name`, `set`, `scryfall_id`, `quantity`, `isFoil`.
  The panel lives in a Shadow DOM so Moxfield's CSS can't break it.
- **Background script**: does all shop requests (content scripts can't — CORS), one adapter per shop
  returning a common shape:
  `{ shop, name, set, foil, condition, language, priceCzk, available, url }`.
- **Matching**: by card name (front face for DFCs, accent/apostrophe-normalised — reuse `norm()` /
  `nameMatches()` from BulkBuy). Exact-printing flag via `scryfall_id` / set code.

## Shop APIs (verified 2026-11-26)

### Černý rytíř
- `POST https://eshop-api.cernyrytir.eu/api/public/card/list?eshop_mode=STANDARD`, body as in BulkBuy's `searchCard()`.
- Results include `name`, `scryfallId`, `eshopCardId.internalCardsFoil`, and `internalCards[]` with
  `condition`, `language`, `priceSell` / `priceSellDiscounted`, `availEshopQty`.
- **Gotcha:** it returns `403 Invalid CORS request` for any `Origin` other than its own site — including
  `moz-extension://…`. Without an Origin header, or with `Origin: https://cernyrytir.cz`, it works.
  → the extension uses a `declarativeNetRequest` rule (or blocking `webRequest`, which Firefox still allows
  in MV3) to drop/rewrite `Origin` on requests to `eshop-api.cernyrytir.eu`. **Verify first.**
- Rate limited (429) → small queue, back off and retry.

### Najáda
- `GET https://najada.games/api/v1/najada2/catalog/mtg-singles/?expansion__game=40e972fe-c136-4d66-b61a-89f6be0f93d5&in_stock=true&q=<name>&o=price&limit=50&offset=0`
- No CORS headers at all → background script with host permission is fine.
- Each result: `name`, `expansion.short_code`, `image_url` (contains the Scryfall id), `articles[]` with
  `condition` (NM/EX/…), `language_code`, `effective_price_czk`, `total_availability`,
  `additional_properties.is_foil`.
- Search is fuzzy (`q=Lightning Bolt` also returns "Emeritus of Conflict // Lightning Bolt") → filter by exact name.
- Stock = `total_availability`. It is the number Najáda's own site shows in brackets next to the price
  (e.g. Arcane Signet (Dwarvish), HOC: site "(4)", total 4). `immediate_availability` was 0 on all 215
  in-stock copies checked on 2026-11-26, so it is ignored.

## Project layout

```
manifest.json        MV3, Firefox (browser_specific_settings.gecko.id)
src/background.js    message handler, queue, cache
src/shops/cernyrytir.js
src/shops/najada.js
src/match.js         norm(), nameMatches(), pick cheapest / sum availability
src/content.js       button + panel (CSS inline, in the Shadow DOM)
icons/icon.svg       extension icon
src/rules.json       declarativeNetRequest: fix Origin for cernyrytir
```

No build step — plain JS, loaded directly. `web-ext` (Mozilla's CLI) for running, linting and signing.

## Testing

`python3 tools/ff_test.py [deck_url] [--screenshot out.png] [--show]` runs headless Firefox with a
throwaway profile via Marionette, loads the extension as a temporary add-on, clicks the button and prints the table.
`python3 tools/run_firefox.py [url]` opens a normal Firefox window (throwaway profile) with the extension loaded.

## Milestones

1. ✅ **Skeleton:** manifest + content script that shows the button on deck pages; loads via `about:debugging`.
2. ✅ **Prove the risky bit:** background fetch to Černý rytíř works with the Origin rule
   (`src/rules.json`, declarativeNetRequest — verified in Firefox 159, 121/121 cards checked without errors).
3. ✅ Read deck from Moxfield, list cards in the panel.
4. ✅ Černý rytíř adapter + matching.
5. ✅ Najáda adapter (names cleaned of printing suffixes like "(V.2 - …)", "/" → "//", Art Series and tokens excluded).
6. ✅ Totals, filters, cache, links. Settings re-filter loaded results without new requests; 1-hour cache in
   `storage.local` (Refresh bypasses it); ⌖ = deck's exact set available; hover a cell for the cheapest copies.
   Najáda runs 6 requests at a time, Černý rytíř 3 → a 121-card deck takes ~37 s the first time, 0.4 s from cache.
7. Sign as **unlisted** on addons.mozilla.org → permanent `.xpi` install.

## Decisions to confirm

- ~~Default conditions~~ → decided: NM only, option to include worse conditions.
- ~~Language~~ → decided: English only, other languages optional in settings.
- ~~Foil~~ → decided: foil + non-foil, cheapest wins; switchable in settings.
- ~~Maybeboard~~ → decided: left out.
- Private decks: Moxfield needs your login token for those — support later if needed.
- Later, maybe: "send missing cards to BulkBuy" / add to cart directly.
