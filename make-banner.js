// Draws banner.gif, the moving strip on top of the Discord board: node make-banner.js
// Uses the website's note shapes. Edge or Chrome does the drawing, out of sight.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WIDTH = 720;
const HEIGHT = 240;
const NOTES = 50;
const FRAMES = 125;
const DELAY = 8; // hundredths of a second per frame
const SKY = '#b5e8f4';
const COLORS = ['#ffffff', '#d8246f', '#1669bd', '#ffd43b'];

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = process.argv[2] ?? at('banner.gif');
const site = readFileSync(at('public/background.js'), 'utf8');
const shapes = site.slice(site.indexOf('const shapes'), site.indexOf('const kinds'));

// Runs in the browser. Every note makes whole trips in one loop, so the end meets the start.
const page = `<canvas id="c" width="${WIDTH}" height="${HEIGHT}"></canvas><script>
${shapes}
const [W, H, N, FRAMES] = [${WIDTH}, ${HEIGHT}, ${NOTES}, ${FRAMES}];
const ctx = c.getContext('2d', { willReadFrequently: true });
let seed = 7; // the same picture every time
const rnd = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (b - a) * seed / 2147483647; };
const shuffled = (list) => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd(0, i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
const kinds = ['note', 'notes', 'star', 'slide', 'note', 'notes', 'star', 'word'];
const colors = ['#ffffff', '#ffffff', '#d8246f', '#1669bd', '#ffd43b'];
const columns = shuffled([...Array(N).keys()]);
const rows = shuffled([...Array(N).keys()]);
const notes = columns.map((column, i) => {
  const near = i % 3 === 0;
  const depth = near ? rnd(0.75, 1) : rnd(0.45, 0.75);
  const kind = kinds[i % 8];
  const color = kind === 'word' ? '#ffffff' : colors[(i * 3 + (i >> 3)) % 5];
  const strong = color === '#ffffff' || color === '#ffd43b';
  return {
    kind, color, x: (column + 0.5) * W / N, y: rows[i] / N, size: 8 + depth * 12, laps: near ? 2 : 1,
    sway: rnd(4, 14), phase: rnd(0, 6.28), angle: rnd(-0.3, 0.3),
    alpha: (kind === 'word' ? 0.65 : strong ? 0.95 : 0.7) * (0.5 + depth / 2),
  };
});
function draw(t) {
  ctx.fillStyle = '${SKY}';
  ctx.fillRect(0, 0, W, H);
  for (const n of notes) {
    const turn = t * Math.PI * 2 + n.phase;
    ctx.save();
    ctx.globalAlpha = n.alpha;
    ctx.fillStyle = n.color;
    ctx.translate(n.x + Math.sin(turn) * n.sway, H + n.size * 1.5 - ((n.y + t * n.laps) % 1) * (H + n.size * 3));
    ctx.rotate(n.angle + Math.cos(turn) * 0.18);
    if (n.kind === 'word') {
      ctx.font = '800 ' + Math.round(n.size * 1.2) + 'px "Segoe UI"';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('maimai', 0, 0);
    } else {
      ctx.scale(n.size, n.size);
      ctx.fill(shapes[n.kind]);
    }
    ctx.restore();
  }
}
(async () => {
  for (let f = 0; f < FRAMES; f++) {
    draw(f / FRAMES);
    await fetch('/frame', { method: 'POST', body: ctx.getImageData(0, 0, W, H).data });
  }
  fetch('/end', { method: 'POST' });
})();
</script>`;

// Color 0 means "same as the last frame". The rest are blends of the sky with each note color.
function makePalette() {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const sky = rgb(SKY);
  const palette = [[0, 0, 0], sky];
  for (const color of COLORS.map(rgb)) {
    for (let k = 1; k <= 63; k++) palette.push(sky.map((s, i) => Math.round(s + ((color[i] - s) * k) / 63)));
  }
  return palette;
}

// GIF's own compression (LZW).
function compress(data) {
  const bytes = [];
  let [bits, count, size, next, seen] = [0, 0, 9, 258, new Map()];
  const emit = (code) => {
    bits |= code << count;
    count += size;
    for (; count >= 8; count -= 8, bits >>>= 8) bytes.push(bits & 255);
  };
  emit(256);
  let current = data[0];
  for (let i = 1; i < data.length; i++) {
    const key = (current << 8) | data[i];
    const known = seen.get(key);
    if (known !== undefined) { current = known; continue; }
    emit(current);
    if (next < 4096) {
      seen.set(key, next++);
      if (next - 1 === 1 << size && size < 12) size++;
    } else {
      emit(256);
      [size, next, seen] = [9, 258, new Map()];
    }
    current = data[i];
  }
  emit(current);
  emit(257);
  if (count) bytes.push(bits & 255);
  return bytes;
}

function encode(frames) {
  const palette = makePalette();
  const cache = new Map();
  const nearest = (r, g, b) => {
    const key = (r << 16) | (g << 8) | b;
    if (!cache.has(key)) {
      const far = ([x, y, z]) => (x - r) ** 2 + (y - g) ** 2 + (z - b) ** 2;
      let best = 1;
      for (let i = 2; i < palette.length; i++) if (far(palette[i]) < far(palette[best])) best = i;
      cache.set(key, best);
    }
    return cache.get(key);
  };
  const two = (n) => [n & 255, n >> 8];
  const colors = Array.from({ length: 256 }, (_, i) => palette[i] ?? [0, 0, 0]).flat();
  const file = [...Buffer.from('GIF89a'), ...two(WIDTH), ...two(HEIGHT), 0xf7, 0, 0, ...colors,
    0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0]; // loop forever
  let last = null;
  for (const frame of frames) {
    const pixels = new Uint8Array(WIDTH * HEIGHT);
    for (let i = 0; i < pixels.length; i++) pixels[i] = nearest(frame[i * 4], frame[i * 4 + 1], frame[i * 4 + 2]);
    const bytes = compress(last ? pixels.map((v, i) => (v === last[i] ? 0 : v)) : pixels);
    last = pixels;
    file.push(0x21, 0xf9, 4, 5, DELAY, 0, 0, 0, 0x2c, 0, 0, 0, 0, ...two(WIDTH), ...two(HEIGHT), 0, 8);
    for (let i = 0; i < bytes.length; i += 255) {
      const part = bytes.slice(i, i + 255);
      file.push(part.length, ...part);
    }
    file.push(0);
  }
  return Buffer.from([...file, 0x3b]);
}

const browser = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
if (!browser) throw new Error('This needs Microsoft Edge or Google Chrome.');
const profile = mkdtempSync(join(tmpdir(), 'banner-'));
const frames = [];
let child;

function finish(message, code = 0) {
  console.log(message);
  child?.once('exit', () => {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} // only a temporary folder
    process.exit(code);
  });
  child?.kill();
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.setHeader('Content-Type', 'text/html').end(req.url === '/' ? page : '');
  const parts = [];
  for await (const part of req) parts.push(part);
  res.end();
  if (req.url === '/frame') return frames.push(Buffer.concat(parts));
  const gif = encode(frames);
  writeFileSync(out, gif);
  finish(`Saved ${out}: ${frames.length} frames, ${(gif.length / 1e6).toFixed(1)} MB`);
}).listen(0, '127.0.0.1', () => {
  child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
});
setTimeout(() => finish('The browser took too long. Try again.', 1), 60_000);
