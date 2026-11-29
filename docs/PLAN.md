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

   - Cell = cheapest in-stock copy that matches the filters, plus how many are available across all matching
     copies. Setting "Price for all copies" (off by default): for cards needing several copies, show what they
     cost together instead, taking pricier copies once the cheap ones run out. Cells stay on one line; only
     when the table would scroll sideways (narrow panel) may they wrap between price and stock.
   - Hovering a shop's cell shows that shop's cheapest matching printing: drawn from our own Shadow DOM host
     exactly over Moxfield's card image (`.deckview-image-container .deckview-image-wrapper`, Moxfield's own
     readable class names; its DOM is never changed), with a caption (shop · price · condition · set). When that
     image is missing or not fully on screen (narrow window, visual view, scrolled away) it goes beside the panel.
     Hovering the card name shows the deck's printing the same way ("In deck · set #number · foil"), using
     Moxfield's own image `assets.moxfield.net/cards/card-<card.id>-normal.webp?<card.image_seq>`.
     Moxfield's CSP is only `block-all-mixed-content` (checked 2026-11-29), so Scryfall images load.
   - ✔ enough copies for the deck's quantity, ⚠ some but not enough, — none.
   - A ⌖ marks when the *exact printing* from the deck (same set) is available (not ★ — that reads as "foil").
   - Clicking a cell opens that shop's search for the card in a new tab.
4. Footer totals: "Černý rytíř: 61/75 cards, 1 840 Kč · Najáda: 70/75, 2 310 Kč", plus "Cheapest mix: 73/75 cards ·
   1 950 Kč (Černý rytíř 900 Kč + Najáda 1 050 Kč)": per card the cheapest copies at either shop, shipping ignored.
   "Checked N min ago" = when the oldest result on screen was fetched; it updates while the panel is open.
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
- Image: `https://cards.scryfall.io/normal/front/<id[0]>/<id[1]>/<scryfallId>.jpg` (`internalCards[].imageUri`
  is only a relative path like `4ED/291.jpg`).
- **Gotcha:** it returns `403 Invalid CORS request` for any `Origin` other than its own site — including
  `moz-extension://…`. Without an Origin header, or with `Origin: https://cernyrytir.cz`, it works.
  → the extension uses a `declarativeNetRequest` rule (or blocking `webRequest`, which Firefox still allows
  in MV3) to drop/rewrite `Origin` on requests to `eshop-api.cernyrytir.eu`. **Verify first.**
- Rate limited (429) → small queue, back off and retry.

### Najáda
- `GET https://najada.games/api/v1/najada2/catalog/mtg-singles/?expansion__game=40e972fe-c136-4d66-b61a-89f6be0f93d5&in_stock=true&q=<name>&o=price&limit=50&offset=0`
- No CORS headers at all → background script with host permission is fine.
- Each result: `name`, `expansion.short_code`, `image_url` (Scryfall's image; Cardmarket's for some
  products), `articles[]` with `condition` (NM/EX/…), `language_code`, `effective_price_czk`,
  `total_availability`, `additional_properties.is_foil`, `image_url` (usually null; a photo of that copy).
- Search is fuzzy (`q=Lightning Bolt` also returns "Emeritus of Conflict // Lightning Bolt") → filter by exact name.
- Stock = `total_availability`. It is the number Najáda's own site shows in brackets next to the price
  (e.g. Arcane Signet (Dwarvish), HOC: site "(4)", total 4). `immediate_availability` was 0 on all 215
  in-stock copies checked on 2026-11-26, so it is ignored. Each copy also has `per_user_limit` (8 or 12 seen
  on 2026-11-29): the most one customer may order, so stock is capped at it.

## Project layout

```
manifest.json        MV3, Firefox (browser_specific_settings.gecko.id)
src/background.js    message handler, queue, cache
src/shops/cernyrytir.js
src/shops/najada.js
src/match.js         norm(), nameMatches(), pick cheapest / sum availability
src/content.js       button + panel (CSS inline, in the Shadow DOM)
src/logic.js         deck reading, owned copies, offer filters, cheapest fill / mix (pure, unit-tested)
src/page-hook.js     page world: passes on the deck and viewer data Moxfield loads
test/                Node unit tests (node --test), no network
icons/icon.svg       extension icon
src/rules.json       declarativeNetRequest: fix Origin for cernyrytir
```

No build step — plain JS, loaded directly. `web-ext` (Mozilla's CLI, a dev dependency in package.json)
for running, linting and building; its ignore list lives under `webExt` in package.json.

## Testing

`npm test` (Node's built-in runner, no dependencies) loads the source files into a `vm` context with fake
`fetch` / `browser.storage` and checks the logic offline: `src/logic.js`, `src/match.js`, both shop adapters
against canned responses (name filtering, Najáda's order limit and paging, 429 → retry) and the background
cache (TTL, force, startup prune, errors not cached). `npm run lint` runs `web-ext lint` (AMO's validator).

`npm run smoke -- [deck_url] [--screenshot out.png] [--show] [--rows]` (`tools/smoke.js`) runs headless Firefox
with a throwaway profile via Marionette (Node's `net`, no dependencies), loads the extension as a temporary
add-on, clicks the button, prints the table and checks the panel against live data. `npm start` (`web-ext run`)
opens a normal Firefox window (throwaway profile) with the extension loaded. (Both replaced the earlier Python
helpers on 2026-11-29.)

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
- ~~Private decks~~ → planned, see "Next: private decks and owned cards" below.
- Later, maybe: "send missing cards to BulkBuy" / add to cart directly.

## Next: private decks and owned cards

Two features, one mechanism:

- **Private decks**: price your own private decks, not only public and unlisted ones.
- **Skip owned cards**: subtract the copies you already have in your Moxfield collection, so the panel
  shows only what you still need to buy. This works on any deck you open, including other people's.

### What Moxfield does (checked 2026-11-26)

- The deck page loads the deck from `GET https://api2.moxfield.com/v3/decks/all/<publicId>`.
  Our own request with `credentials: 'include'` only sends cookies; Moxfield authenticates with an
  `Authorization: Bearer …` header that its own frontend adds, so a private deck fails for us.
  *(Not yet confirmed for the deck request itself; the viewer request below definitely has the header.)*
- On **every** deck page load (whatever the deck's collection setting, own deck or someone else's)
  the page also requests `GET https://api2.moxfield.com/v2/decks/all/<publicId>/viewer`, with the
  `Authorization` header. The response holds, besides `isOwner`, `viewSettings` and so on:

  ```
  "collection": {
    "<uniqueCardId>": [            // one entry per printing / finish / condition you own
      { "name": "Asmoranomardicadaistinaculdacar", "set": "mh2", "quantity": 4,
        "assignedQuantity": 0,      // copies assigned to other decks
        "availableQuantity": 4,     // copies not assigned anywhere
        "assignedHereQuantity": 0,  // copies assigned to this deck
        "isProxy": false, "game": "paper", ... }
    ], ...
  }
  ```

  Only cards from this deck seem to be listed (3 entries in the example). There is no wishlist info.

### Approach: read the responses the page already gets

The extension never calls these endpoints itself and never sees the login token. It reads the responses
that Moxfield's own code receives.

1. **`src/page-hook.js`**: a new content script with `"world": "MAIN"` and `"run_at": "document_start"`
   (Firefox supports both since 128; we require 140). It runs inside the page before Moxfield's code and
   wraps `XMLHttpRequest` (Moxfield loads both with XHR, checked 2026-11-26; logged out there is no
   `/viewer` request at all). For responses whose URL matches `/v3/decks/all/<id>` or
   `/v2/decks/all/<id>/viewer` it adds a `load` listener and reads the response text, so the page's own
   handling is untouched, and an error in our code can't break the page (all of it in try/catch).
   - It keeps the last parsed deck and viewer JSON per deck id, and passes them to the isolated content
     script with `window.postMessage({ source: 'mcz-hook', kind: 'deck' | 'viewer', id, data })`.
   - Because `content.js` starts later (`document_idle`) and may miss the first messages, the hook also
     answers a `{ source: 'mcz-content', kind: 'ask', id }` message by sending what it has for that id.
   - Only plain card data crosses over: the hook strips everything except what we use, and never sends
     request headers.
2. **`content.js`** listens for those messages, keyed by deck id (Moxfield switches decks without
   reloading the page, so responses for other decks must not be mixed up). It treats them as untrusted
   page data: it checks the shape and only uses names, numbers and set codes (rendered with
   `textContent`, as today).
3. **Loading the deck** (`loadDeck`): use the captured deck JSON if there is one for this id (ask the hook,
   wait up to ~2 s for an in-flight request), otherwise fall back to today's own request. That still covers
   public decks if capturing ever breaks. If both fail with 401/403/404: "This deck is private. Reload the
   page and open the panel again."
4. **Owned quantities**: from the viewer JSON, add up per card name across all entries:
   - `owned = Σ quantity` (default), or, with the setting "Don't count copies used in other decks":
     `owned = Σ (availableQuantity + assignedHereQuantity)`.
   - Proxies (`isProxy`) and non-paper entries (`game !== 'paper'`) don't count.
   - Name match: Moxfield gives the same names in both responses, so plain string equality (DFCs are
     "Front // Back" in both); fall back to `norm()` from `match.js` if that turns out wrong.
5. **Panel**: each card gets `need = max(0, qty − owned)`.
   - Setting **"Skip cards I own"** (in the gear menu, off by default). When on, `evaluate()`, the ✔/⚠ marks and the totals
     use `need` instead of `qty`; the `#` column shows e.g. `2 / 4` with a tooltip "own 2 of 4".
   - Fully owned cards are shown dimmed with "owned" in the shop columns, and are not sent to the shops at
     all, which also makes the check faster. Turning the setting off fetches them on demand (generalise the existing
     "basics unchecked" logic in `render()` into "rows not checked yet").
   - The footer adds "you own N cards (not counted)".
   - No viewer data (logged out, request failed): the setting is shown disabled with an explanation, and
     everything works as today.
6. **Housekeeping**: `manifest.json` gets the second content script. No new permissions are needed: the
   hook runs in the page and Moxfield's API is the page's own. README: private decks and owned cards are
   supported when logged in. AMO: still only `websiteContent`; the collection data stays in the tab and in
   memory and is never stored or sent anywhere. The shop cache is unchanged (shops are still searched by
   card name only).

### Alternative considered

Firefox's `webRequest.filterResponseData` could read the same responses from the background script
without touching the page's `fetch`. It needs new permissions (`webRequest`, `webRequestBlocking`, host
access to `api2.moxfield.com`), and a bug in it can stall Moxfield's own loading, because the filter has to
pass every byte through. The page hook is less invasive. Keep this as the fallback if
Moxfield ever makes wrapping `fetch` unreliable.

### Steps

8. **Spike**: in Firefox, check whether Moxfield uses `fetch` or XHR, confirm the private-deck request has
   the `Authorization` header, and confirm the `/viewer` publicId matches the URL's. Then a minimal
   `page-hook.js` that only logs the two captured responses.
9. **Private decks**: messaging between hook and content script, `loadDeck` with captured data + fallback,
   deck switching without reload.
10. **Owned cards**: owned counts, the two settings, `need` in the table and totals, skipping fully owned
    cards in the shop queue.
11. **Docs and review**: README, this plan, AMO notes; re-run the smoke test on a public deck (logged
    out, so it checks the fallback path).

### Testing

The smoke test (`tools/smoke.js`) uses a throwaway, logged-out profile, so it can only check that public decks still work
and that the panel degrades cleanly without viewer data. Private decks and owned cards need a manual test
in your own logged-in Firefox (temporary add-on via `about:debugging`):

- your private deck: loads, prices shown;
- your public deck with some cards owned, setting off/on, "copies in other decks" off/on;
- someone else's public deck: owned cards subtracted;
- switching between decks without reloading: each panel shows its own deck and ownership;
- logged out: works as today, setting disabled.

### Decided

- "Skip cards I own" is off by default.
- Fully owned cards are shown dimmed.
- Wishlist: not in the viewer response, so left out.
