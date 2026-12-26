// Ouroboros site: copy buttons and the loop demo.

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

// Copy the install commands.
for (const button of document.querySelectorAll('[data-copy]')) {
  const label = button.querySelector('[data-copy-label]');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      label.textContent = 'Copied';
      button.classList.add('done');
    } catch {
      label.textContent = 'Select and copy';
    }
    setTimeout(() => { label.textContent = 'Copy'; button.classList.remove('done'); }, 1800);
  });
}

// The loop: the ring fills from station to station, and each station shows one frame.
const STEP_MS = 3400;
const TRAVEL = 0.4; // share of a step spent filling the arc; the rest dwells on the station
const PER_ARC = 9;
const ring = document.querySelector('[data-ring]');
const stations = [...document.querySelectorAll('.station')];
const frames = [...document.querySelectorAll('[data-frame]')];
const arcs = [[], [], [], []];
let current = -1;
let start = performance.now();
let paused = false;

// Arc i goes from station i to the next one: green outside until the lesson is saved and
// loaded, orange inside on the way back, when a session uses it.
for (let arc = 0; ring && arc < 4; arc++) {
  for (let i = 0; i < PER_ARC; i++) {
    const deg = -90 + arc * 90 + 19 + (i * 52) / (PER_ARC - 1);
    const used = arc === 3;
    const size = 16 + 20 * Math.abs(Math.sin((arc * PER_ARC + i) * 2.4));
    const [from, to] = used ? [158, 158 - size * 0.8] : [172, 172 + size];
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    const [x, y] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
    for (const [k, v] of Object.entries({ x1: x * from, y1: y * from, x2: x * to, y2: y * to })) line.setAttribute(k, v.toFixed(1));
    if (used) line.classList.add('used');
    ring.append(line);
    arcs[arc].push(line);
  }
}

/** Fill the ring up to `position` (0 to 4, in arcs). */
function fill(position) {
  arcs.flat().forEach((line, i) => line.classList.toggle('on', i < position * PER_ARC));
}
function show(step) {
  if (step === current) return;
  current = step;
  stations.forEach((s, i) => s.setAttribute('aria-pressed', String(i === step)));
  frames.forEach((f, i) => { f.hidden = i !== step; });
}
function tick(now) {
  if (paused) return;
  const t = (now - start) / STEP_MS;
  const step = Math.floor(t) % 4;
  const move = Math.min((t - Math.floor(t)) / TRAVEL, 1);
  // The last arc closes the loop while its own frame shows; the others lead into theirs.
  fill(step === 0 ? 0 : step === 3 ? 2 + 2 * move : step - 1 + move);
  show(step);
  requestAnimationFrame(tick);
}

stations.forEach((s, i) => s.addEventListener('click', () => {
  paused = true;
  show(i);
  fill(i === 3 ? 4 : i);
}));

if (ring && stations.length) {
  if (reduced.matches) {
    paused = true;
    show(3);
    fill(4);
  } else {
    requestAnimationFrame(tick);
  }
}

// Sticky bar border once the page scrolls.
const bar = document.querySelector('.top');
const onScroll = () => bar?.classList.toggle('scrolled', window.scrollY > 8);
window.addEventListener('scroll', onScroll, { passive: true });
onScroll();
