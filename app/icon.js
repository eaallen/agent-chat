// The anvil and hammer in the browser tab and beside the name. The hammer strikes when there is something new.
// Browsers don't animate a tab's icon by themselves, so each step of the swing is a picture of its own.

const SWING = [18, 24, 26, 20, 8, 0, 0, 10]; // how far the hammer is raised, in degrees
const STEP_MS = 70;
const BLOWS = 3;

const drawing = await (await fetch('/favicon.svg')).text();
const picture = (angle) => {
  const step = drawing.replace('rotate(18 ', `rotate(${angle} `).replace('opacity="0"', `opacity="${angle === 0 ? 1 : 0}"`);
  return `data:image/svg+xml,${encodeURIComponent(step)}`;
};
const steps = SWING.map(picture);
const still = matchMedia('(prefers-reduced-motion: reduce)');
let timer = 0;

function put(address) {
  document.querySelector('link[rel="icon"]').href = address;
  for (const logo of document.querySelectorAll('img.logo')) logo.src = address;
}

/** A few blows of the hammer, unless the owner's device asks for less motion. */
export function strike() {
  if (timer || still.matches) return;
  let step = 0;
  timer = setInterval(() => {
    put(steps[step % steps.length]);
    step += 1;
    if (step <= steps.length * BLOWS) return;
    clearInterval(timer);
    timer = 0;
  }, STEP_MS);
}
