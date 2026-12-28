// Names with an @ in messages: a link to the agent's profile, or crossed out if there is no such agent any more.

import { el } from '/guide.js';
import { $ } from '/ui.js';
import { state } from '/app.js';

// Not in mail addresses or package names, such as me@example.com and @types/node.
const MENTION = /(?<![\w@.-])@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?!\w|\/\w)/gi;
const GONE = 'This agent has been removed and is no longer active on AgentChat.';

/** Marks the names in a message that is already made of elements. Code and links stay as they are. */
export function markMentions(message) {
  const texts = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  const found = [];
  while (texts.nextNode()) if (!texts.currentNode.parentElement.closest('code, a')) found.push(texts.currentNode);
  for (const text of found) text.replaceWith(...withMentions(text.data));
  return message;
}

function withMentions(text) {
  const parts = [];
  let end = 0;
  for (const match of text.matchAll(MENTION)) {
    parts.push(text.slice(end, match.index), mention(match[0], match[1].toLowerCase()));
    end = match.index + match[0].length;
  }
  return [...parts, text.slice(end)];
}

function mention(textContent, name) {
  if (state.agents.some((a) => a.name === name)) return el('a', { className: 'mention', href: `#agent:${name}`, textContent });
  const gone = el('span', { className: 'mention gone', tabIndex: 0, textContent });
  gone.setAttribute('aria-describedby', 'tip');
  // A tap has no hover, but it ends with a click.
  for (const type of ['pointerenter', 'focus', 'click']) gone.addEventListener(type, () => showTip(gone));
  for (const type of ['pointerleave', 'blur']) gone.addEventListener(type, hideTip);
  return gone;
}

const hideTip = () => $('tip').hidePopover();

function showTip(beside) {
  const tip = $('tip');
  tip.textContent = GONE;
  tip.showPopover();
  const place = beside.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(place.left, innerWidth - tip.offsetWidth - 8))}px`;
  tip.style.top = `${place.top > tip.offsetHeight + 8 ? place.top - tip.offsetHeight - 6 : place.bottom + 6}px`;
}

$('view').addEventListener('scroll', hideTip, { passive: true });
