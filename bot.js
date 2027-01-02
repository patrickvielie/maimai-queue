// Connects the queue to Discord. The board and its buttons are in commands.js.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COMMANDS, board, expire, loadState, pickedCabinets, press, setCabinets } from './commands.js';

const API = 'https://discord.com/api/v10';
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
const PERMISSIONS = 1024 + 2048 + 16384 + 32768; // see channels, send messages, embed links, attach files
const INTENTS = 512; // only to notice new messages, not what they say
const STICK_AFTER_MS = 3000;
const SILENT = 4096; // no notification sound when the board is posted again

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
if (existsSync(at('.env'))) process.loadEnvFile(at('.env'));
const token = process.env.DISCORD_TOKEN?.trim();
if (!token) stop('No bot token yet. Put it in a file named .env, as shown in README.md.');

const config = JSON.parse(readFileSync(at('config.json'), 'utf8'));
const dataDir = process.env.DATA_DIR || at('data');
const stateFile = `${dataDir}/discord.json`;
mkdirSync(dataDir, { recursive: true });
let state = loadState(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null);
let me = ''; // the bot's own user id
let banner = existsSync(at('banner.gif')) ? readFileSync(at('banner.gif')) : null; // the moving strip on top of the board
let shown = ''; // the board as last sent, to skip edits that change nothing

function stop(message) {
  console.error(message);
  process.exit(1);
}
function save() {
  writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
  renameSync(`${stateFile}.tmp`, stateFile);
}

// A new board message carries the banner file. Edits keep the one it already has.
function withBanner(json) {
  const form = new FormData();
  form.append('payload_json', json);
  form.append('files[0]', new Blob([banner], { type: 'image/gif' }), 'banner.gif');
  return form;
}

async function api(method, path, body, { upload = false, tries = 3 } = {}) {
  const json = body && JSON.stringify(body);
  const file = upload && banner;
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bot ${token}`, ...(!file && { 'Content-Type': 'application/json' }), 'User-Agent': 'DiscordBot (https://discord.com, 1.0)' },
    body: file ? withBanner(json) : json,
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => null); // some replies are empty
  if (res.status === 429 && tries > 1) {
    await new Promise((r) => setTimeout(r, (data?.retry_after ?? 1) * 1000));
    return api(method, path, body, { upload, tries: tries - 1 });
  }
  if (!res.ok) throw Object.assign(new Error(`${method} ${path.replace(/(interactions|webhooks)\/.*/, '$1')}: ${res.status} ${data?.message ?? ''}`), { status: res.status });
  return data;
}

// Updates go out one at a time, so an older board never lands on top of a newer one.
let line = Promise.resolve();
const later = (job) => (line = line.then(() => job()).catch((err) => console.error(err.message)));

function view() {
  const card = board(state, config);
  if (banner) card.components[0].components.unshift({ type: 12, items: [{ media: { url: 'attachment://banner.gif' } }] });
  return { ...card, allowed_mentions: { parse: [] } }; // never pings, even if a name looks like one
}

async function refresh() {
  if (!state.board) return;
  const { channel, message } = state.board;
  const body = view();
  const json = JSON.stringify(body);
  if (json === shown) return;
  try {
    await api('PATCH', `/channels/${channel}/messages/${message}`, body);
    shown = json;
  } catch (err) {
    if (err.status !== 404) throw err;
    if (state.board?.message === message) await repost(); // someone deleted it
  }
}

// Posts the board at the bottom of the channel and removes the old one.
async function repost() {
  const old = state.board;
  if (!old) return;
  const { channel } = old;
  const body = view();
  try {
    const sent = await api('POST', `/channels/${channel}/messages`, { ...body, flags: body.flags | SILENT }, { upload: true });
    await replaceBoard(old, channel, sent.id, body);
  } catch (err) {
    if (err.status === 403 && banner) {
      console.error('Could not post the banner, so going on without it. Give the bot the Attach Files permission to get it back.');
      banner = null;
      return repost();
    }
    if (err.status === 404) { // the whole channel is gone; /queue picks a new one
      state.board = null;
      save();
    }
    throw err;
  }
}

// Chat pushes the board up, so bring it back down. Waits a little, so a busy chat moves it once.
let sticking = null;
function stick() {
  sticking ??= setTimeout(() => {
    sticking = null;
    later(repost);
  }, STICK_AFTER_MS);
}

// `body` is what was really sent. The queue may have changed since.
async function replaceBoard(old, channel, message, body) {
  state.board = { channel, message };
  shown = JSON.stringify(body);
  save();
  if (old) await api('DELETE', `/channels/${old.channel}/messages/${old.message}`).catch(() => {});
}

const answer = (i, reply, options) => api('POST', `/interactions/${i.id}/${i.token}/callback?with_response=true`, reply, options);

function onInteraction(i) {
  if (!i.member) return;
  if (i.type === 2) return onCommand(i);
  if (i.type !== 3 && i.type !== 5) return;
  if (expire(state, Date.now())) save();
  const { reply, changed, close } = press(state, i, Date.now());
  // Discord only waits 3 seconds, so this does not stand in line behind board updates.
  answer(i, reply)
    .then(() => close && api('DELETE', `/webhooks/${i.application_id}/${i.token}/messages/@original`))
    .catch((err) => console.error(err.message));
  if (!changed) return;
  save();
  later(refresh);
}

// /queue picks the channel the board lives in.
function onCommand(i) {
  if (i.data.name !== 'queue') return;
  later(async () => {
    const cabinets = pickedCabinets(i);
    if (cabinets) {
      setCabinets(state, cabinets, Date.now());
      save();
    }
    const old = state.board;
    const body = view();
    const reply = await answer(i, { type: 4, data: body }, { upload: true });
    await replaceBoard(old, i.channel_id, reply.resource.message.id, body);
  });
}

function onMessage(m) {
  if (m.author.id !== me && m.channel_id === state.board?.channel) stick();
}

// Catches up on chat and deletions that happened while the bot was offline.
async function catchUp() {
  if (!state.board) return;
  const channel = await api('GET', `/channels/${state.board.channel}`);
  if (channel.last_message_id === state.board.message) await refresh();
  else await repost();
}

// --- Live connection. Reconnects by itself when Wi-Fi drops or Discord asks. ---
let wait = 1000;
function connect() {
  const ws = new WebSocket(GATEWAY);
  let beat = null;
  let seq = null;
  let answered = true;
  let over = false;
  const send = (op, d) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ op, d }));
  const end = (code) => {
    if (over) return;
    over = true;
    clearInterval(beat);
    if (code === 4004) stop('Discord did not accept the token. Copy it again from the Bot page into .env.');
    if (code >= 4010 && code <= 4014) stop(`Discord refused the connection (code ${code}).`);
    try { ws.close(); } catch {}
    console.log(`Connection lost. Trying again in ${wait / 1000}s.`);
    setTimeout(connect, wait);
    wait = Math.min(wait * 2, 60_000);
  };
  const heartbeat = () => {
    if (!answered) return end();
    answered = false;
    send(1, seq);
  };
  beat = setTimeout(end, 30_000); // no hello at all
  ws.onclose = (ev) => end(ev.code);
  ws.onerror = () => end();
  ws.onmessage = (ev) => {
    if (over) return;
    const { op, d, s, t } = JSON.parse(ev.data);
    if (s) seq = s;
    if (op === 10) {
      clearTimeout(beat);
      beat = setInterval(heartbeat, d.heartbeat_interval);
      send(2, { token, intents: INTENTS, properties: { os: process.platform, browser: 'node', device: 'node' } });
    } else if (op === 11) answered = true;
    else if (op === 1) send(1, seq);
    else if (op === 7 || op === 9) end();
    else if (t === 'READY') {
      wait = 1000;
      me = d.user.id;
      console.log(`Online as ${d.user.username}. Type /queue in any channel to put the board there.`);
      console.log(`Invite link: https://discord.com/oauth2/authorize?client_id=${d.application.id}&scope=bot+applications.commands&permissions=${PERMISSIONS}`);
      api('PUT', `/applications/${d.application.id}/commands`, COMMANDS).catch((err) => console.error(err.message));
      later(catchUp);
    } else if (t === 'INTERACTION_CREATE') onInteraction(d);
    else if (t === 'MESSAGE_CREATE') onMessage(d);
    else if (t === 'MESSAGE_DELETE' && d.id === state.board?.message) later(repost);
  };
}

setInterval(() => {
  if (expire(state, Date.now())) save();
  later(refresh);
}, 60_000);
connect();
