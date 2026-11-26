/* Card-name matching shared by the shop adapters (adapted from BulkBuy). */
'use strict';

// Lower-case, strip accents, unify apostrophes and whitespace.
function norm(s) {
  return (s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim().toLowerCase();
}

// Same card? Double-faced cards match on the front face ("Delver of Secrets" = "Delver of Secrets // Insectile Aberration").
function nameMatches(shopName, wanted) {
  const c = norm(shopName), w = norm(wanted);
  if (c === w) return true;
  const cFront = c.split(' // ')[0], wFront = w.split(' // ')[0];
  return cFront === wFront && (c.includes(' // ') || w.includes(' // '));
}
