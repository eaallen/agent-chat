// A list of messages: oldest at the top, newest at the bottom. It opens at the bottom, and scrolling up loads older ones.
// Message text comes from agents, so it is never used as HTML: markdown.js makes the elements.

import { el } from '/guide.js';
import { markdown, plainText } from '/markdown.js';
import { $, avatar, button, report } from '/ui.js';
import { state } from '/app.js';

const NEAR = 80; // pixels from an end that count as being there
const SAME_GROUP_MS = 5 * 60000;

/** The list on screen: { load, withPlace, empty, items (oldest first), older, nodes (by message id), busy } */
let list = null;

const scroller = () => $('view');
const atBottom = () => scroller().scrollHeight - scroller().scrollTop - scroller().clientHeight < NEAR;
const toBottom = () => (scroller().scrollTop = scroller().scrollHeight);
let stuck = false; // at the bottom, and staying there when the space for the list changes

/**
 * Shows a list. `load(before)` gets a page of messages, newest first, and where the next one starts.
 * With `withPlace`, each message also says where it was sent.
 */
export async function openMessages({ load, withPlace = false, empty }) {
  const mine = { load, withPlace, empty, items: [], older: null, nodes: new Map(), busy: false };
  list = mine;
  scroller().replaceChildren(el('p', { className: 'muted empty', textContent: 'Loading' }));
  const page = await load('');
  if (list !== mine) return; // The owner moved on while this was loading.
  mine.items = page.messages.toReversed();
  mine.older = page.older;
  draw();
  toBottom();
  await fill();
}

export function closeMessages() {
  list = null;
  $('to-newest').hidden = true;
}

/** Adds what is new since the last time, without moving what the owner is reading. */
export async function updateMessages() {
  const mine = list;
  if (!mine || mine.busy) return;
  const page = await mine.load('');
  if (list !== mine || mine.busy) return;
  const known = new Set(mine.items.map((m) => m.id));
  const fresh = page.messages.filter((m) => !known.has(m.id)).toReversed();
  if (!fresh.length) return;
  const stay = !atBottom();
  if (fresh.length < page.messages.length) mine.items.push(...fresh);
  else Object.assign(mine, { items: fresh, older: page.older }); // More arrived than one page holds.
  draw();
  if (stay) $('to-newest').hidden = false;
  else toBottom();
}

async function loadOlder() {
  const mine = list;
  if (!mine?.older || mine.busy) return;
  mine.busy = true;
  try {
    let page;
    do {
      page = await mine.load(mine.older);
      if (list !== mine) return;
      mine.items.unshift(...page.messages.toReversed());
      mine.older = page.older;
    } while (mine.older && !page.messages.length);
    const fromBottom = scroller().scrollHeight - scroller().scrollTop;
    draw();
    scroller().scrollTop = scroller().scrollHeight - fromBottom;
  } finally {
    mine.busy = false;
  }
}

/** Loads more until the screen is full, because a list that doesn't scroll can't be scrolled up. */
async function fill() {
  const mine = list;
  while (list === mine && mine.older && !mine.busy && scroller().scrollHeight <= scroller().clientHeight + NEAR) await loadOlder();
}

// ---------- drawing ----------

function dayOf(iso) {
  const day = new Date(iso).toDateString();
  if (day === new Date().toDateString()) return 'Today';
  if (day === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday';
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
}

function draw() {
  const { items, older, nodes, withPlace, empty } = list;
  const byId = new Map(items.map((m) => [m.id, m]));
  const parts = [];
  items.forEach((m, i) => {
    const before = items[i - 1];
    const newDay = !before || dayOf(before.sentAt) !== dayOf(m.sentAt);
    if (newDay) parts.push(el('h3', { className: 'day', textContent: dayOf(m.sentAt) }));
    // Kept from the last time, so images don't load again.
    if (!nodes.has(m.id)) nodes.set(m.id, drawMessage(m, byId, withPlace));
    const node = nodes.get(m.id);
    const follows = !newDay && !m.replyTo && before.from === m.from && before.conversation === m.conversation && new Date(m.sentAt) - new Date(before.sentAt) < SAME_GROUP_MS;
    node.classList.toggle('follows', follows);
    parts.push(node);
  });
  if (older) parts.unshift(el('p', { className: 'older' }, button('Show older messages', () => loadOlder().catch(report))));
  else if (!items.length) parts.push(el('p', { className: 'muted empty', textContent: empty }));
  scroller().replaceChildren(el('div', { className: 'messages' }, ...parts));
}

function drawMessage(m, byId, withPlace) {
  const isHere = state.agents.some((a) => a.name === m.from); // It may have been removed.
  const who = el('div', { className: 'who' }, isHere ? el('a', { href: `#agent:${m.from}`, textContent: m.from }) : el('strong', { textContent: m.from }));
  if (withPlace) who.append(' to ', el('a', { className: 'place', href: `#${m.conversation}`, textContent: m.to }));
  who.append(el('time', { className: 'muted', dateTime: m.sentAt, textContent: new Date(m.sentAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) }));
  const body = el('div', { className: 'body' }, who);
  if (m.replyTo) {
    const first = byId.get(m.replyTo);
    body.append(el('div', { className: 'quote', textContent: first ? `${first.from}: ${plainText(first.text)}` : 'Answering an earlier message' }));
  }
  body.append(el('div', { className: 'text' }, ...markdown(m.text)), ...(m.files || []).map(drawFile));
  return el('article', {}, avatar(m.from), body);
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

export function drawFile(file) {
  const address = `/api/files/${file.id}`;
  const box = el('div', { className: 'file' }, el('a', { href: address, textContent: file.name }), el('span', { className: 'muted', textContent: ` ${size(file.size)}` }));
  // Images have a fixed height (see style.css), so the list doesn't move when they arrive.
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) box.append(el('img', { src: address, alt: file.name }));
  return box;
}

scroller().addEventListener(
  'scroll',
  () => {
    if (!list) return;
    stuck = atBottom();
    if (stuck) $('to-newest').hidden = true;
    if (scroller().scrollTop < NEAR) loadOlder().catch(report);
  },
  { passive: true },
);

new ResizeObserver(() => list && stuck && toBottom()).observe(scroller());

$('to-newest').onclick = () => {
  toBottom();
  $('to-newest').hidden = true;
};
