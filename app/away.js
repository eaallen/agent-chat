// Knows whether the owner is using the page. When they aren't, the page asks their cloud for nothing, because every
// request counts. It fades while it rests, and a ripple brings it back.

import { $ } from '/ui.js';

const REST_MS = 2 * 60000; // without a touch, a key or a move of the mouse
const RIPPLE_MS = 900;

let awake = !document.hidden;
let used = Date.now(); // when the owner last did something
let at = null; // where that was, as { x, y }, so the ripple starts there
let onWake = () => {};

export const isAwake = () => awake;

/** Starts watching. `back` runs each time the owner comes back. */
export function watch(back) {
  onWake = back;
  for (const type of ['pointerdown', 'pointermove', 'touchmove', 'wheel', 'keydown']) addEventListener(type, use, { capture: true, passive: true });
  addEventListener('focus', () => use());
  addEventListener('message', ({ data }) => data === 'used' && use()); // from the frame that shows code
  document.addEventListener('visibilitychange', () => (document.hidden ? rest() : use()));
  setTimeout(look, REST_MS);
}

function use(event) {
  if (document.hidden) return;
  if (event?.clientX !== undefined) {
    const before = at;
    at = { x: event.clientX, y: event.clientY };
    // Browsers also report a move when the page changes under a mouse that lies still.
    if (event.type === 'pointermove' && before?.x === at.x && before.y === at.y) return;
  } else if (!awake) at = null;
  used = Date.now();
  if (awake) return;
  awake = true;
  setTimeout(look, REST_MS);
  ripple();
  onWake();
}

function look() {
  if (!awake) return;
  const left = used + REST_MS - Date.now();
  if (left > 0) setTimeout(look, left);
  else rest();
}

// ---------- how it looks ----------

let clearing = null; // the ripple that is on screen

function rest() {
  awake = false;
  clearing?.cancel();
  clearing = null;
  // Shown again, so that it is above a dialog that was opened since. There is nothing to fade on the sign-in page.
  if ($('away').matches(':popover-open')) $('away').hidePopover();
  if (!$('app').hidden) $('away').showPopover();
}

/** Opens a hole in the veil that grows until the whole page is clear. */
function ripple() {
  const away = $('away');
  if (!away.matches(':popover-open')) return;
  const { x, y } = at || { x: innerWidth / 2, y: innerHeight / 2 };
  away.style.setProperty('--x', `${x}px`);
  away.style.setProperty('--y', `${y}px`);
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const steps = still ? { opacity: [1, 0] } : { '--hole': ['-80px', `${far + 80}px`] };
  clearing = away.animate(steps, { duration: still ? 200 : RIPPLE_MS, easing: 'ease-in-out' });
  clearing.onfinish = () => {
    clearing = null;
    away.hidePopover();
  };
}
