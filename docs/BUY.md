# Buying the cards (feature spec, draft)

Goal: from the stock panel, turn the deck's needs into filled shop carts. The extension never pays or checks out;
the user finishes in the shop's own cart.

## Flow

1. **Buy** button in the panel footer (next to the cheapest-mix totals).
2. **Review step**: one row per card — shop, quantity, chosen copy, price — with live totals per shop and overall.
3. **Allocation shortcuts**: *Cheapest mix* (default), *All from Černý rytíř*, *All from Najáda*, plus a per-row
   override. Cards a shop lacks go to the other shop or are shown as missing. More shortcuts may follow.
4. **Confirm**: stock and prices are re-fetched just before filling (cached results can be 1 h old), items are
   added to each shop, and the result is reported per card: added / reduced / failed. Then each shop's cart opens.

## Decisions

- **Price rise since the check**: the item is still added, but flagged in the review/result.
- **Which copy**: the deck's exact printing when it is in stock. If a cheaper copy exists (other printing),
  the row says so (and by how much) so the user can switch.
- **Partial automation**: if a shop's cart can't be filled automatically, that shop's part is offered as a
  copyable list (and per-card links) instead. The other shop is still filled.

## Shop cart APIs (investigated 2026-11-29, read-only)

| | Černý rytíř | Najáda |
|---|---|---|
| Add | `POST eshop-api.cernyrytir.eu/api/public/basket/item/insert` `{basketUid, basketType:"STANDARD", productUid, quantity, eshopLang}` | `POST najada.games/api/v1/najada2/own-cart-items/bulk/` `{article, count}` per item; `GET own-cart-items/` reads the cart |
| Item id | `internalCards[].productUid` (in search response) | `articles[].id` (in search response) |
| Cart owner | anonymous `basketUid` in the shop's localStorage (`standard_basket_uuid`) | anonymous `sessionid` cookie |

Adapters must keep these ids on each copy (`productUid` / `articleId`).

## Live test results (2026-11-29, in the browser pane; test carts emptied afterwards)

**Černý rytíř** — works.
- `eshopLang` must be `"CZ"` (`"cs"` gives HTTP 500; so does any call on an unknown basket other than `insert`).
- Inserting with a **brand-new `basketUid`** (any UUID we generate) creates the basket: response has
  `basketItemOperationResult {operationType, requestedQuantity, actualQuantity, newAvailableQuantity}`.
  Asking for more than is in stock is clamped (requested 99, actual 4), so partial fills are reported by the API.
- Anonymous, no auth header needed. The shop stores its basket id in `localStorage.standard_basket_uuid` on
  cernyrytir.cz, so to make the user *see* the filled basket a content script on cernyrytir.cz must write our
  UUID there (or we insert into the id the page already has). Open: whether the page keeps a replaced id.

**Najáda** — works.
- `POST https://najada.games/api/v1/najada2/own-cart-items/bulk/` takes a JSON **array** `[{article, count}]`,
  answers 201 with the cart items; `GET .../own-cart-items/` then shows them (session cookie). The API host is
  `najada.games` (the `www.` host 404s). `POST .../own-cart-items/empty/` empties the cart (204).
- Still open: whether Firefox sends the `sessionid` cookie on an *extension* request (needs a Firefox run).

## Status (branch `feature/buy-cards`)

**Automatic cart filling is switched off** (`CART_FILL = false` in `src/content.js`): it did not work in the
user's own Firefox. The dialog's main button is **Copy cart**, which copies the plan as text grouped by shop. The
code below is kept for when filling is revisited (`npm run smoke -- --fill` needs `CART_FILL = true`).

Built: adapters keep `itemId`; `planCard` / `buyTotals` / `shopItems` / `shopList` in `src/logic.js`;
`fillCart` in `src/background.js`; the **Buy** dialog in `src/content.js`. Price rises and clamped quantities are
read from the shops' own cart answers; failures give the copyable list.

How the carts are filled (verified in Firefox with `npm run smoke -- --fill`, which adds one card per shop to the
throwaway profile's carts, reads them back through the shops' own pages and empties them again):
- **Najáda**: the background script POSTs to the bulk endpoint with the browser's cookies; the cart is the one the
  user's Najáda tab shows.
- **Černý rytíř**: the shop keeps its basket id in its page (localStorage + memory), so the copies are added *from
  a cernyrytir.cz tab* (`src/cr-basket.js`) to whichever basket that page uses: an open tab if there is one,
  otherwise a background tab the extension opens and closes. The page reloads itself a few times after opening, so
  the tab keeps getting the job until it reports back (top frame, one tab only: copies are never added twice).
- Cached offers from before item ids existed are ignored (`CACHE_VERSION`), which was one cause of "nothing added".

Known limits: logged-in customers (their cart follows a token held by the shop's page, so items may go to an
anonymous cart; use *Copy list*); the Černý rytíř page must load for the fill to run (45 s limit).
