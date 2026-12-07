# Buying the cards

From the stock panel, turn the deck's needs into filled shop carts. The extension never pays or checks out:
the user finishes in the shops' own carts.

## The Buy dialog

1. **Buy** (green, in the panel footer) opens a large dialog with one row per card: copies, card, shop, price,
   and live totals per shop and overall. It works on the results already in the panel (they can be up to an hour
   old; the shops report current prices and stock when the copies go in).
2. Shop per card: *Cheapest mix* (default), *All from Černý rytíř*, *All from Najáda*, or a shop chosen per row.
   Cards a shop lacks are shown as not covered.
3. Copies: *Deck's printing first* (default) or *Always the cheapest*. When the deck's printing is dearer than
   another copy, the row says by how much and offers the switch. **+ / −** buys more or fewer copies than the
   deck needs.
4. Hovering a card or copy shows that printing in the preview pane, with every printing in stock listed below
   it; clicking a copy line picks that printing (marked ✎).
5. **Copy cart** copies the plan as text, grouped by shop (Černý rytíř's part as a plain decklist,
   "1 Brainstorm (DSC)", which its site can take in; Najáda's with condition and prices).
6. **Add to shop carts** fills the carts (below), then reports per shop and card what was added, reduced (the
   shop has fewer now), not added, or got more expensive. Each shop has **Show cart** (brings its tab forward)
   and **Copy list**.

The plan is computed in `src/logic.js` (`planCard`, `buyTotals`, `shopItems`, `shopList`), the dialog is in
`src/content.js`.

## Filling the carts in shop tabs

A shop's cart belongs to the shop's page: Černý rytíř keeps the basket id in its page (localStorage and memory),
and for a logged-in customer both shops tie the cart to a login token that only the page holds in memory
(Černý rytíř: a Keycloak bearer token; Najáda: `authentication/authToken` in its Vuex store). So the copies are
added inside the shop's own page, with the shop's own cart code:

1. `content.js` sends `fillCart` per shop (both at once) to the background script.
2. The background script opens the shop's cart page in a new tab next to the deck (not focused) and keeps a job
   for that tab: `https://cernyrytir.cz/basket`, `https://www.najada.games/en/checkout/cart-contents`.
3. `src/shop-tab.js` (extension side, on `cernyrytir.cz` and `www.najada.games`) asks for its tab's job
   (`fillJobGet`; other tabs and frames get nothing) and hands it to `src/shop-page.js` in the page's own world.
4. `src/shop-page.js` waits for the shop's app and then calls its store:
   - Černý rytíř (Vue 3, Pinia): `useBasketStore.insertBasketItem('CZ', 'STANDARD', productUid, qty, 'INSERTED_AT')`
     per item; the answer's `basketRecord.itemList` gives the quantity in the basket and the unit price.
   - Najáda (Nuxt 2, Vuex): `dispatch('cart/insertItemToCartBulk', { articles: [{ id, count }] })`, item by item
     if the shop refuses the whole list, then `cart/refreshCart`; the cart lines give `count` and
     `effective_unit_price_czk`.

   The page uses its own basket, cookies and login, and shows the new cart at once.
5. Exactly once: the page can reload itself while it starts, and every load asks again. The copies go in only
   after the page says it is ready and the background script grants the job (`fillJobStart`, once per job).
6. The results go back (`fillJobDone`) to the dialog. The tabs stay open for checking out. Limits: the shop's app
   must start within about 20 s, and the whole fill must answer within 60 s.

The store and action names come from the shops' current front ends (found in their JavaScript bundles). If a
shop rebuilds its site, filling fails with a message and *Copy list* still works.

## Site access

The scripts on the shops run only where Firefox lets the extension in. Firefox does not grant a site permission
that an update adds to an installed extension (it does on a new install), and an extension can ask for one only
from a click in its own page. So:

- before opening a shop tab, the background script checks `permissions.contains` for the cart page's site, and if
  it is missing the result has an **Allow access** button;
- after an install or update that lacks a site, the extension opens its page `src/grant.html` by itself;
- that page lists the missing sites, and its **Allow access** button calls `permissions.request`, which shows
  Firefox's own prompt.

## Testing

- `npm test` covers the cart jobs in the background script (one job per tab, exactly once, errors, missing
  access) and `src/shop-page.js` against fake stores of both shops.
- `npm run smoke -- --fill` really fills the carts in a throwaway profile (anonymous carts): it keeps exactly one
  copy per shop and refuses to fill anything other than 2 copies, then checks the shop tabs and empties both test
  carts again, also when a check fails. Copies in a shop's cart are held back from other buyers for a while even
  when nobody sees the cart, so keep live tests to 1–2 cards.
- `npm run smoke -- --grant` takes `www.najada.games` away, checks that the access page lists it, clicks
  **Allow access** and accepts Firefox's prompt.
- A logged-in customer's cart can only be checked by hand in your own Firefox.

Test carts can be emptied with `POST https://najada.games/api/v1/najada2/own-cart-items/empty/` (with the
browser's session) and `DELETE https://eshop-api.cernyrytir.eu/api/public/basket/<basketUid>/delete`
(`basketUid` = `localStorage.standard_basket_uuid` on cernyrytir.cz).
