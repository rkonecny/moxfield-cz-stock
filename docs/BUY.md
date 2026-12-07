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

**Carts are filled from shop tabs** (2026-12-07). The first attempt (background requests, CART_FILL switched
off on 2026-11-30) did not work in the user's own Firefox. The likely cause, from the shops' front-end code:
a logged-in customer's cart follows a login token that only the shop page holds in memory (Černý rytíř: a
Keycloak bearer token; Najáda: `authentication/authToken` in its Vuex store), so requests from the extension
went to some anonymous cart instead.

Now **Add to shop carts** opens each shop's cart page in a new tab next to the deck (both shops at once), and
the copies are added *in that tab, through the shop's own cart code*:
- `src/shop-tab.js` (extension side, on cernyrytir.cz and www.najada.games) asks the background script for the
  tab's job and passes it to `src/shop-page.js` (the page's own world).
- `src/shop-page.js` waits for the shop's app, then calls its store: Černý rytíř's Pinia `useBasketStore`
  `.insertBasketItem('CZ', 'STANDARD', productUid, qty, 'INSERTED_AT')`; Najáda's Vuex
  `cart/insertItemToCartBulk({ articles: [{ id, count }] })`, then `cart/refreshCart`. The page uses its own
  basket id, cookies and login token, and shows the filled cart at once.
- Exactly-once: the page may reload while it starts, and every load asks for the job again; the copies go in only
  after the page is ready and the background script grants the job (`fillJobStart`, once per job).
- The tabs stay open; the result view has **Show cart** (brings the tab forward) and **Copy list** per shop.
  **Copy cart** in the review footer still copies the whole plan as text.

Verified with `npm run smoke -- --fill` (throwaway profile, anonymous carts, exactly 2 copies: one per shop; the
script refuses to fill anything bigger): both shops reported 1 of 1 copies in the cart. Copies in a cart are held
back from other buyers for a while even when nobody sees the cart, so the script empties both test carts again,
also when a check fails. Not yet verified: a logged-in customer's cart (needs the user's own Firefox).

Plan helpers: `planCard` / `buyTotals` / `shopItems` / `shopList` in `src/logic.js`; price rises and clamped
quantities are read from the shops' own answers; failures give the copyable list.

Firefox does not grant a site permission that an update adds to an installed extension: `www.najada.games`
(where `najada.games` redirects, and where the cart page is) came with this change, so the fill first checks
`permissions.contains`. When a shop site is missing, the extension asks for it itself: its page `src/grant.html`
lists the missing sites and its **Allow access** button calls `permissions.request` (Firefox shows its own
prompt). The page opens by itself after an install or update that lacks a site, and from **Allow access** in the
Buy result view. Checked with `npm run smoke -- --grant` (takes www.najada.games away, asks, accepts the prompt).

Known limits: the shop page must load within about 20 s and answer within 60 s; the store names come from the
shops' current front ends and will break if a shop rebuilds its site (then the result says so and the copy list
remains).
