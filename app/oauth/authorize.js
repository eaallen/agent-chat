// The page where the owner approves an AI app that signs in with OAuth. See server/oauth.js.

const $ = (id) => document.getElementById(id);
const asked = Object.fromEntries(new URLSearchParams(location.search));

function problem(text) {
  $('problem').textContent = text;
  $('problem').hidden = false;
}

async function start() {
  const query = new URLSearchParams({ client_id: asked.client_id || '', redirect_uri: asked.redirect_uri || '' });
  const res = await fetch(`/api/oauth/client?${query}`);
  if (res.status === 401) {
    location.replace(`/__usemycloud/login?return=${encodeURIComponent(location.pathname + location.search)}`);
    return;
  }
  const client = await res.json();
  if (!res.ok) return problem(client.error);
  $('client').textContent = client.name;
  $('returns').textContent = client.returnsTo;
  $('name').value = client.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/^-+|-+$/g, '');
  $('form').hidden = false;
}

/** Returns to the app. Some phones only open another app from a tap, so there is also a link. */
function goBack(address, allowed) {
  $('form').hidden = true;
  $('done-title').textContent = allowed ? 'Approved' : 'Not connected';
  $('back').href = address;
  $('done').hidden = false;
  location.assign(address);
}

$('name').oninput = () => {
  $('replace-row').hidden = true;
  $('replace').checked = false;
};

$('form').onsubmit = async (event) => {
  event.preventDefault();
  $('problem').hidden = true;
  const body = { ...asked, allow: event.submitter?.value !== 'deny', name: $('name').value, replace: $('replace').checked };
  const res = await fetch('/api/oauth/approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (res.ok) return goBack(data.redirect, body.allow);
  if (res.status === 409) $('replace-row').hidden = false;
  problem(data.error);
};

// Never work inside another page's frame, where a click could be tricked out of the owner.
if (window.top === window.self) start().catch(() => problem('AgentChat could not be reached. Reload the page to try again.'));
