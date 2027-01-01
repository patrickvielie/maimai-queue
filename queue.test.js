import test from 'node:test';
import assert from 'node:assert/strict';
import * as q from './queue.js';

const M = 60_000;
const T = 1_000_000;
const dev = (n) => `device-${n}-0123456789`;
function setup(...groups) {
  const s = q.emptyState();
  for (const g of groups) q.join(s, { names: g.split('+'), device: dev(g) }, T);
  return s;
}
const turns = (s) => q.groupTurns(s.queue).map((t) => t.flatMap((e) => e.names).join('+'));
const idOf = (s, n) => [...(s.playing?.entries ?? []), ...s.queue].find((e) => e.names.includes(n)).id;
const startNext = (s, now) => q.start(s, { ids: q.groupTurns(s.queue)[0].map((e) => e.id) }, now);

test('solos pair up, duos stay together, solos can pair past a duo', () => {
  assert.deepEqual(turns(setup('A', 'B', 'C')), ['A+B', 'C']);
  assert.deepEqual(turns(setup('A', 'X+Y', 'B', 'C')), ['A+B', 'X+Y', 'C']);
});

test('full turn: start, done, next is called', () => {
  const s = setup('A', 'X+Y', 'B');
  startNext(s, T);
  assert.deepEqual(turns(s), ['X+Y']);
  assert.equal(s.queue[0].calledAt, null);
  const id = s.playing.id;
  q.done(s, { id }, T + 10 * M);
  assert.deepEqual(turns(s), ['X+Y', 'A+B']);
  assert.equal(s.queue[0].calledAt, T + 10 * M);
  assert.equal(s.queue[1].calledAt, null);
  assert.deepEqual(s.durations, [10 * M]);
  assert.throws(() => q.done(s, { id }, T + 10 * M), /already ended/);
});

test('leaving mid-turn: the partner plays on, and the last one out ends the turn', () => {
  const s = setup('A', 'B', 'X+Y');
  startNext(s, T);
  q.leave(s, { device: dev('A'), id: idOf(s, 'A') }, T + 5 * M);
  assert.deepEqual(s.playing.entries.flatMap((e) => e.names), ['B']);
  q.leave(s, { device: dev('B'), id: idOf(s, 'B') }, T + 10 * M);
  assert.equal(s.playing, null);
  assert.deepEqual(turns(s), ['X+Y']);
  assert.equal(s.queue[0].calledAt, T + 10 * M);
  assert.deepEqual(s.today.players.map((p) => [p.name, p.turns]), [['A', 1], ['B', 1]]);
});

test('a player who finishes alone is called again with a fresh minute', () => {
  const s = setup('A');
  startNext(s, T);
  q.done(s, { id: s.playing.id }, T + 10 * M);
  assert.deepEqual(turns(s), ['A']);
  assert.equal(s.queue[0].calledAt, T + 10 * M);
});

test('start refuses a stale screen', () => {
  const s = setup('A');
  const ids = [idOf(s, 'A')];
  q.join(s, { names: ['B'], device: dev('B') }, T);
  assert.throws(() => q.start(s, { ids }, T), /just changed/);
});

test('skip needs a minute, then drops the player back one turn', () => {
  const s = setup('A', 'X+Y', 'P+Q');
  assert.throws(() => q.skip(s, { id: idOf(s, 'A') }, T + 59_000), /minute/);
  q.skip(s, { id: idOf(s, 'A') }, T + M);
  assert.deepEqual(turns(s), ['X+Y', 'A', 'P+Q']);
  assert.throws(() => q.skip(s, { id: idOf(s, 'P') }, T + 9 * M), /not up/);
});

test('a skipped partner does not block the other player, and can come back', () => {
  const s = setup('A', 'B');
  q.skip(s, { id: idOf(s, 'A') }, T + M);
  assert.deepEqual(turns(s), ['B', 'A']);
  q.back(s, { device: dev('A'), id: idOf(s, 'A') }, T + M);
  assert.deepEqual(turns(s), ['B+A']);
});

test('skipping a solo ahead of a duo costs one turn, not two', () => {
  const s = setup('A', 'B', 'X+Y', 'C');
  q.skip(s, { id: idOf(s, 'A') }, T + M);
  assert.deepEqual(turns(s), ['B+C', 'A', 'X+Y']);
});

test('third skip removes the player', () => {
  const s = setup('A');
  for (let i = 1; i <= 3; i++) q.skip(s, { id: s.queue[0].id }, T + i * M);
  assert.equal(s.queue.length, 0);
});

test('join rejects duplicates, blanks and bad input', () => {
  const s = setup('A');
  const j = (names, device = dev('new')) => () => q.join(s, { names, device }, T);
  assert.throws(j(['a']), /taken/);
  assert.throws(j(['Z', 'z']), /taken/);
  assert.throws(j(['  ']), /Enter a name/);
  assert.throws(j(['x'.repeat(17)]), /16/);
  assert.throws(j('Z'), /one name/);
  assert.throws(j([5]), /Enter a name/);
});

test('one device can add several players but not remove anyone else', () => {
  const s = setup('A');
  const device = dev('shared');
  q.join(s, { names: ['B'], device }, T);
  q.join(s, { names: ['C'], device }, T);
  assert.throws(() => q.leave(s, { device, id: idOf(s, 'A') }, T), /not waiting/);
  assert.throws(() => q.leave(s, { device }, T), /not waiting/);
  q.leave(s, { device, id: idOf(s, 'B') }, T);
  assert.deepEqual(turns(s), ['A+C']);
});

test('average starts from the guess and moves toward real times', () => {
  const s = q.emptyState();
  assert.equal(q.averageMs(s, 12), 12 * M);
  s.durations = [16 * M];
  assert.equal(q.averageMs(s, 12), 13 * M);
});

test('played today counts finished turns per name and clears the next day', () => {
  const noon = new Date(2026, 0, 5, 12).getTime();
  const s = setup('Kai', 'X+Y');
  const play = (now) => { startNext(s, now); q.done(s, { id: s.playing.id }, now + 10 * M); };
  play(noon);
  assert.deepEqual(q.publicView(s, 12, noon).today.map((p) => p.name), ['Kai']);
  play(noon + 20 * M);
  q.leave(s, { device: dev('Kai'), id: idOf(s, 'Kai') }, noon + 40 * M);
  q.join(s, { names: ['KAI'], device: dev('Kai') }, noon + 40 * M);
  play(noon + 40 * M);
  play(noon + 60 * M);
  assert.deepEqual(q.publicView(s, 12, noon).today.map((p) => [p.name, p.turns]), [['Kai', 2], ['X', 2], ['Y', 2]]);
  assert.equal(q.expire(s, noon + 80 * M), false);
  assert.equal(q.expire(s, noon + 24 * 60 * M), true);
  assert.deepEqual(q.publicView(s, 12, noon).today, []);
});

test('old queues expire; device keys never leave the server', () => {
  const s = setup('A', 'B', 'C');
  startNext(s, T);
  assert.ok(!JSON.stringify(q.publicView(s, 12, T)).includes('device'));
  assert.equal(q.expire(s, T + M), false);
  assert.equal(q.expire(s, T + q.IDLE_RESET_MS), true);
  assert.equal(s.queue.length, 0);
});
