// Knows whether the owner is using the page. When they aren't, the page asks their cloud for nothing, because every
// request counts. It fades while it rests, and a ripple brings it back.

import { $ } from '/ui.js';
import { fill, wave } from '/water.js';

const REST_MS = 2 * 60000; // without a touch, a key or a move of the mouse
const still = matchMedia('(prefers-reduced-motion: reduce)');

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

let stop = null; // ends the ripple that is on screen

function rest() {
  awake = false;
  stop?.();
  stop = null;
  // Shown again, so that it is above a dialog that was opened since. There is nothing to fade on the sign-in page.
  if ($('away').matches(':popover-open')) $('away').hidePopover();
  if ($('app').hidden) return;
  $('away').style.removeProperty('--hole');
  $('away').showPopover();
  if (!still.matches) fill();
}

/** The page turns to water for a moment, and gets its color back where the wave has been. */
function ripple() {
  const away = $('away');
  if (!away.matches(':popover-open')) return;
  const done = () => {
    stop = null;
    away.hidePopover();
  };
  if (still.matches) {
    const fading = away.animate({ opacity: [1, 0] }, 200);
    fading.onfinish = done;
    stop = () => fading.cancel();
    return;
  }
  const { x, y } = at || { x: innerWidth / 2, y: innerHeight / 2 };
  away.style.setProperty('--x', `${x}px`);
  away.style.setProperty('--y', `${y}px`);
  stop = wave({
    x,
    y,
    elements: [$('app'), ...document.querySelectorAll('dialog[open], #side:popover-open')],
    over: away,
    step: (reach) => away.style.setProperty('--hole', `${reach * 0.8 - 80}px`), // a little behind the front
    done,
  });
}
