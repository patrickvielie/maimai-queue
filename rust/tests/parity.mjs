// Presses random buttons in the JavaScript and the Rust version and compares everything.
//   node rust/tests/parity.mjs [seed] [steps] [no-letters]
// It first tries every character as a name; no-letters skips that. COVERAGE=1 lists what was pressed.
// Set REPLAY to the path of the replay program if it is not in rust/target.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import * as js from '../../commands.js';

const seed = Number(process.argv[2] ?? 1);
const steps = Number(process.argv[3] ?? 5000);
const OUTLET = { outlet: 'My arcade' };
const HOUR = 60 * 60_000;

// --- Random choices that are the same for the same seed ---
let dice = seed >>> 0;
function random() {
  dice = (dice + 0x6d2b79f5) >>> 0;
  let t = dice;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}
const chance = (p) => random() < p;
const upTo = (n) => Math.floor(random() * n);
const pick = (list) => list[upTo(list.length)];

// --- The Rust side ---
const exe = process.platform === 'win32' ? '.exe' : '';
const REPLAY = process.env.REPLAY ?? fileURLToPath(new URL(`../target/debug/examples/replay${exe}`, import.meta.url));
const child = REPLAY.endsWith('.mjs') ? spawn(process.execPath, [REPLAY]) : spawn(REPLAY);
let complaints = '';
let waiting = null;
child.stderr.on('data', (d) => (complaints += d));
child.stdin.on('error', () => {});
child.on('error', (err) => { console.error(`Could not run ${REPLAY}: ${err.message}`); process.exit(1); });
child.on('close', () => waiting?.(null));
// node:readline also splits at U+2028, which names may contain.
let rest = '';
child.stdout.setEncoding('utf8').on('data', (d) => {
  const lines = (rest + d).split('\n');
  rest = lines.pop();
  for (const line of lines) waiting(JSON.parse(line));
});
const ask = (line) => new Promise((done) => {
  waiting = done;
  child.stdin.write(`${JSON.stringify(line)}\n`);
});

// --- Ids. Both sides make up their own, so they are matched by where they appear. ---
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const jsLabels = new Map();
const rustLabels = new Map();
const toRust = new Map();
const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const swap = (x, map) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x).replace(UUID, (id) => map.get(id) ?? id)));
const idsIn = (state) => state.cabs.flatMap((cab) => [cab.playing?.id, ...(cab.playing?.entries ?? []).map((e) => e.id), '', ...cab.queue.map((e) => e.id), '']);
function matchIds(a, b) {
  const [from, to] = [idsIn(a), idsIn(b)];
  from.forEach((id, at) => {
    if (!id || !to[at] || jsLabels.has(id) || rustLabels.has(to[at])) return;
    jsLabels.set(id, `id${jsLabels.size}`);
    rustLabels.set(to[at], jsLabels.get(id));
    toRust.set(id, to[at]);
  });
}

// --- Comparing. Only what Rust leaves out on purpose is ignored. ---
function tidy(state) {
  for (const cab of state.cabs) {
    delete cab.today;
    delete cab.durations;
    for (const e of [...(cab.playing?.entries ?? []), ...cab.queue]) {
      e.alone ??= false;
      e.skips ??= 0;
      e.calledAt ??= null;
    }
  }
  return state;
}
function diff(a, b, path = '') {
  if (isDeepStrictEqual(a, b)) return [];
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return [`${path}\n    js:   ${JSON.stringify(a)}\n    rust: ${JSON.stringify(b)}`];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], path ? `${path}.${k}` : k));
}
function fail(step, sent, lines) {
  console.error(`DIFFERENT at seed ${seed}, step ${step}\nsent: ${JSON.stringify(sent)}\n${lines.slice(0, 8).join('\n')}`);
  if (lines.length > 8) console.error(`...and ${lines.length - 8} more`);
  child.kill();
  process.exit(1);
}

let state = js.loadState(null);
let loadedDurations = [[], []]; // Rust keeps these as they were
let step = 0;
let threw = 0;
const seen = {};
const count = (what) => (seen[what] = (seen[what] ?? 0) + 1);

async function compare(sent, mine) {
  const theirs = await ask(sent);
  if (!theirs) fail(step, sent, [`Rust stopped: ${complaints.trim().slice(-600)}`]);
  matchIds(state, theirs.state);
  const durations = theirs.state.cabs.map((cab) => cab.durations);
  durations.forEach((d, n) => {
    if (!isDeepStrictEqual(d, loadedDurations[n]) && !isDeepStrictEqual(d, state.cabs[n].durations)) fail(step, sent, diff(loadedDurations[n], d, `durations of cabinet ${n}`));
  });
  const a = swap({ ...mine, board: js.board(state, OUTLET), state: tidy(plain(state)) }, jsLabels);
  const b = swap({ ...theirs, state: tidy(theirs.state) }, rustLabels);
  const lines = diff(a, b);
  if (lines.length) fail(step, sent, lines);
}

async function load(saved) {
  state = js.loadState(plain(saved));
  // JavaScript removes a player without a skip count on their first skip, because
  // undefined + 1 is not a number. Rust counts from 0. Start both at 0 here.
  for (const cab of state.cabs) for (const e of [...(cab.playing?.entries ?? []), ...cab.queue]) e.skips ??= 0;
  loadedDurations = plain(state.cabs.map((cab) => cab.durations));
  await compare({ load: saved }, {});
}

async function setCabinets(cabinets, now) {
  count(`${state.cabs.length} to ${cabinets} cabinets`);
  js.setCabinets(state, cabinets, now);
  loadedDurations = [loadedDurations[0], loadedDurations[1] ?? []].slice(0, cabinets);
  await compare({ cabinets, now }, {});
}

async function expire(now) {
  const busy = state.cabs.map((cab) => Boolean(cab.playing || cab.queue.length));
  js.expire(state, now);
  // JavaScript also says true when only its list of today's players was cleared.
  const changed = state.cabs.some((cab, n) => busy[n] && !cab.playing && !cab.queue.length);
  if (changed) count('expired');
  await compare({ expire: now }, { changed });
}

// JavaScript throws when a name is ticked twice and is in the queue once. Rust removes it
// and goes on, which must be the same as removing the ticked names one at a time.
function removeOneByOne(i, now) {
  if (i.data.custom_id?.split(':')[0] !== 'confirm-remove') return false;
  const rows = i.message?.components;
  if (!Array.isArray(rows) || !rows.every((row) => row.components)) return false;
  const ticks = rows.flatMap((row) => row.components).flatMap((c) => c.options ?? []).filter((o) => o.default);
  for (const o of ticks) js.press(state, { ...i, message: { components: [{ components: [{ custom_id: 'pick-remove:0', options: [o] }] }] } }, now);
  return true;
}

// Returns the JavaScript reply, or null if the press made it throw.
async function press(interaction, now) {
  const before = structuredClone(state);
  const sent = { press: swap(interaction, toRust), now };
  let result;
  try {
    result = js.press(state, interaction, now);
    // Cabinet "map" or "length" finds a built-in part of the list, which only JavaScript has.
    if (/^(add|start|done|skip|fill):(map|length|__proto__)(:|$)/.test(interaction.data.custom_id)) throw new Error('not a cabinet');
    // Without a value it throws, except when the queue is empty.
    if (/^pick-move(:|$)/.test(interaction.data.custom_id) && !interaction.data.values?.length) throw new Error('no value');
  } catch {
    threw += 1;
    state = before;
    if (removeOneByOne(interaction, now)) {
      count('confirm-remove, same name ticked twice');
      await compare(sent, { reply: { type: 6 }, changed: true, close: true });
      return null;
    }
    const theirs = await ask(sent);
    if (!theirs) fail(step, sent, [`Rust stopped: ${complaints.trim().slice(-600)}`]);
    const lines = diff(swap(tidy(plain(state)), jsLabels), swap(tidy(theirs.state), rustLabels));
    if (theirs.changed) lines.push('Rust says it changed something');
    if (lines.length) fail(step, sent, ['(a press JavaScript cannot handle, so Rust should change nothing)', ...lines]);
    return null;
  }
  const { reply, changed = false, close = false } = plain(result);
  const text = reply.data?.content ?? '';
  count(`${interaction.data.custom_id.split(':')[0]} -> ${reply.type}${/^[A-Z"\\][^?]*\.$/.test(text) && !changed ? ` ${text.replace(/".*"/, '"..."').slice(0, 48)}` : ''}`);
  await compare(sent, { reply, changed, close });
  return reply;
}

// --- Making presses ---
const ODD = [
  'Ann', 'ann', 'ANN', ' Ann ', 'A\u200bnn', 'An\u0000n', '\u202eAnn', 'Bob', 'bob', 'Bob Lee', 'Bob   Lee', 'Bob\tLee', 'Bob\u00a0Lee', 'Bob\u3000Lee', 'bob\u2028lee',
  'a:b', ':', '::', 'one:0:Ann', 'both:1:x', '**bold**', '_x_', '~~no~~', '`code`', '||spoiler||', '<@123>', '@everyone', '[a](b)', '# big', '> quote', '-# small', 'back\\slash', 'a\\*b', '1. x', '"quoted"', '$&', '$1', '{}',
  '\u{1f600}', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', '\u2764\ufe0f', '\u{1f1ef}\u{1f1f5}', '\u{1f600}'.repeat(16), '\u{1f600}'.repeat(17), 'x'.repeat(16), 'x'.repeat(17), 'x'.repeat(16) + '\u200b', ` ${'X'.repeat(16)} `, `${'y'.repeat(8)}  ${'y'.repeat(7)}`,
  '\u00c9ric', '\u00e9ric', 'E\u0301ric', '\u0130zmir', 'i\u0307zmir', 'izmir', 'I\u0307ZMIR', 'stra\u00dfe', 'STRA\u1e9eE', 'STRASSE', '\u039f\u0394\u039f\u03a3', '\u03bf\u03b4\u03bf\u03c2', '\u03bf\u03b4\u03bf\u03c3', '\u03a3', '\u03c3', '\u03c2', 'A\u03a3\u0301', 'a\u03c2\u0301', 'A.\u03a3', 'A\u03a3.B', '\u212a', 'k', 'K', '\u212b', '\u00e5', '\u01c5', '\u01c4', '\u01c6', '\u0410\u043d\u043d\u0430', '\u0430\u043d\u043d\u0430', '\ufb01n', 'FIN', '\u{10400}', '\u{10428}', '\u3042', '\u30a2', '\uff21', '\uff41', '\u1c89', '\u1c8a', '\ua7cb', '\u0264',
  '', ' ', '\u200b', '\u0000', '\u00ad', '\ufeff', '\u0085', '\u180e', '\u2800', '\u3164', '\u115f', '\ufeffAnn', 'Ann\u0085', '\u0085 Ann', '\u001f Ann', 'a\r\nb', 'a\u2029b', '\ufff9x', '\u{e0041}x', '\u{13430}x', '\u0600x', 'undefined', 'null', 'constructor', '__proto__', 'true', '0', 'yes',
];
const freshName = () => pick(['P', 'p', 'Player ', '\u00c4', '\u{1f3ae}']) + upTo(400);
const usedNames = () => state.cabs.flatMap((cab) => [...(cab.playing?.entries ?? []), ...cab.queue]).flatMap((e) => e.names);
function someName() {
  const used = usedNames();
  if (used.length && chance(0.08)) return pick([(s) => s, (s) => s.toLowerCase(), (s) => s.toUpperCase(), (s) => `${s}\u200b`, (s) => ` ${s}`])(pick(used));
  return chance(0.35) ? pick(ODD) : freshName();
}

// JavaScript also refuses user ids outside 16 to 100 characters. Discord has none, so Rust does not check.
const user = () => (chance(0.02) ? pick(['x'.repeat(16), 'x'.repeat(100)]) : `10000000000000000${upTo(9)}`);
const base = (type, data, message) => ({ id: '1', application_id: '2', token: 't', type, channel_id: '3', member: { user: { id: user() } }, data, ...(message && { message }) });
const click = (custom_id, message, values) => base(3, { component_type: values ? 3 : 2, custom_id, ...(values && { values }) }, message);

const widgets = (x) => (Array.isArray(x) ? x.flatMap(widgets) : !x || typeof x !== 'object' ? [] : [...(x.custom_id && x.type !== 18 ? [x] : []), ...widgets(x.components)]);

// Presses one button or dropdown, as its message looked at that time.
function use(message, favourites) {
  const all = widgets(message.components).filter((w) => !w.disabled || chance(0.03));
  if (!all.length) return null;
  const liked = all.filter((w) => favourites.includes(w.custom_id.split(':')[0]));
  const fill = all.find((w) => w.custom_id.startsWith('fill:')); // rarely there, so press it more
  const w = fill && chance(0.3) ? fill : liked.length && chance(0.7) ? pick(liked) : pick(all);
  // Discord leaves `default` out when it is false.
  const shown = chance(0.5) ? message : JSON.parse(JSON.stringify(message).replaceAll(',"default":false', ''));
  if (w.type === 2) return click(w.custom_id, shown);
  const values = w.options.map((o) => o.value);
  return click(w.custom_id, shown, w.max_values ? values.filter(() => chance(pick([0.1, 0.5, 1]))) : [pick(values)]);
}

function submit(popup) {
  const has = popup.components.length > 2 || chance(0.1);
  const alone = chance(0.25);
  const partner = chance(alone ? 0.05 : mood.duos ?? 0.35) ? someName() : pick(['', '', ' ', undefined]);
  const text = (custom_id, value) => ({ type: 18, id: 1, component: { type: 4, id: 2, custom_id, value } });
  return base(5, {
    custom_id: popup.custom_id,
    components: [text('name', someName()), text('partner', partner), ...(has ? [{ type: 18, component: { type: 3, custom_id: 'alone', values: pick([[alone ? 'yes' : 'no'], [alone ? 'yes' : 'no'], []]) } }] : [])],
  });
}

const anyId = () => pick([...idsIn(state).filter(Boolean), ...[...jsLabels.keys()].slice(-20), 'nobody', '']);
function malformed() {
  const n = pick(['0', '1', '0', '1', '2', '-1', '', '00', ' 0', '0 ', '+1', '1.0', '0x1', '1e0', '9', '\u0661', 'length', 'map', '__proto__', 'undefined']);
  const ids = () => pick([anyId(), `${anyId()},${anyId()}`, `${anyId()},`, `,${anyId()}`, `${anyId()}:${anyId()}`, ',', '']);
  const first = pick(['add', 'start', 'done', 'skip', 'fill', 'remove', 'move', 'solo', 'close', 'pick-remove', 'confirm-remove', 'pick-move', 'pick-skip', 'pick-fill', 'pick-solo', 'Add', 'nope', 'pick-nope', '', 'constructor', 'toString', '__proto__', 'hasOwnProperty', ' add']);
  const id = pick([first, `${first}:${n}`, `${first}:${n}:${ids()}`, `${first}:${n}:${ids()}:more`]);
  const name = () => (usedNames().length && chance(0.7) ? pick(usedNames()) : someName());
  const value = () => pick([
    () => name(), () => `one:${n}:${name()}`, () => `both:${n}:${ids()}`, () => `with:${n}:${anyId()}:${name()}`, () => `pass:${n}:${anyId()}:${anyId()}`,
    () => `${pick(['on', 'off', 'On', '', 'maybe'])}:${anyId()}${pick(['', ':more', ' '])}`, () => 'on', () => '', () => `one:${n}:a\nb`, () => `one:0:${name()}\u2028`, () => 'one:0:', () => `with:0::${name()}`, () => `x one:0:${name()}`, () => `one:0:${name()}\n`, () => `with:0:a\nb:${name()}`,
  ])();
  const tick = (v) => ({ type: 1, components: [{ type: 3, custom_id: pick(['pick-remove:0', 'pick-remove:25']), options: [{ label: v, value: v, default: chance(0.8) }] }] });
  const message = pick([undefined, {}, { components: [] }, { components: [{ type: 1 }] }, { components: [tick(name()), tick(name())] }, { components: [tick(name()), { type: 1, components: [{ type: 2, custom_id: 'confirm-remove' }] }] }]);
  const values = pick([undefined, [], [value()], [value()], [value()], [value(), value()]]);
  const i = pick([click, click, click, (...a) => ({ ...click(...a), type: 5 })])(id, message, values);
  if (chance(0.3)) i.data.components = pick([[], [{}], [{ component: {} }], [{ component: { custom_id: 'name', value: name() } }], [{ component: { custom_id: 'partner', value: 'Zed' } }], [{ component: { custom_id: 'name', value: 'Solo Zed' } }, { component: { custom_id: 'alone', values: ['yes'] } }]]);
  if (chance(0.03)) delete i.data.custom_id;
  if (chance(0.03)) delete i.member;
  return i;
}

// --- Files from before, in the old and the new shape ---
function savedFile(now) {
  if (chance(0.15)) return null;
  let made = 0;
  const names = new Set();
  const name = () => {
    for (;;) {
      const n = `${pick(['Old ', 'old', '*O*'])}${upTo(900)}`;
      if (!names.has(n.toLowerCase())) return names.add(n.toLowerCase()), n;
    }
  };
  const entry = (calledAt) => {
    const e = { id: chance(0.5) ? `old-${seed}-${step}-${made++}` : crypto.randomUUID(), device: user().padEnd(17, 'z'), names: chance(0.3) ? [name(), name()] : [name()], skips: upTo(3), away: chance(0.15), alone: chance(0.15), calledAt };
    if (e.names.length > 1) e.alone = false;
    for (const [key, blank] of [['alone', false], ['skips', 0], ['calledAt', null]]) if (e[key] === blank && chance(0.3)) delete e[key];
    return e;
  };
  const cab = () => {
    const playing = chance(0.4) ? { id: crypto.randomUUID(), startedAt: now - upTo(HOUR), entries: [entry(null)] } : null;
    if (playing?.entries[0].names.length === 1 && chance(0.5)) playing.entries.push({ ...entry(null), names: [name()] });
    const queue = Array.from({ length: pick([0, 1, 2, 3, 8, 30, 49, 50]) }, () => entry(null));
    return { playing, queue, durations: Array.from({ length: upTo(22) }, () => 4 * 60_000 + upTo(20 * 60_000)), lastActivity: now - upTo(7 * HOUR), ...(chance(0.5) && { today: { day: '2023-11-14', players: [{ name: 'Old', turns: 2, lastAt: now - HOUR }] } }) };
  };
  const board = chance(0.5) ? { channel: '111', message: '222' } : null;
  if (chance(0.5)) return { ...cab(), ...(chance(0.7) && { board }) };
  return { cabs: [cab(), cab()], board };
}

// --- The run ---
// Every character that could be cleaned up or has upper and lower case, tried once as a name.
async function letters() {
  const add = (name, partner) => base(5, { custom_id: 'add:0', components: [{ component: { custom_id: 'name', value: name } }, { component: { custom_id: 'partner', value: partner } }] });
  const say = [];
  for (let c = 0; c < 0x32000; c = c === 0xd7ff ? 0xe000 : c + 1) say.push(String.fromCodePoint(c));
  for (let c = 0xe0000; c < 0xe1000; c++) say.push(String.fromCodePoint(c));
  const tries = [];
  for (let at = 0; at < say.length; at += 28) tries.push([`x${say.slice(at, at + 14).join('')}x`, `z${say.slice(at + 14, at + 28).join('')}z`]);
  for (const c of say) for (const other of new Set([c.toLowerCase(), c.toUpperCase()])) if (other !== c) tries.push([`a${c}`, `a${other}`]);
  for (const [a, b] of tries) {
    await load(null);
    await press({ ...add(a, b), member: { user: { id: '100000000000000001' } } }, 1_700_000_000_000);
  }
  return tries.length;
}

const MOODS = [
  { add: 0.6, like: [] },
  { add: 0.25, like: ['start', 'done'] },
  { add: 0.15, like: ['skip', 'pick-skip', 'fill', 'pick-fill', 'start'] },
  { add: 0.1, like: ['remove', 'pick-remove', 'confirm-remove', 'move', 'pick-move'] },
  { add: 0.2, like: ['fill', 'pick-fill', 'start', 'done', 'remove', 'confirm-remove'], duos: 0.85 },
  { add: 0.05, like: ['pick-remove', 'confirm-remove', 'remove', 'start', 'done'] },
  { add: 0.2, like: ['solo', 'pick-solo', 'fill', 'start', 'done'] },
];
let now = 1_700_000_000_000;
const tried = process.argv[4] === 'no-letters' ? 0 : await letters();

let mood = MOODS[0];
let messages = []; // private messages and older boards, newest last
let popups = [0, 1].map((n) => js.press(js.loadState(null), click(`add:${n}`), now).reply.data);
await load(null);
for (step = 1; step <= steps; step++) {
  if (chance(0.02)) mood = pick(MOODS);
  now += pick([0, 1, 50, 2000, 20_000, 60_000, upTo(10 * 60_000)]);
  if (chance(0.004)) {
    const wake = Math.max(now, Math.max(...state.cabs.map((cab) => cab.lastActivity)) + 6 * HOUR - 1);
    for (now of [wake, wake + 1, wake + upTo(30 * HOUR)]) await expire(now);
  } else if (chance(0.002)) now += 7 * HOUR;
  if (chance(0.006)) await load(chance(0.6) ? null : savedFile(now));
  if (chance(0.01)) await setCabinets(pick([1, 2]), now);
  if (chance(0.5)) await expire(now);

  const board = plain(js.board(state, OUTLET));
  const roll = random();
  let on = null;
  let interaction;
  if (roll < 0.06) interaction = malformed();
  else if (roll < 0.06 + mood.add) interaction = submit(pick(popups));
  else if (messages.length && chance(0.55)) {
    on = chance(0.8) ? messages.at(-1) : pick(messages);
    interaction = use(on, mood.like);
  } else interaction = use(board, mood.like);
  if (!interaction) continue;

  const reply = await press(interaction, now);
  if (chance(0.1)) messages.unshift(board);
  if (reply?.type === 9) popups = [...popups, reply.data].slice(-6);
  if (reply?.type === 4) messages.push(reply.data);
  if (reply?.type === 7 && on) {
    if (chance(0.8)) messages[messages.indexOf(on)] = reply.data;
    else messages.push(reply.data);
  }
  if (reply?.type === 6 && on && chance(0.7)) messages = messages.filter((m) => m !== on);
  messages = messages.slice(-10);
}
child.stdin.end();
if (process.env.COVERAGE) console.log(Object.entries(seen).sort().map(([k, v]) => `${String(v).padStart(7)}  ${k}`).join('\n'));
console.log(`Same. Seed ${seed}, ${steps} random steps${tried ? ` and ${tried} names` : ''}. JavaScript could not handle ${threw} bad presses; Rust coped.`);
