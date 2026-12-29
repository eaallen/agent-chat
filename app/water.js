// Makes the page look like water that something fell into. A picture says for each point how far, and which way, the wave
// moves what is behind it, and an SVG filter bends the page by it. The picture is made once and grows with the wave.

const SIZE = 512; // of the pictures, which are stretched
const WAVES = 3.2; // from the middle to the front
const DEPTH = 40; // how far the page bends, in pixels, twice over
const LAST_MS = 1700;
const SVG = 'http://www.w3.org/2000/svg';

/** How steep the water is at a distance from the middle, where 1 is the front: -1 to 1. Calm in the middle and at the front. */
function slope(distance) {
  if (distance >= 1) return 0;
  const strength = Math.sin(Math.PI * distance ** 1.8) ** 1.2;
  return strength * Math.sin(2 * Math.PI * WAVES * (1 - distance));
}

function picture(colorOf) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const context = canvas.getContext('2d');
  const image = context.createImageData(SIZE, SIZE);
  for (let i = 0; i < SIZE * SIZE; i++) {
    const x = ((i % SIZE) + 0.5) / (SIZE / 2) - 1;
    const y = (Math.floor(i / SIZE) + 0.5) / (SIZE / 2) - 1;
    const distance = Math.hypot(x, y);
    const steep = slope(distance) / (distance || 1);
    image.data.set(colorOf(steep * x, steep * y), i * 4);
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

let made = null; // { bend, light }

function pictures() {
  // Red is how far to the side, green how far down, and the middle value is not at all.
  const bend = picture((x, y) => [128 + 127 * x, 128 + 127 * y, 128, 255]).toDataURL();
  // Light from the top left: slopes that face it shine, and the others are in shadow.
  const light = picture((x, y) => {
    const lit = -(x + y) / Math.SQRT2;
    return lit > 0 ? [255, 255, 255, 150 * lit] : [0, 25, 35, -80 * lit];
  });
  light.className = 'light';
  return { bend, light };
}

/** Makes the pictures ahead of time, so that the wave can start at once. */
export const fill = () => (made ??= pictures());

const node = (tag, attributes, ...children) => {
  const made = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
  made.append(...children);
  return made;
};

/** The filter that bends one element. Returns { move, remove }. */
function bending(element, index) {
  const box = element.getBoundingClientRect();
  const image = node('feImage', { href: fill().bend, preserveAspectRatio: 'none', result: 'wave' });
  const bend = node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', xChannelSelector: 'R', yChannelSelector: 'G' });
  const filter = node(
    'filter',
    { filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', x: 0, y: 0, width: box.width, height: box.height, 'color-interpolation-filters': 'sRGB' },
    node('feFlood', { 'flood-color': 'rgb(128 128 128)', result: 'calm' }), // around the picture
    image,
    node('feMerge', { result: 'map' }, node('feMergeNode', { in: 'calm' }), node('feMergeNode', { in: 'wave' })),
    bend,
  );
  const svg = node('svg', { width: 0, height: 0, style: 'position: absolute', 'aria-hidden': 'true' }, filter);
  document.body.append(svg);
  let moves = 0;
  return {
    move(x, y, reach, depth) {
      const place = { x: x - box.left - reach, y: y - box.top - reach, width: 2 * reach, height: 2 * reach };
      for (const [name, value] of Object.entries(place)) image.setAttribute(name, value);
      bend.setAttribute('scale', depth);
      // Safari's engine only sees that the picture moved when the filter has a new name.
      filter.id = `water${index}-${++moves}`;
      element.style.filter = `url(#${filter.id})`;
    },
    remove() {
      element.style.filter = '';
      svg.remove();
    },
  };
}

// Safari draws what scrolls by itself, and then the filter around it doesn't bend it.
const drawsScrollersApart = /AppleWebKit/.test(navigator.userAgent) && !/Chrome\//.test(navigator.userAgent);
const SCROLLS = ['wheel', 'touchmove', 'pointerdown', 'keydown'];

/** Keeps what scrolls inside `elements` still, until the owner wants to scroll. Returns a way to let go. */
function hold(elements) {
  const held = elements
    .flatMap((element) => [element, ...element.querySelectorAll('#proposals, #side, #view, #file-content, pre, .wide')])
    .filter((one) => one.scrollHeight > one.clientHeight || one.scrollWidth > one.clientWidth)
    .filter((one) => /auto|scroll/.test(getComputedStyle(one).overflow));
  for (const one of held) Object.assign(one.style, { overflow: 'hidden', scrollbarGutter: one.scrollHeight > one.clientHeight ? 'stable' : '' });
  const release = () => {
    for (const one of held) Object.assign(one.style, { overflow: '', scrollbarGutter: '' });
    for (const type of SCROLLS) removeEventListener(type, release, true);
  };
  for (const type of SCROLLS) addEventListener(type, release, { capture: true, passive: true });
  return release;
}

/**
 * A wave from a point through `elements`. The light goes into `over`, which lies above them. `step(reach)` runs for each
 * frame with how far the front is, and `done` at the end. Returns a way to stop it early.
 */
export function wave({ x, y, elements, over, step, done }) {
  const { light } = fill();
  const bent = elements.map(bending);
  const release = drawsScrollersApart ? hold(elements) : () => {};
  over.append(light);
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const start = performance.now();
  let request = 0;
  const stop = () => {
    cancelAnimationFrame(request);
    for (const one of bent) one.remove();
    light.remove();
    release();
  };
  const frame = (now) => {
    const time = Math.min(Math.max((now - start) / LAST_MS, 0), 1);
    if (time === 1) {
      stop();
      return done();
    }
    const reach = 20 + far * 1.7 * (1 - (1 - time) ** 1.7);
    const strength = Math.min(1, time * 12) * (1 - time) ** 1.3; // It calms down on its way.
    for (const one of bent) one.move(x, y, reach, Math.min(DEPTH, reach / 8) * strength); // Deeper would tear a small wave.
    light.style.transform = `translate(${x - SIZE / 2}px, ${y - SIZE / 2}px) scale(${(2 * reach) / SIZE})`;
    light.style.opacity = strength;
    step(reach);
    request = requestAnimationFrame(frame);
  };
  frame(start);
  return stop;
}
