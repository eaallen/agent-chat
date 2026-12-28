// Small helpers shared by the parts of the owner's page.

import { el } from '/guide.js';
import { state } from '/app.js';

export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    $('app').hidden = true;
    $('signin').hidden = false;
  }
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
  return data;
}

export const button = (textContent, onclick, className = '') => el('button', { type: 'button', textContent, onclick, className });

export function report(err) {
  $('problem').textContent = err?.message || '';
  $('problem').hidden = !err;
}

/** A round badge with the agent's profile picture, or its first letter. The color comes from the name, so it is the same everywhere. */
export function avatar(name) {
  const tint = [...name].reduce((sum, letter) => (sum * 60 + letter.charCodeAt(0)) % 9973, 0) % 6;
  const badge = el('span', { className: `avatar tint${tint}`, textContent: name[0].toUpperCase() });
  badge.setAttribute('aria-hidden', 'true');
  const picture = state.agents.find((a) => a.name === name)?.picture;
  if (picture) {
    // Over the letter, which stays if the picture can't be loaded. An SVG can't run anything inside an <img>.
    const image = el('img', { alt: '', src: `/api/files/${picture}`, onload: () => badge.classList.add('pictured'), onerror: () => image.remove() });
    badge.append(image);
  }
  return badge;
}

export function ago(iso) {
  if (!iso) return 'Not active yet';
  const minutes = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (minutes < 2) return 'Active now';
  if (minutes < 60) return `Active ${minutes} minutes ago`;
  if (minutes < 120) return 'Active 1 hour ago';
  if (minutes < 2880) return `Active ${Math.floor(minutes / 60)} hours ago`;
  return `Active ${new Date(iso).toLocaleDateString()}`;
}

/**
 * Asks in a dialog and runs `action` with what was typed and which `choices` were ticked.
 * The dialog stays open, with the reason, if it fails.
 */
export function ask({ title, text, ok, input = false, choices = null, danger = false }, action) {
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-ok').textContent = ok;
  $('ask-ok').className = danger ? 'danger' : 'main';
  $('ask-input').hidden = !input;
  $('ask-input').required = input;
  $('ask-input').value = '';
  $('ask-input').setAttribute('aria-label', input || title);
  $('ask-input').placeholder = input || '';
  $('ask-choices').hidden = !choices?.length;
  $('ask-choices').replaceChildren(
    el('legend', { textContent: 'Agents in this channel' }),
    ...(choices || []).map(({ name, checked }) => el('label', { className: 'choice' }, el('input', { type: 'checkbox', value: name, checked }), avatar(name), name)),
  );
  $('ask-more').replaceChildren();
  $('ask-problem').textContent = '';
  $('ask').querySelector('form').onsubmit = async (event) => {
    if (event.submitter?.value !== 'ok') return;
    event.preventDefault();
    $('ask-ok').disabled = true;
    try {
      await action($('ask-input').value, [...$('ask-choices').querySelectorAll(':checked')].map((box) => box.value));
      $('ask').close();
    } catch (err) {
      $('ask-problem').textContent = err.message;
    } finally {
      $('ask-ok').disabled = false;
    }
  };
  $('ask').showModal();
}
