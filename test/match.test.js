'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers');

const get = load(['src/match.js', 'src/shops/najada.js']);
const norm = get('norm');
const nameMatches = get('nameMatches');
const najadaBaseName = get('najadaBaseName');

test('norm: lower case, no accents, one kind of apostrophe, single spaces', () => {
  assert.equal(norm('  Jötun   Grunt '), 'jotun grunt');
  assert.equal(norm('Urza’s Saga'), "urza's saga");
  assert.equal(norm('Urza`s Saga'), "urza's saga");
  assert.equal(norm(undefined), '');
});

test('nameMatches: same card regardless of case and accents', () => {
  assert.equal(nameMatches('LIM-DÛL\'S VAULT', "Lim-Dûl's Vault"), true);
  assert.equal(nameMatches('Lim-Dul’s Vault', "Lim-Dûl's Vault"), true);
});

test('nameMatches: a double-faced card matches on its front face', () => {
  assert.equal(nameMatches('Delver of Secrets', 'Delver of Secrets // Insectile Aberration'), true);
  assert.equal(nameMatches('Delver of Secrets // Insectile Aberration', 'Delver of Secrets'), true);
});

test('nameMatches: a different card is not a match', () => {
  assert.equal(nameMatches('Lightning Bolt', 'Lightning Helix'), false);
  // Najáda's fuzzy search returns adventure / split cards that contain the name on their back
  assert.equal(nameMatches('Emeritus of Conflict // Lightning Bolt', 'Lightning Bolt'), false);
  // two single-faced cards with the same start are not the same card
  assert.equal(nameMatches('Fire // Ice', 'Fire'), true); // front face of a split card
  assert.equal(nameMatches('Fireball', 'Fire'), false);
});

test('najadaBaseName: drops variant notes in brackets and unifies the face separator', () => {
  assert.equal(najadaBaseName('Sol Ring (V.2 - Fantastic Four)'), 'Sol Ring');
  assert.equal(najadaBaseName('Sol Ring (Foil) (Showcase)'), 'Sol Ring');
  assert.equal(najadaBaseName('Delver of Secrets / Insectile Aberration'), 'Delver of Secrets // Insectile Aberration');
  assert.equal(najadaBaseName('Sol Ring'), 'Sol Ring');
  assert.equal(najadaBaseName(''), '');
});
