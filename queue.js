// Queue rules for one cabinet with two sides. No I/O here, so it is easy to test.
import { randomUUID } from 'node:crypto';

export const SKIP_AFTER_MS = 60_000; // how long a called player has before others can skip them
export const MAX_SKIPS = 3; // removed from the queue on this many skips
export const IDLE_RESET_MS = 6 * 60 * 60_000; // clears yesterday's leftovers
export const SOLO_BELOW = 3; // playing alone is allowed while fewer turns than this are waiting
const MAX_QUEUE = 50;
const MIN = 60_000;

export class QueueError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const emptyState = () => ({ playing: null, queue: [], durations: [], lastActivity: 0 });

// Calendar day in the server's own time zone.
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// Counts a finished turn for everyone in it. Only today is kept.
function record(state, entries, now) {
  const day = dayOf(now);
  if (state.today?.day !== day) state.today = { day, players: [] };
  for (const name of entries.flatMap((e) => e.names)) {
    let player = state.today.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!player) state.today.players.push((player = { name, turns: 0 }));
    player.turns += 1;
    player.lastAt = now;
  }
}

// Groups the queue into turns. A solo pairs with the next solo in line, even past
// a duo: they fill an empty side, so nobody in between waits any longer.
// Players marked `alone` keep the cabinet to themselves.
export function groupTurns(queue) {
  const rest = [...queue];
  const turns = [];
  while (rest.length) {
    let pool = turns.length === 0 ? rest.filter((e) => !e.away) : rest;
    if (!pool.length) pool = rest;
    const turn = [pool[0]];
    if (pool[0].names.length === 1 && !pool[0].alone) {
      const partner = pool.slice(1).find((e) => e.names.length === 1 && !e.alone);
      if (partner) turn.push(partner);
    }
    for (const e of turn) rest.splice(rest.indexOf(e), 1);
    turns.push(turn);
  }
  return turns;
}

function sync(state, now) {
  if (state.queue.every((e) => e.away)) state.queue.forEach((e) => (e.away = false));
  const called = state.playing ? [] : (groupTurns(state.queue)[0] ?? []);
  for (const e of state.queue) e.calledAt = called.includes(e) ? (e.calledAt ?? now) : null;
  state.lastActivity = now;
}

function cleanNames(names) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 2) {
    throw new QueueError('Enter one name, or two for a duo.');
  }
  return names.map((n) => {
    const name = typeof n === 'string' ? n.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim() : '';
    if (!name) throw new QueueError(names.length === 2 ? 'Enter both names.' : 'Enter a name.');
    if ([...name].length > 16) throw new QueueError('Names can be up to 16 characters.');
    return name;
  });
}

export function join(state, { names, device, alone = false }, now) {
  const clean = cleanNames(names);
  if (alone && clean.length > 1) throw new QueueError('Playing alone is for one player. Leave the partner name empty.');
  if (alone && !soloAllowed(state)) throw soloRefused();
  if (typeof device !== 'string' || device.length < 16 || device.length > 100) {
    throw new QueueError('Reload the page and try again.');
  }
  const everyone = [...(state.playing?.entries ?? []), ...state.queue];
  if (state.queue.length >= MAX_QUEUE) throw new QueueError('The queue is full.', 409);
  const taken = new Set(everyone.flatMap((e) => e.names.map((n) => n.toLowerCase())));
  for (const n of clean) {
    if (taken.has(n.toLowerCase())) throw new QueueError(`"${n}" is already taken. Pick another name.`, 409);
    taken.add(n.toLowerCase());
  }
  const entry = { id: randomUUID(), device, names: clean, skips: 0, away: false, alone, calledAt: null };
  state.queue.push(entry);
  sync(state, now);
  return entry;
}

// A device can add several players, and may only remove the ones it added.
function mine(state, device, id) {
  const entry = state.queue.find((e) => e.id === id && e.device === device);
  if (!entry) throw new QueueError('That player is not waiting in the queue.', 404);
  return entry;
}

// Works while waiting or playing. A solo's partner keeps playing.
export function leave(state, { device, id }, now) {
  const { playing } = state;
  const entry = playing?.entries.find((e) => e.id === id && e.device === device);
  if (entry) {
    record(state, [entry], now);
    playing.entries.splice(playing.entries.indexOf(entry), 1);
    if (!playing.entries.length) endTurn(state, now);
    sync(state, now);
    return;
  }
  state.queue.splice(state.queue.indexOf(mine(state, device, id)), 1);
  sync(state, now);
}

// Takes one player off by name, waiting or playing. A partner stays in as a solo.
export function removeName(state, name, now) {
  const entry = findName(state, name);
  if (entry.names.length === 1) return leave(state, { device: entry.device, id: entry.id }, now);
  const [gone] = entry.names.splice(entry.names.findIndex((n) => same(n, name)), 1);
  if (state.playing?.entries.includes(entry)) record(state, [{ names: [gone] }], now);
  sync(state, now);
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
export function findName(state, name) {
  const entry = [...(state.playing?.entries ?? []), ...state.queue].find((e) => e.names.some((n) => same(n, name)));
  if (!entry) throw new QueueError(`"${name}" is not in the queue.`, 404);
  return entry;
}

export function back(state, { device, id }, now) {
  mine(state, device, id).away = false;
  sync(state, now);
}

export const soloAllowed = (state) => groupTurns(state.queue).length < SOLO_BELOW;
export const soloRefused = () => new QueueError(`Playing alone only works while fewer than ${SOLO_BELOW} pairs are waiting.`, 409);

// Lets a player have their next turn alone, or takes that back. It lasts for one turn.
export function setAlone(state, { id, alone }, now) {
  const entry = state.queue.find((e) => e.id === id && e.names.length === 1);
  if (!entry) throw new QueueError('That player is not waiting on their own.', 404);
  if (alone && !entry.alone && !soloAllowed(state)) throw soloRefused();
  entry.alone = alone;
  sync(state, now);
}

// `ids` is who the caller saw on screen, so a stale tap cannot start someone else's turn.
export function start(state, { ids }, now) {
  if (state.playing) throw new QueueError('Someone is already playing.', 409);
  const turn = groupTurns(state.queue)[0];
  if (!turn) throw new QueueError('Nobody is waiting.', 409);
  const same = Array.isArray(ids) && ids.length === turn.length && turn.every((e) => ids.includes(e.id));
  if (!same) throw new QueueError('The queue just changed. Check who is up and try again.', 409);
  state.queue = state.queue.filter((e) => !turn.includes(e));
  state.queue.forEach((e) => (e.away = false));
  state.playing = { id: randomUUID(), entries: turn, startedAt: now };
  sync(state, now);
}

function endTurn(state, now) {
  const took = now - state.playing.startedAt;
  // Ignore accidental taps and forgotten turns, which would skew the estimate.
  if (took >= 4 * MIN && took <= 30 * MIN) state.durations = [...state.durations, took].slice(-20);
  state.playing = null;
}

// Finished players go to the bottom of the list and stay there until they leave.
export function done(state, { id }, now) {
  if (!state.playing || state.playing.id !== id) throw new QueueError('That turn has already ended.', 409);
  const { entries } = state.playing;
  record(state, entries, now);
  for (const e of entries) state.queue.push(Object.assign(e, { skips: 0, away: false, alone: false, calledAt: null }));
  endTurn(state, now);
  sync(state, now);
}

// Moves one waiting player to the bottom of another cabinet's queue.
// A duo partner keeps their place and becomes a single player.
export function move(from, to, name, now) {
  const entry = from.queue.find((e) => e.names.some((n) => same(n, name)));
  if (!entry) throw new QueueError('That player is not waiting in the queue.', 404);
  if (to.queue.length >= MAX_QUEUE) throw new QueueError('That queue is full.', 409);
  const names = entry.names.splice(entry.names.findIndex((n) => same(n, name)), 1);
  if (!entry.names.length) from.queue.splice(from.queue.indexOf(entry), 1);
  to.queue.push({ id: randomUUID(), device: entry.device, names, skips: 0, away: false, alone: false, calledAt: null });
  sync(from, now);
  sync(to, now);
}

// The website makes people wait first. The Discord bot passes 0.
export function skip(state, { id }, now, waitMs = SKIP_AFTER_MS) {
  const entry = state.queue.find((e) => e.id === id);
  if (!entry || !entry.calledAt) throw new QueueError('That player is not up right now.', 409);
  if (now - entry.calledAt < waitMs) throw new QueueError('Give them a minute to show up first.', 409);
  entry.skips += 1;
  if (entry.skips < MAX_SKIPS) stepBack(state, entry);
  else state.queue.splice(state.queue.indexOf(entry), 1);
  sync(state, now);
}

// Puts an entry right behind the next turn.
function stepBack(state, entry) {
  state.queue.splice(state.queue.indexOf(entry), 1);
  const next = groupTurns(state.queue)[0];
  state.queue.splice(next ? state.queue.indexOf(next[0]) + 1 : 0, 0, entry);
  entry.calledAt = null;
  entry.away = true;
}

// When one player is up with an empty side and no single player to share with:
// who could join them, and which turn could go first instead. Otherwise null.
export function openSpot(state) {
  const turn = state.playing ? [] : (groupTurns(state.queue)[0] ?? []);
  const [up] = turn;
  if (turn.length !== 1 || up.names.length > 1 || up.alone) return null;
  const waiting = state.queue.filter((e) => e !== up);
  const [next] = groupTurns(waiting);
  const joiners = waiting.filter((e) => !e.alone).sort((a, b) => a.away - b.away); // just skipped comes last
  const spot = { up, joiners, next: next && !next[0].away ? next : null };
  return spot.joiners.length || spot.next ? spot : null;
}

// `id` is who was up on screen, so a late press cannot change another turn.
function checkSpot(state, id) {
  const spot = openSpot(state);
  if (spot?.up.id !== id) throw new QueueError('The queue just changed. Check who is up and try again.', 409);
  return spot;
}

// One waiting player joins whoever is up. A duo partner keeps their place.
export function fillSpot(state, { id, name }, now) {
  const { up, joiners } = checkSpot(state, id);
  const entry = joiners.find((e) => e.names.some((n) => same(n, name)));
  if (!entry) throw new QueueError('That player is not waiting in the queue.', 404);
  const names = entry.names.splice(entry.names.findIndex((n) => same(n, name)), 1);
  if (!entry.names.length) state.queue.splice(state.queue.indexOf(entry), 1);
  const joined = { ...entry, id: randomUUID(), names, away: false, calledAt: null };
  state.queue.splice(state.queue.indexOf(up) + 1, 0, joined);
  sync(state, now);
}

// The next turn goes first, and whoever is up plays right after. Not counted as a skip.
export function letPass(state, { id, nextId }, now) {
  const { up, next } = checkSpot(state, id);
  if (next?.[0].id !== nextId) throw new QueueError('The queue just changed. Check who is next and try again.', 409);
  stepBack(state, up);
  sync(state, now);
}

// Skips one player who is up. A duo partner stays up as a single player.
export function skipName(state, name, now, waitMs) {
  const entry = state.queue.find((e) => e.calledAt && e.names.some((n) => same(n, name)));
  if (!entry) throw new QueueError('That player is not up right now.', 409);
  if (entry.names.length === 1) return skip(state, { id: entry.id }, now, waitMs);
  const names = entry.names.splice(entry.names.findIndex((n) => same(n, name)), 1);
  const alone = { ...entry, id: randomUUID(), names };
  state.queue.splice(state.queue.indexOf(entry) + 1, 0, alone);
  skip(state, { id: alone.id }, now, waitMs);
}

export function expire(state, now) {
  let changed = false;
  if (state.today && state.today.day !== dayOf(now)) {
    delete state.today;
    changed = true;
  }
  if ((state.playing || state.queue.length) && now - state.lastActivity >= IDLE_RESET_MS) {
    state.playing = null;
    state.queue = [];
    changed = true;
  }
  return changed;
}

// The starting guess counts as three credits, so a single odd one cannot swing it.
export function averageMs(state, startingMinutes) {
  const total = state.durations.reduce((a, b) => a + b, startingMinutes * MIN * 3);
  return total / (state.durations.length + 3);
}

// What browsers may see. Never includes `device`, which is what proves an entry is yours.
export function publicView(state, startingMinutes, now) {
  const view = (e) => ({ id: e.id, names: e.names, away: e.away, skips: e.skips, calledAt: e.calledAt });
  return {
    now,
    averageMs: averageMs(state, startingMinutes),
    skipAfterMs: SKIP_AFTER_MS,
    maxSkips: MAX_SKIPS,
    playing: state.playing && {
      id: state.playing.id,
      startedAt: state.playing.startedAt,
      entries: state.playing.entries.map(view),
    },
    turns: groupTurns(state.queue).map((t) => t.map(view)),
    today: [...(state.today?.players ?? [])].sort((a, b) => b.turns - a.turns || b.lastAt - a.lastAt),
  };
}
