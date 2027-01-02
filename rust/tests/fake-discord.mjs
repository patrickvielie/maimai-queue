// Runs the bot against a pretend Discord on this PC and checks what it does. Takes about a minute.
//   node rust/tests/fake-discord.mjs
// Set BOT to the program to test if it is not in rust/target.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import * as js from '../../commands.js';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const BOT = process.env.BOT ?? at(`../target/debug/maimai-queue${process.platform === 'win32' ? '.exe' : ''}`);
const [APP, ME, ROOM, OTHER, GUEST] = ['900000000000000001', '900000000000000002', '800000000000000001', '800000000000000002', '700000000000000001'];
const TOKEN = 'fake';
const [CARD, SILENT] = [32768, 4096];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(test, ms = 6000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) {
    const found = test();
    if (found) return found;
  }
  return null;
}
let failed = 0;
function check(what, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) failed += 1;
  return ok;
}

// --- The pretend REST API ---
const requests = []; // everything the bot asked for, oldest first
const messages = new Map(); // id -> { channel, body, files }
const newest = {}; // the last message id of each channel
const commands = new Map(); // interactions that came from /queue
const pressedOn = new Map(); // interactions -> the message with the button
let lastId = 1000000000000000000n;
const newId = () => String(++lastId);

// What to do with the next matching requests instead of answering normally.
let rules = [];
const rule = (match, act, times = 1) => rules.push({ match, act, times });
const editing = (r) => r.method === 'PATCH';
const posting = (r) => r.method === 'POST' && r.path.startsWith('/channels/');
const answering = (r) => r.path.startsWith('/interactions/');
const closing = (r) => r.path.startsWith('/webhooks/');

function readForm(type, raw) {
  if (!type?.startsWith('multipart/form-data')) return { body: raw.length ? JSON.parse(raw) : null, files: [] };
  const edge = /boundary="?([^";]+)"?/.exec(type)[1];
  let body = null;
  const files = [];
  for (const part of raw.toString('latin1').split(`--${edge}`).slice(1, -1)) {
    const split = part.indexOf('\r\n\r\n');
    const head = part.slice(0, split);
    const data = Buffer.from(part.slice(split + 4, -2), 'latin1');
    const field = (name) => new RegExp(`[; ]${name}="([^"]*)"`, 'i').exec(head)?.[1];
    if (field('name') === 'payload_json') body = JSON.parse(data);
    else files.push({ field: field('name'), name: field('filename'), type: /content-type: *(\S+)/i.exec(head)?.[1], data });
  }
  return { body, files };
}

function post(channel, body, files) {
  const id = newId();
  messages.set(id, { channel, body, files });
  newest[channel] = id;
  tell('MESSAGE_CREATE', { id, channel_id: channel, author: { id: ME, bot: true }, content: '' });
  return { id, channel_id: channel };
}
function normal(r) {
  let m;
  if (r.method === 'PUT' && r.path === `/applications/${APP}/commands`) return [200, r.body];
  if (r.method === 'POST' && (m = /^\/interactions\/(\d+)\/[^/]+\/callback\?with_response=true$/.exec(r.path))) {
    const channel = commands.get(m[1]);
    const board = r.body.type === 7 && messages.get(pressedOn.get(m[1]));
    if (board) board.body = r.body.data; // the answer changes the message that was pressed on
    return [200, { interaction: { id: m[1] }, ...(channel && { resource: { type: 4, message: post(channel, r.body.data, r.files) } }) }];
  }
  if (r.method === 'DELETE' && /^\/webhooks\/\d+\/[^/]+\/messages\/@original$/.test(r.path)) return [204];
  if (r.method === 'GET' && (m = /^\/channels\/(\d+)$/.exec(r.path))) return [200, { id: m[1], last_message_id: newest[m[1]] ?? null }];
  if (r.method === 'POST' && (m = /^\/channels\/(\d+)\/messages$/.exec(r.path))) return [200, post(m[1], r.body, r.files)];
  if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(r.path))) {
    const message = messages.get(m[2]);
    if (!message) return [404, { message: 'Unknown Message', code: 10008 }];
    if (r.method === 'PATCH') return (message.body = r.body), [200, { id: m[2] }];
    if (r.method === 'DELETE') {
      messages.delete(m[2]);
      tell('MESSAGE_DELETE', { id: m[2], channel_id: m[1] });
      return [204];
    }
  }
  return [404, { message: `Fake Discord does not know ${r.method} ${r.path}` }];
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const r = { method: req.method, path: req.url.replace(/^\/api\/v10/, ''), auth: req.headers.authorization, start: Date.now(), ...readForm(req.headers['content-type'], Buffer.concat(chunks)) };
  requests.push(r);
  const special = rules.find((x) => x.times > 0 && x.match(r));
  if (special) special.times -= 1;
  const { delay = 0, drop, status, body } = special?.act ?? {};
  await sleep(delay);
  const [code, data] = drop ? [0] : status ? [status, body] : normal(r);
  r.status = code;
  r.end = Date.now();
  if (drop) return req.socket.destroy();
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(data === undefined ? '' : typeof data === 'string' ? data : JSON.stringify(data));
});

// --- The pretend gateway ---
const lines = []; // every connection so far, newest last
const gateway = { interval: 41_250, acks: true, ready: true };
let seq = 0;

function frame(op, data) {
  const long = data.length > 65535;
  const head = Buffer.alloc(data.length < 126 ? 2 : long ? 10 : 4);
  head[0] = 0x80 | op;
  head[1] = data.length < 126 ? data.length : long ? 127 : 126;
  if (long) head.writeBigUInt64BE(BigInt(data.length), 2);
  else if (data.length > 125) head.writeUInt16BE(data.length, 2);
  return Buffer.concat([head, data]);
}
server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const line = {
    url: req.url, got: [], open: true,
    send: (packet) => line.open && socket.write(frame(1, Buffer.from(JSON.stringify(packet)))),
    close(code) {
      const data = Buffer.alloc(2);
      data.writeUInt16BE(code);
      socket.write(frame(8, data));
      socket.end();
      line.open = false;
    },
    cut() { line.open = false; socket.destroy(); },
  };
  lines.push(line);
  const over = () => (line.open = false);
  socket.on('error', over).on('close', over).on('end', () => { over(); socket.end(); });
  let rest = Buffer.alloc(0);
  let text = [];
  socket.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (;;) {
      if (rest.length < 2) return;
      let size = rest[1] & 127;
      let start = 2;
      if (size === 126) { if (rest.length < 4) return; size = rest.readUInt16BE(2); start = 4; }
      else if (size === 127) { if (rest.length < 10) return; size = Number(rest.readBigUInt64BE(2)); start = 10; }
      if (rest.length < start + 4 + size) return;
      const mask = rest.subarray(start, start + 4);
      const data = Buffer.from(rest.subarray(start + 4, start + 4 + size).map((b, n) => b ^ mask[n % 4]));
      const [done, op] = [rest[0] & 128, rest[0] & 15];
      rest = rest.subarray(start + 4 + size);
      if (op === 8) { line.open = false; socket.end(frame(8, data.subarray(0, 2))); return; }
      if (op === 9) socket.write(frame(10, data));
      if (op > 2) continue;
      text.push(data);
      if (!done) continue;
      heard(line, JSON.parse(Buffer.concat(text)));
      text = [];
    }
  });
  line.send({ op: 10, d: { heartbeat_interval: gateway.interval }, s: null, t: null });
});
function heard(line, packet) {
  line.got.push({ ...packet, when: Date.now(), seq });
  if (packet.op === 1 && gateway.acks) line.send({ op: 11, d: null, s: null, t: null });
  if (packet.op === 2 && gateway.ready) tell('READY', { user: { id: ME, username: 'queue-bot' }, application: { id: APP }, session_id: 'x' });
}
function tell(t, d) {
  lines.at(-1)?.send({ op: 0, t, d, s: ++seq });
}
const identified = (line) => line?.got.find((p) => p.op === 2);

// --- What people do ---
const secrets = [];
function interact(type, data, more = {}) {
  const i = { id: newId(), token: `secretToken${secrets.length}x${Math.random().toString(36).slice(2)}`, application_id: APP, type, channel_id: ROOM, guild_id: '1', member: { user: { id: GUEST } }, data, ...more };
  secrets.push(i.token);
  return i;
}
// Sends a press and waits for the bot's answer.
async function press(type, data, message) {
  const i = interact(type, data, message && { message });
  pressedOn.set(i.id, message?.id);
  const sent = Date.now();
  tell('INTERACTION_CREATE', i);
  const r = await until(() => requests.find((x) => x.path.startsWith(`/interactions/${i.id}/`)));
  return { i, r, sent, ms: r ? r.start - sent : Infinity, reply: r?.body };
}
const click = (custom_id, message) => press(3, { component_type: 2, custom_id }, message);
const choose = (custom_id, values, message) => press(3, { component_type: 3, custom_id, values }, message);
const field = (custom_id, value) => ({ type: 18, component: { type: 4, custom_id, value } });
const add = (name, n = 0, message) => press(5, { custom_id: `add:${n}`, components: [field('name', name), field('partner', '')] }, message);
// The way real presses come in: with the message the button is on.
const onBoard = () => ({ id: boards()[0]?.[0] });
// Keeps the queue short, because the board only lists the first few turns.
const takeOut = (...names) => click('confirm-remove', { components: [{ components: [{ custom_id: 'pick-remove:0', options: names.map((value) => ({ value, default: true })) }] }] });
function chat(channel = ROOM, author = GUEST) {
  newest[channel] = newId();
  tell('MESSAGE_CREATE', { id: newest[channel], channel_id: channel, author: { id: author }, content: '' });
}

// --- The bot ---
const home = mkdtempSync(join(tmpdir(), 'queue-test-'));
const dataDir = join(home, 'state');
const stateFile = join(dataDir, 'discord.json');
copyFileSync(at('../../config.json'), join(home, 'config.json'));
copyFileSync(at('../../banner.gif'), join(home, 'banner.gif'));
const config = JSON.parse(readFileSync(join(home, 'config.json')));
const banner = readFileSync(join(home, 'banner.gif'));
// A copy in the temporary folder cannot find the real .env or data.
let [program, ...args] = existsSync(BOT) ? [BOT] : BOT.match(/"[^"]+"|\S+/g).map((s) => s.replaceAll('"', ''));
if (!args.length) {
  copyFileSync(program, join(home, 'bot.exe'));
  program = join(home, 'bot.exe');
}
let output = '';
let bot;
function startBot() {
  const { port } = server.address();
  const child = spawn(program, args, {
    cwd: home, windowsHide: true,
    env: { ...process.env, DISCORD_TOKEN: TOKEN, DATA_DIR: dataDir, MAIMAI_API: `http://127.0.0.1:${port}/api/v10`, MAIMAI_GATEWAY: `ws://127.0.0.1:${port}/gateway?v=10&encoding=json` },
  });
  bot = { child, output: '', code: undefined };
  const mine = bot;
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (d) => { mine.output += d; output += d; });
  child.on('error', (err) => { console.error(`Could not run ${program}: ${err.message}`); process.exit(1); });
  child.on('exit', (code) => (mine.code = code));
}

// Windows cannot replace a file while it is being read, so this waits until the bot is done.
const quiet = () => Date.now() - Math.max(...requests.slice(-5).map((r) => r.end ?? Infinity)) > 150;
const readState = () => { if (!quiet()) return null; try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return null; } };
const parts = (body) => body?.components?.[0]?.components ?? [];
const hasBanner = (body) => parts(body)[0]?.type === 12 && parts(body)[0].items[0].media.url === 'attachment://banner.gif';
const boards = () => [...messages].filter(([, m]) => m.channel === ROOM);
// There must be one board, and it must show exactly what JavaScript would draw for the saved queue.
function boardIsRight(...names) {
  const all = boards();
  const state = readState();
  if (all.length !== 1 || state?.board?.message !== all[0][0]) return false;
  const shown = parts(all[0][1].body).filter((c) => c.type !== 12);
  return equal(shown, parts(js.board(js.loadState(state), config))) && names.every((n) => JSON.stringify(shown).includes(n));
}
const boardDetail = () => `boards: ${JSON.stringify(boards().map(([id, m]) => [id, parts(m.body).map((c) => c.content).filter(Boolean)]))}; saved: ${JSON.stringify(readState()?.board)}`;
async function checkBoard(what, names = [], ms) {
  return check(what, await until(() => boardIsRight(...names), ms), boardDetail());
}
const buttonId = (label) => parts(boards()[0]?.[1].body).flatMap((c) => c.components ?? []).find((b) => b.label === label)?.custom_id ?? 'missing';
const since = (mark, match) => requests.slice(mark).filter(match);

// --- The checks ---
async function firstRun() {
  startBot();
  const hello = await until(() => identified(lines[0]), 15_000);
  if (!check('identifies with the token and intents 512', hello?.d.token === TOKEN && hello.d.intents === 512, `${JSON.stringify(hello)} ${bot.output}`)) return;
  const put = await until(() => requests.find((r) => r.method === 'PUT'));
  check('registers the slash command', equal(put?.body, js.COMMANDS), JSON.stringify(put?.body));
  check('prints who it is and the invite link', await until(() => bot.output.includes('Online as queue-bot') && bot.output.includes(`client_id=${APP}&scope=bot+applications.commands&permissions=52224`)), bot.output);

  // Nothing to answer here: no server member, another command, another kind.
  let mark = requests.length;
  tell('INTERACTION_CREATE', interact(3, { custom_id: 'add:0' }, { member: undefined }));
  tell('INTERACTION_CREATE', interact(2, { name: 'other' }));
  tell('INTERACTION_CREATE', interact(4, { name: 'queue' }));
  chat();

  const use = interact(2, { name: 'queue' });
  commands.set(use.id, ROOM);
  tell('INTERACTION_CREATE', use);
  const posted = await until(() => requests.find((r) => answering(r) && r.body?.type === 4));
  await checkBoard('/queue posts the board and saves where it is');
  check('the board has the banner file, the card flag and no pings', posted?.files.length === 1 && posted.files[0].field === 'files[0]' && posted.files[0].name === 'banner.gif' && posted.files[0].type === 'image/gif' && posted.files[0].data.equals(banner)
    && posted.body.data.flags === CARD && hasBanner(posted.body.data) && equal(posted.body.data.allowed_mentions, { parse: [] }), JSON.stringify({ ...posted, files: posted?.files.map((f) => [f.field, f.name, f.type, f.data.length]) }).slice(0, 600));
  check('ignores presses outside a server and other commands', since(mark, answering).length === 1);

  // Presses while every edit takes long.
  mark = requests.length;
  rule(editing, { delay: 1500 }, 3);
  const presses = [await click('add:0')];
  check('Add opens the popup', presses[0].reply?.type === 9 && presses[0].reply.data.custom_id === 'add:0');
  presses.push(await add('Ann'));
  await until(() => since(mark, editing).length);
  for (const name of ['Bob', 'Cat', 'Dan']) presses.push(await add(name));
  presses.push(await click('remove'));
  const busy = presses.filter((p) => since(mark, editing).some((e) => e.start <= p.sent && !(e.end < p.r?.start))).length;
  check('answers within a second while an edit is slow', busy >= 3 && presses.every((p) => p.ms < 1000), `${presses.map((p) => p.ms)} ms, ${busy} during an edit`);
  await checkBoard('the board ends up with everyone', ['Ann', 'Bob', 'Cat', 'Dan'], 12_000);
  const counts = since(mark, editing).map((r) => ['Ann', 'Bob', 'Cat', 'Dan'].filter((n) => JSON.stringify(r.body).includes(n)).length);
  check('edits go out in order', counts.length > 1 && counts.every((c, n) => !n || c >= counts[n - 1]), String(counts));
  const calm = requests.length;
  await add('Ann');
  await sleep(300);
  check('a press that changes nothing does not edit the board', !since(calm, editing).length);

  // Pressed on the board itself: the answer carries the new board.
  mark = requests.length;
  const quick = await add('Zoe', 0, onBoard());
  check('a press on the board is answered with the new board', quick.reply?.type === 7 && JSON.stringify(quick.reply.data).includes('Zoe') && hasBanner(quick.reply.data) && equal(quick.reply.data.allowed_mentions, { parse: [] }));
  await sleep(400);
  await checkBoard('the board is right', ['Zoe']);
  check('that took one request', requests.length === mark + 1, since(mark, () => true).map((r) => r.method + ' ' + r.path.split('/')[1]).join());

  rule(answering, { delay: 900 }); // the first answer lands after the second one
  await Promise.all([add('Yan', 0, onBoard()), sleep(100).then(() => add('Xia', 0, onBoard()))]);
  await sleep(1200);
  await checkBoard('two quick presses that land in the wrong order end up right', ['Yan', 'Xia']);

  rule(editing, { delay: 900 }); // a normal edit that lands after a newer answer
  await add('Wes');
  await sleep(100);
  await add('Vic', 0, onBoard());
  await sleep(1200);
  await checkBoard('an older edit that lands late ends up right', ['Wes', 'Vic']);

  mark = requests.length;
  rule(answering, { status: 400, body: { message: 'Invalid Form Body' } });
  await add('Uma', 0, onBoard());
  await checkBoard('a refused one-step answer falls back to a normal one', ['Uma']);
  check('and is still answered', await until(() => since(mark, answering).some((r) => r.body.type === 6 && r.status === 200)));

  await takeOut('Zoe', 'Yan', 'Xia', 'Wes', 'Vic', 'Uma');
  await checkBoard('the extra players are gone again', ['Dan']);

  // Remove Dan through the private message.
  const list = (await click('remove')).reply?.data;
  const ticked = (await choose('pick-remove:0', ['Dan'], list)).reply;
  const gone = await click('confirm-remove', ticked?.data);
  const closed = await until(() => requests.find((r) => closing(r) && r.path.includes(gone.i.token)));
  check('confirming Remove answers and then deletes the private message', ticked?.type === 7 && gone.reply?.type === 6 && closed?.method === 'DELETE' && closed.start >= gone.r.end, JSON.stringify([ticked?.type, gone.reply, closed?.path]));
  await until(() => boardIsRight() && !JSON.stringify(boards()).includes('Dan'));
  check('the removed player is off the board', !JSON.stringify(boards()).includes('Dan'));

  // Chat.
  mark = requests.length;
  const old = boards()[0][0];
  const began = Date.now();
  for (let n = 0; n < 6; n++) { chat(); await sleep(150); }
  await sleep(7500);
  const posts = since(mark, posting);
  check('a burst of chat posts the board again once, after about 3 s', posts.length === 1 && posts[0].start - began > 2700 && posts[0].start - began < 4200, `after ${posts.map((p) => p.start - began)} ms`);
  check('that one is silent and has the banner', posts[0]?.body.flags === (CARD | SILENT) && posts[0].files[0]?.data.equals(banner) && hasBanner(posts[0].body), String(posts[0]?.body.flags));
  check('the old board is deleted', !messages.has(old) && since(mark, (r) => r.method === 'DELETE').length === 1);
  await checkBoard('the new board is right', ['Ann', 'Bob', 'Cat']);

  mark = requests.length;
  chat(ROOM, ME);
  chat(OTHER);
  await sleep(4000);
  check("the bot's own messages and other channels are ignored", requests.length === mark, since(mark, () => true).map((r) => `${r.method} ${r.path}`).join());
  newest[ROOM] = boards()[0][0];

  // A press while the board is being posted again.
  mark = requests.length;
  rule(posting, { delay: 1500 });
  chat();
  const slow = await until(() => since(mark, posting)[0]);
  await sleep(200);
  const eve = await add('Eve');
  check('answers within a second during a repost', slow && !slow.end && eve.ms < 1000, `${eve.ms} ms`);
  await checkBoard('a press during a repost is on the new board', ['Eve']);
  mark = requests.length;
  rule(posting, { delay: 900 });
  chat();
  await until(() => since(mark, posting)[0]);
  rule(answering, { delay: 1500 }); // lands on the old board after the new one is up
  await add('Tom', 0, onBoard());
  await sleep(2000);
  await checkBoard('so is one on the board itself', ['Tom']);
  await takeOut('Tom');
  await sleep(300);

  // Deleted boards.
  const [lost] = boards()[0];
  messages.delete(lost);
  tell('MESSAGE_DELETE', { id: lost, channel_id: ROOM });
  await checkBoard('a deleted board is posted again', ['Eve'], 2500);
  messages.delete(boards()[0]?.[0]);
  await add('Fay');
  await checkBoard('a board that is gone when edited is posted again', ['Fay'], 2500);

  // Too many requests.
  mark = requests.length;
  rule(editing, { status: 429, body: { message: 'You are being rate limited.', retry_after: 0.4, global: false } }, 2);
  await add('Gus');
  await checkBoard('429 is tried again', ['Gus']);
  const tries = since(mark, editing);
  check('it waits as long as Discord asked', tries.length === 3 && tries.every((r, n) => !n || r.start - tries[n - 1].end >= 390), tries.map((r) => r.start - tries[0].start).join());
  mark = requests.length;
  rule(answering, { status: 429, body: { retry_after: 0.2 } });
  await click('move');
  check('429 on an answer is tried again', await until(() => since(mark, answering).filter((r) => r.end).length === 2));

  // Things that go wrong, with tokens in the address.
  for (const act of [{ drop: true }, { status: 404, body: { message: 'Unknown interaction' } }, { status: 500, body: '<html>' }]) {
    rule(answering, act);
    await click('move');
    rule(closing, act);
    await click('close');
  }
  rule(editing, { drop: true });
  await add('Hal');
  await add('Ida');
  await checkBoard('goes on after failed requests', ['Hal', 'Ida']);
  check('says what failed', /interactions/.test(output) && /webhooks/.test(output) && /404 Unknown interaction/.test(output), output);

  // No permission for files.
  mark = requests.length;
  rule((r) => posting(r) && r.files.length, { status: 403, body: { message: 'Missing Permissions', code: 50013 } }, 9);
  chat();
  await until(() => since(mark, (r) => r.method === 'DELETE').length);
  const plain = since(mark, posting);
  check('403 on the banner falls back to a board without it', plain.length === 2 && !plain[1].files.length && !hasBanner(plain[1].body) && plain[1].body.flags === (CARD | SILENT), JSON.stringify(plain.map((r) => [r.status, r.files.length])));
  await add('Jon');
  await checkBoard('and goes on without it', ['Jon']);
  check('edits then leave the banner out too', !hasBanner(boards()[0]?.[1].body));
  rules = [];
  await add('Zed', 1);
  const again = interact(2, { name: 'queue', options: [{ type: 4, name: 'queues', value: 1 }] });
  commands.set(again.id, ROOM);
  tell('INTERACTION_CREATE', again);
  await until(() => hasBanner(boards()[0]?.[1].body) && boards().length === 1);
  await checkBoard('/queue tries the banner again', ['Jon']);
  check('/queue can switch to one queue and keeps everyone', readState()?.cabs.length === 1 && JSON.stringify(readState()).includes('Zed') && !/Cabinet/.test(JSON.stringify(boards())));
  check('and it is back', hasBanner(boards()[0]?.[1].body) && boards()[0][1].files.length === 1);
  await sleep(300);

  // The connection.
  const next = async (what, act, ms = 5000) => {
    const before = lines.length;
    act();
    check(what, await until(() => lines.length > before && identified(lines.at(-1)), ms));
    await sleep(300);
  };
  mark = requests.length;
  await next('reconnects and identifies again when the gateway closes', () => lines.at(-1).close(4000));
  check('looks where the board is, and leaves it if it is the last message', since(mark, (r) => r.method === 'GET').length === 1 && !since(mark, posting).length);
  mark = requests.length;
  await next('reconnects when the connection is cut', () => { lines.at(-1).cut(); newest[ROOM] = newId(); });
  await until(() => since(mark, posting).length);
  await checkBoard('chat while offline makes it post the board again');
  check('once', since(mark, posting).length === 1);
  await next('reconnects when Discord asks (op 7)', () => lines.at(-1).send({ op: 7, d: null, s: null, t: null }));

  gateway.interval = 250;
  await next('reconnects when the session is invalid (op 9)', () => lines.at(-1).send({ op: 9, d: false, s: null, t: null }));
  const count = lines.length;
  await sleep(1500);
  const beats = lines.at(-1).got.filter((p) => p.op === 1);
  check('sends heartbeats with the last number and stays connected', lines.length === count && beats.length >= 4 && beats.length <= 8 && beats.every((b) => b.d === b.seq), JSON.stringify(beats));
  lines.at(-1).send({ op: 1, d: null, s: null, t: null });
  gateway.acks = false;
  const silent = lines.at(-1);
  await next('reconnects when heartbeats are not answered', () => {});
  check('and closes the silent connection', !silent.open);
  gateway.interval = 41_250;
  gateway.acks = true;
  lines.at(-1).cut();
  await until(() => lines.at(-1).open && identified(lines.at(-1)));
  await sleep(300);
  await checkBoard('the board is still right');

  lines.at(-1).close(4004);
  await until(() => bot.code !== undefined);
  check('code 4004 stops the program with a clear message', bot.code === 1 && /did not accept the token/.test(bot.output), `exit ${bot.code}: ${bot.output.slice(-300)}`);
}

async function secondRun() {
  const before = await until(readState);
  let mark = requests.length;
  const count = lines.length;
  startBot();
  await until(() => lines.length > count && identified(lines.at(-1)), 15_000);
  await until(() => since(mark, (r) => r.method === 'GET').length);
  await sleep(500);
  await checkBoard('the queue is still there after a restart', ['Ann', 'Jon']);
  check('the restart changed nothing in the file', equal(readState()?.cabs, before.cabs));
  const begin = await click(buttonId('Start'));
  check('buttons from before the restart still work', begin.reply?.type === 6 && await until(() => readState()?.cabs[0].playing));
  await checkBoard('and the board follows', ['NOW PLAYING']);

  // The whole channel is gone.
  rule(posting, { status: 404, body: { message: 'Unknown Channel', code: 10003 } });
  chat();
  check('forgets the board when its channel is gone', await until(() => readState()?.board === null));
  mark = requests.length;
  const more = await add('Kim');
  check('and still answers', more.reply?.type === 6 && await until(() => JSON.stringify(readState()).includes('Kim')) && !since(mark, (r) => r.path.startsWith('/channels/')).length);

  lines.at(-1).close(4014);
  await until(() => bot.code !== undefined);
  check('code 4014 stops the program too', bot.code === 1 && /4014/.test(bot.output), `exit ${bot.code}: ${bot.output.slice(-300)}`);

  writeFileSync(stateFile, '{"cabs": [');
  startBot();
  await until(() => bot.code !== undefined);
  check('a broken state file stops the program and is kept', bot.code !== 0 && bot.code !== undefined && readFileSync(stateFile, 'utf8') === '{"cabs": [', bot.output.slice(-300));
}

server.listen(0, '127.0.0.1', async () => {
  try {
    await firstRun();
    if (bot.code === 1) await secondRun();
    else check('the second part could run', false, bot.output);
    // Everything that changes the board, in the order it was asked for.
    const updates = requests.filter((r) => (r.path.startsWith('/channels/') && r.method !== 'GET') || (answering(r) && commands.has(r.path.split('/')[2])));
    const overlap = updates.find((r, n) => n && !(updates[n - 1].end <= r.start));
    check(`board updates never overlap (${updates.length} of them)`, !overlap, `${overlap?.method} ${overlap?.path}`);
    check('every request has the token', requests.every((r) => r.auth === `Bot ${TOKEN}`));
    check('no request that Discord would not know', !requests.some((r) => r.status === 404 && /Fake Discord/.test(normal(r)[1]?.message)));
    check('no token in the output', !output.includes(TOKEN) && !secrets.some((s) => output.includes(s)), output);
  } catch (err) {
    check('the test itself ran', false, err.stack);
  }
  bot.child.kill();
  await until(() => bot.code !== undefined, 2000);
  if (process.env.SHOW) console.log(`\n--- output of the bot ---\n${output}`);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(failed ? `\n${failed} failed` : '\nAll good');
  process.exit(failed ? 1 : 0);
});
