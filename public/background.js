// Tiny notes drifting behind the page. They move away from the pointer,
// scatter when the background is tapped, and burst when turns start or end.

const canvas = document.getElementById('sky');
const ctx = canvas.getContext('2d');
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// Each shape fits a box from -1 to 1. The word is drawn as text.
const shapes = {
  note: new Path2D('M-.05-1H.12C.2-.55 .75-.5 .6 .15C.52-.15 .35-.28 .12-.32V.62C.12 1.05-.68 1.12-.68 .68C-.68 .35-.3 .28-.05 .4Z'),
  notes: new Path2D('M-.5-.75L.9-1V.5C.9 .92 .2 .98 .2 .58C.2 .28 .5 .2 .7 .3V-.5L-.3-.32V.75C-.3 1.17-1 1.23-1 .83C-1 .53-.7 .45-.5 .55Z'),
  star: new Path2D('M0-1L.27-.36L.95-.31L.43 .14L.59 .81L0 .45L-.59 .81L-.43 .14L-.95-.31L-.27-.36Z'),
  slide: new Path2D('M-.9-.8H-.4L.1 0L-.4 .8H-.9L-.4 0ZM0-.8H.5L1 0L.5 .8H0L.5 0Z'),
  word: null,
};
const kinds = ['note', 'notes', 'star', 'slide', 'note', 'notes', 'star', 'word'];
const colors = ['#ffffff', '#ffffff', '#d8246f', '#1669bd', '#ffd43b'];

const REACH = 150; // how close the pointer gets before a note moves away
const random = (min, max) => min + Math.random() * (max - min);
const pick = (list) => list[Math.floor(Math.random() * list.length)];

let width = 0;
let height = 0;
let drifting = [];
let sparks = [];
let pointer = null;
let frame = 0;
let last = 0;

function drifter() {
  const depth = random(0.35, 1); // nearer notes are bigger, brighter and faster
  const kind = pick(kinds);
  const color = kind === 'word' ? '#ffffff' : pick(colors); // a coloured word would look like a player's name
  return {
    kind, color,
    x: random(0, width), y: random(0, height),
    size: 6 + depth * 10,
    // Pink and blue are dark, so keep them faint enough to read text over.
    alpha: (kind === 'word' ? 0.5 : color === '#ffffff' || color === '#ffd43b' ? 0.75 : 0.28) * depth,
    angle: random(-0.4, 0.4), spin: random(-0.12, 0.12),
    driftX: random(-6, 6), driftY: -7 - depth * 13,
    vx: 0, vy: 0,
  };
}

function resize() {
  const scale = Math.min(devicePixelRatio || 1, 2);
  const [oldWidth, oldHeight] = [width, height];
  width = innerWidth;
  height = innerHeight;
  canvas.width = width * scale;
  canvas.height = height * scale;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  for (const d of drifting) {
    d.x *= width / (oldWidth || width);
    d.y *= height / (oldHeight || height);
  }
  const count = Math.round(Math.min(70, Math.max(18, (width * height) / 15000)));
  drifting.length = Math.min(drifting.length, count);
  while (drifting.length < count) drifting.push(drifter());
  if (calm.matches) draw();
}

function push(d, x, y, range, force) {
  const dx = d.x - x;
  const dy = d.y - y;
  const distance = Math.hypot(dx, dy) || 1;
  if (distance > range) return;
  const strength = force * (1 - distance / range);
  d.vx += (dx / distance) * strength;
  d.vy += (dy / distance) * strength;
}

function move(dt) {
  const slow = Math.exp(-2.2 * dt);
  for (const d of drifting) {
    if (pointer) push(d, pointer.x, pointer.y, REACH, 900 * dt);
    d.vx *= slow;
    d.vy *= slow;
    d.x += (d.driftX + d.vx) * dt;
    d.y += (d.driftY + d.vy) * dt;
    d.angle += (d.spin + d.vx * 0.006) * dt;
    // Leaving one edge brings a note back on the opposite one.
    const edge = d.size * 2;
    if (d.y < -edge) d.y = height + edge;
    else if (d.y > height + edge) d.y = -edge;
    if (d.x < -edge) d.x = width + edge;
    else if (d.x > width + edge) d.x = -edge;
  }
  for (const s of sparks) {
    s.age += dt;
    s.vy += 260 * dt;
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    s.angle += s.spin * dt;
  }
  sparks = sparks.filter((s) => s.age < s.life);
}

function drawNote(s, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = s.color;
  ctx.translate(s.x, s.y);
  ctx.rotate(s.angle);
  if (s.kind === 'word') {
    ctx.font = `800 ${Math.round(s.size * 1.1)}px "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('maimai', 0, 0);
  } else {
    ctx.scale(s.size, s.size);
    ctx.fill(shapes[s.kind]);
  }
  ctx.restore();
}

function draw() {
  ctx.clearRect(0, 0, width, height);
  for (const d of drifting) drawNote(d, d.alpha);
  for (const s of sparks) drawNote(s, 0.9 * (1 - s.age / s.life));
}

function tick(now) {
  const dt = Math.min(Math.max(now - last, 0) / 1000, 0.05); // a long pause must not cause a jump
  last = now;
  move(dt);
  draw();
  frame = requestAnimationFrame(tick);
}

function run() {
  cancelAnimationFrame(frame);
  if (calm.matches) {
    sparks = [];
    draw();
    return;
  }
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

function spray(x, y, count, speed) {
  if (calm.matches || document.hidden) return;
  for (let i = 0; i < count; i++) {
    const angle = random(0, Math.PI * 2);
    const pace = random(0.35, 1) * speed;
    sparks.push({
      kind: pick(['note', 'notes', 'star']), color: pick(colors), x, y,
      vx: Math.cos(angle) * pace, vy: Math.sin(angle) * pace - speed * 0.35,
      size: random(6, 12), angle, spin: random(-4, 4), age: 0, life: random(0.8, 1.5),
    });
  }
  sparks = sparks.slice(-200);
  for (const d of drifting) push(d, x, y, 320, speed * 0.8);
}

// Notes fly out from behind both sides of an element.
export function burst(el, count = 16, speed = 380) {
  const r = el.getBoundingClientRect();
  spray(r.left, r.top + r.height / 2, count, speed);
  spray(r.right, r.top + r.height / 2, count, speed);
}

addEventListener('resize', resize);
addEventListener('pointermove', (e) => (pointer = { x: e.clientX, y: e.clientY }));
// A lifted finger is no longer pointing anywhere, but a mouse still is.
for (const type of ['pointerup', 'pointercancel']) {
  addEventListener(type, (e) => { if (e.pointerType !== 'mouse') pointer = null; });
}
document.documentElement.addEventListener('pointerleave', () => (pointer = null));
addEventListener('pointerdown', (e) => {
  if (!e.target.closest('button, input, .cab')) spray(e.clientX, e.clientY, 8, 200);
});
calm.addEventListener('change', run);

resize();
run();
