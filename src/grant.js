/* The extension's page that asks Firefox for the shop sites it is missing (Firefox does not grant a site
 * permission that an update adds, and an extension can only ask for one from a click in its own page). */
'use strict';

const wanted = browser.runtime.getManifest().host_permissions || [];
const status = document.getElementById('status');
const button = document.getElementById('allow');

async function missing() {
  const out = [];
  for (const o of wanted) if (!(await browser.permissions.contains({ origins: [o] }))) out.push(o);
  return out;
}

function done() {
  button.hidden = true;
  status.className = 'ok';
  status.textContent = 'Done: the extension can fill your carts now. You can close this tab and try again.';
}

let lacking = [];
missing().then((m) => {
  lacking = m;
  document.getElementById('sites').replaceChildren(...m.map((o) => {
    const li = document.createElement('li');
    li.textContent = o.replace(/^https:\/\/|\/\*$/g, '');
    return li;
  }));
  if (!m.length) done();
});

button.addEventListener('click', () => {
  // Called right in the click handler: Firefox asks only from a user's action.
  browser.permissions.request({ origins: lacking }).then((granted) => {
    if (granted) { done(); return; }
    status.className = 'err';
    status.textContent = 'Firefox did not allow it. Without this access the carts can only be copied as a list.';
  }, (e) => { status.className = 'err'; status.textContent = String((e && e.message) || e); });
});
