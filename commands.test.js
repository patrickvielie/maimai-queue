import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from './queue.js';
import { board, loadState, press, setCabinets } from './commands.js';

const T = 1_000_000;
const M = 60_000;
const config = { outlet: 'Test' };
const kai = '10000000000000001';
const member = (id) => ({ user: { id } });
const add = (s, name, partner = '', n = 0) => press(s, {
  type: 5, member: member(kai),
  data: { custom_id: `add:${n}`, components: [['name', name], ['partner', partner]].map(([custom_id, value]) => ({ type: 18, component: { custom_id, value } })) },
}, T);
const addAlone = (s, name, partner = '', n = 0) => press(s, {
  type: 5, member: member(kai),
  data: { custom_id: `add:${n}`, components: [{ custom_id: 'name', value: name }, { custom_id: 'partner', value: partner }, { custom_id: 'alone', values: ['yes'] }].map((component) => ({ component })) },
}, T);
const click = (s, custom_id, now = T, values, message) => press(s, { type: 3, member: member(kai), message, data: { custom_id, values } }, now);
const removeNow = (s, ...names) => {
  const shown = click(s, 'remove').reply.data;
  return click(s, 'confirm-remove', T, undefined, click(s, 'pick-remove:0', T, names, shown).reply.data);
};
const rows = (s) => board(s, config).components[0].components.filter((c) => c.type === 1).map((r) => r.components);
const row = (s, n = 0) => [...rows(s)[n], ...(rows(s)[2] ?? [])]; // one cabinet's buttons and the shared ones
const labels = (s, n) => row(s, n).map((b) => b.label);
const id = (s, label, n) => row(s, n).find((b) => b.label === label).custom_id;
const queue = (s, n = 0) => s.cabs[n].queue.map((e) => e.names.join('+'));
const text = (r) => r.reply.data.content;
const options = (r) => r.reply.data.components.flatMap((c) => c.components[0].options ?? []);
const closer = (r) => r.reply.data.components.at(-1).components.at(-1);

test('one account adds many players, solo or as a pair', () => {
  const s = loadState();
  assert.equal(click(s, 'add:0').reply.type, 9);
  assert.ok(add(s, 'sirrah').changed);
  assert.ok(add(s, 'Kai Tan', ' asdasd ').changed);
  assert.deepEqual(queue(s), ['sirrah', 'Kai Tan+asdasd']);
  assert.match(text(add(s, 'SIRRAH')), /already taken/);
  assert.match(text(add(s, '  ')), /Enter a name/);
  assert.equal(s.cabs[0].queue.length, 2);
});

test('the board only shows buttons that do something', () => {
  const s = loadState();
  assert.deepEqual(labels(s), ['Add']);
  add(s, 'A');
  assert.deepEqual(labels(s), ['Start', 'Add', 'Skip', 'Remove', 'Move', 'Go solo']);
  click(s, id(s, 'Start'));
  assert.deepEqual(labels(s), ['Done', 'Add', 'Remove']);
});

test('start and done, and late presses change nothing', () => {
  const s = loadState();
  add(s, 'A', 'B');
  add(s, 'C', 'D');
  const start = id(s, 'Start');
  assert.ok(click(s, start).changed);
  assert.match(text(click(s, start)), /already playing/);
  const done = id(s, 'Done');
  assert.ok(click(s, done, T + 10 * M).changed);
  assert.deepEqual(queue(s), ['C+D', 'A+B']);
  assert.match(text(click(s, done)), /already ended/);
  assert.match(text(click(s, start)), /just changed/);
  assert.equal(s.cabs[0].playing, null);
});

test('remove lists everyone, and a partner stays in', () => {
  const s = loadState();
  add(s, 'A', 'B');
  add(s, 'C');
  click(s, id(s, 'Start'));
  assert.deepEqual(options(click(s, 'remove')).map((o) => [o.value, o.description]), [['A', 'Cabinet 1, playing now, with B'], ['B', 'Cabinet 1, playing now, with A'], ['C', 'Cabinet 1']]);
  const r = removeNow(s, 'B');
  assert.ok(r.changed && r.close);
  assert.deepEqual(options(click(s, 'remove')).map((o) => o.value), ['A', 'C']);
  assert.deepEqual(s.cabs[0].playing.entries[0].names, ['A']);
  removeNow(s, 'A');
  removeNow(s, 'C');
  assert.deepEqual(labels(s), ['Add']);
});

const skipNow = (s, who, n = 0) => {
  const list = click(s, id(s, 'Skip', n));
  return click(s, 'pick-skip:0', T, [options(list).find((o) => o.label === who).value]);
};
const up = (s) => board(s, config).components[0].components.map((c) => c.content ?? '').find((c) => c.includes('UP NOW')).match(/^## (.*)$/m)[1];

test('skip acts at once for one player', () => {
  const s = loadState();
  addAlone(s, 'A');
  add(s, 'B', 'C');
  const skip = id(s, 'Skip');
  assert.ok(click(s, skip).changed);
  assert.equal(up(s), 'B + C');
  assert.match(text(click(s, skip)), /just changed/); // a second press does not hit B and C
});

test('skip asks who when two singles are up', () => {
  const s = loadState();
  for (const n of ['A', 'B:1', 'C', 'D']) add(s, n); // a name may contain a colon
  const r = click(s, id(s, 'Skip'));
  assert.ok(!r.changed);
  assert.deepEqual(options(r).map((o) => o.label), ['A', 'B:1', 'Both players']);
  assert.equal(closer(r).label, 'Cancel');
  const stale = options(r).map((o) => o.value);
  const done = skipNow(s, 'B:1');
  assert.ok(done.changed && done.close);
  assert.equal(up(s), 'A + C');
  assert.match(text(click(s, 'pick-skip:0', T, [stale[1]])), /not up right now/);
  assert.match(text(click(s, 'pick-skip:0', T, [stale[2]])), /just changed/);
  assert.equal(up(s), 'A + C');
  assert.doesNotMatch(JSON.stringify(board(s, config)), /skipped|Bring back/);
  click(s, id(s, 'Start')); // once they play, everyone skipped is back in line by themselves
  assert.ok(s.cabs[0].queue.every((e) => !e.away));
});

test('skipping one of a duo keeps the partner up, in either cabinet', () => {
  const s = loadState();
  add(s, 'A', 'B', 1);
  add(s, 'C', '', 1);
  add(s, 'Z'); // the other cabinet is left alone
  assert.ok(skipNow(s, 'A', 1).changed);
  click(s, id(s, 'Start', 1));
  assert.deepEqual(s.cabs[1].playing.entries.map((e) => e.names), [['B'], ['C']]);
  assert.deepEqual([queue(s, 0), queue(s, 1)], [['Z'], ['A']]);
});

test('skipping both singles with a duo between them gives the duo the turn', () => {
  const s = loadState();
  add(s, 'A');
  add(s, 'X', 'Y');
  add(s, 'B'); // A + B are up, X + Y are next
  assert.ok(skipNow(s, 'Both players').changed);
  click(s, id(s, 'Start'));
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names), [['X', 'Y']]);
  click(s, id(s, 'Done'));
  click(s, id(s, 'Start')); // they only dropped back one turn
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names[0]).sort(), ['A', 'B']);
});

const fill = (s, who, n = 0) => {
  const list = click(s, id(s, 'Fill spot', n));
  return click(s, 'pick-fill:0', T, [options(list).find((o) => o.label === who).value]);
};
const pairsNext = () => { // A was skipped, B is up, and only pairs wait
  const s = loadState();
  add(s, 'A', 'B');
  add(s, 'X', 'Y');
  add(s, 'P', 'Q');
  skipNow(s, 'A');
  return s;
};

test('fill spot: one of the next pair joins, and the other keeps their place', () => {
  const s = pairsNext();
  assert.equal(up(s), 'B');
  const r = click(s, id(s, 'Fill spot'));
  assert.deepEqual(options(r).map((o) => o.label), ['X', 'Y', 'P', 'Q', 'A', 'Let X + Y go first']);
  assert.equal(closer(r).label, 'Cancel');
  const done = fill(s, 'X');
  assert.ok(done.changed && done.close);
  assert.equal(up(s), 'B + X');
  assert.ok(!labels(s).includes('Fill spot'));
  assert.match(text(click(s, 'pick-fill:0', T, [options(r)[1].value])), /just changed/); // a second answer comes too late
  add(s, 'new'); // does not push X out
  assert.equal(up(s), 'B + X');
  click(s, id(s, 'Start'));
  click(s, id(s, 'Done'));
  assert.equal(up(s), 'A + Y'); // both are single now, and come before P + Q
});

test('fill spot: a skipped player who shows up can be picked', () => {
  const s = pairsNext();
  fill(s, 'A');
  assert.equal(up(s), 'B + A');
});

test('fill spot: let the next pair go first, without counting as a skip', () => {
  const s = pairsNext();
  assert.ok(fill(s, 'Let X + Y go first').changed);
  assert.equal(up(s), 'X + Y');
  assert.equal(s.cabs[0].queue.find((e) => e.names[0] === 'B').skips, 0);
  click(s, id(s, 'Start'));
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names), [['X', 'Y']]);
  click(s, id(s, 'Done'));
  assert.match(up(s), /B/);
});

test('fill spot only shows for one player with an empty side and others waiting', () => {
  const s = loadState();
  add(s, 'A');
  assert.ok(!labels(s).includes('Fill spot')); // nobody else
  add(s, 'X', 'Y');
  assert.ok(labels(s).includes('Fill spot'));
  assert.match(JSON.stringify(board(s, config)), /to play alone, or/);
  add(s, 'B');
  assert.ok(!labels(s).includes('Fill spot')); // A and B share
  const t = loadState();
  addAlone(t, 'A');
  add(t, 'X', 'Y');
  assert.ok(!labels(t).includes('Fill spot')); // A asked to play alone
  const u = loadState();
  add(u, 'X', 'Y');
  add(u, 'P', 'Q');
  assert.ok(!labels(u).includes('Fill spot')); // no empty side
  const v = loadState();
  add(v, 'A');
  addAlone(v, 'Z'); // wants no partner, but can still go first
  assert.deepEqual(options(click(v, id(v, 'Fill spot'))).map((o) => o.label), ['Let Z go first']);
  fill(v, 'Let Z go first');
  assert.equal(up(v), 'Z (solo)');
});

test('the third skip removes them', () => {
  const s = loadState();
  add(s, 'A');
  add(s, 'B');
  for (let i = 0; i < 3; i++) assert.ok(skipNow(s, 'Both players').changed);
  assert.deepEqual(queue(s), []);
});

test('remove several at once, only after confirming', () => {
  const s = loadState();
  add(s, 'A', 'B');
  add(s, 'C', 'D');
  add(s, 'E');
  click(s, id(s, 'Start'));
  let shown = click(s, 'remove').reply.data;
  const confirm = () => shown.components.at(-1).components[0];
  assert.equal(confirm().disabled, true);
  const tick = (names, menu = 0) => {
    const r = click(s, shown.components[menu].components[0].custom_id, T, names, shown);
    assert.ok(!r.changed);
    shown = r.reply.data;
  };
  tick(['A', 'B', 'D', 'E']);
  assert.equal(confirm().label, 'Remove 4 players');
  tick([]);
  assert.equal(confirm().disabled, true);
  tick(['A', 'B', 'D']);
  assert.ok(s.cabs[0].playing && s.cabs[0].queue.length === 2); // still nobody gone
  const r = click(s, 'confirm-remove', T, undefined, shown);
  assert.ok(r.changed && r.close);
  assert.equal(s.cabs[0].playing, null);
  assert.deepEqual(queue(s), ['C', 'E']);
  const again = click(s, 'confirm-remove', T, undefined, shown);
  assert.ok(!again.changed);
  assert.match(text(again), /already removed/);
});

test('ticks in a long queue survive across dropdowns', () => {
  const s = loadState();
  for (let n = 10; n < 40; n++) add(s, `P${n}`);
  let shown = click(s, 'remove').reply.data;
  shown = click(s, 'pick-remove:0', T, ['P10', 'P11'], shown).reply.data;
  shown = click(s, 'pick-remove:25', T, ['P39'], shown).reply.data;
  assert.equal(shown.components.at(-1).components[0].label, 'Remove 3 players');
  click(s, 'confirm-remove', T, undefined, shown);
  assert.equal(s.cabs[0].queue.length, 27);
});

test('remove can be cancelled', () => {
  const s = loadState();
  add(s, 'A');
  const r = click(s, 'remove');
  assert.equal(closer(r).label, 'Cancel');
  const closed = click(s, closer(r).custom_id);
  assert.ok(!closed.changed && closed.close);
  assert.deepEqual(queue(s), ['A']);
});

test('going solo: only while fewer than 3 pairs wait, for one turn, and it can be undone', () => {
  const s = loadState();
  const pick = (name) => options(click(s, 'solo')).find((o) => o.label === name).value;
  for (const n of ['A', 'B', 'C']) add(s, n); // A+B, C
  assert.match(text(click(s, 'pick-solo:0', T, [pick('A')])), /A plays the next turn alone/);
  assert.match(board(s, config).components[0].components.map((c) => c.content).join(), /## A \(solo\)\n.*B \+ C/s);
  click(s, 'pick-solo:0', T, [pick('A')]); // picked again: undone
  const late = pick('B');
  click(s, 'pick-solo:0', T, [pick('A')]);
  add(s, 'D', 'E'); // A, B+C, D+E
  assert.match(text(click(s, 'pick-solo:0', T, [late])), /fewer than 3/);
  assert.deepEqual(options(click(s, 'solo')).map((o) => o.label), ['A']); // can still change their mind
  click(s, id(s, 'Start'));
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names[0]), ['A']);
  click(s, id(s, 'Done'), T + 10 * M);
  assert.ok(!s.cabs[0].queue.at(-1).alone);
});

test('choosing to play alone in the Add popup', () => {
  const s = loadState();
  add(s, 'nite');
  assert.equal(click(s, 'add:0').reply.data.components.length, 3);
  assert.ok(addAlone(s, 'try').changed);
  assert.match(text(addAlone(s, 'X', 'Y')), /one player/);
  add(s, 'C');
  click(s, id(s, 'Start')); // nite plays with C, and try keeps the cabinet to themself
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names[0]), ['nite', 'C']);
  click(s, id(s, 'Done'), T + 10 * M);
  click(s, id(s, 'Start'));
  assert.deepEqual(s.cabs[0].playing.entries.map((e) => e.names[0]), ['try']);
  add(s, 'D', 'E');
  add(s, 'F', 'G'); // three turns wait now
  assert.equal(click(s, 'add:0').reply.data.components.length, 2);
  assert.match(text(addAlone(s, 'late')), /fewer than 3/);
  assert.equal(s.cabs[0].queue.length, 4); // and nobody was added
});

test('no Go solo button for duos or a busy queue', () => {
  const s = loadState();
  add(s, 'A', 'B');
  assert.ok(!labels(s).includes('Go solo'));
  add(s, 'C', 'D');
  add(s, 'E');
  assert.ok(!labels(s).includes('Go solo'));
  assert.match(text(click(s, 'solo')), /fewer than 3/);
});

test('two cabinets keep separate queues, and nobody is in both', () => {
  const s = loadState();
  add(s, 'A', 'B');
  add(s, 'C', '', 1);
  add(s, 'D', '', 0);
  assert.deepEqual([queue(s, 0), queue(s, 1)], [['A+B', 'D'], ['C']]); // singles do not pair across cabinets
  assert.match(text(add(s, 'a', '', 1)), /already in the Cabinet 1 queue/);
  assert.match(text(add(s, 'X', 'c', 0)), /already in the Cabinet 2 queue/);
  click(s, id(s, 'Start', 1));
  assert.equal(s.cabs[0].playing, null);
  click(s, id(s, 'Start', 0));
  click(s, id(s, 'Done', 1));
  assert.ok(s.cabs[0].playing && !s.cabs[1].playing);
  assert.deepEqual(queue(s, 1), ['C']); // back to the bottom of the same cabinet
  removeNow(s, 'B', 'C');
  assert.deepEqual(s.cabs[0].playing.entries[0].names, ['A']);
  assert.deepEqual(queue(s, 1), []);
});

test('move takes one person to the bottom of the other queue, and a partner stays', () => {
  const s = loadState();
  add(s, 'A', 'B');
  addAlone(s, 'C');
  add(s, 'D', '', 1);
  const r = click(s, 'move');
  assert.deepEqual(options(r).map((o) => [o.label, o.description]), [['A', 'Cabinet 1, with B, who stays'], ['B', 'Cabinet 1, with A, who stays'], ['C', 'Cabinet 1'], ['D', 'Cabinet 2']]);
  assert.equal(closer(r).label, 'Cancel');
  const pick = (name) => click(s, 'pick-move:0', T, [name]);
  assert.match(text(pick('A')), /A moved to the bottom of Cabinet 2/);
  assert.deepEqual([queue(s, 0), queue(s, 1)], [['B', 'C'], ['D', 'A']]);
  pick('C');
  assert.ok(!s.cabs[1].queue.at(-1).alone); // the solo turn was for the other queue
  pick('B');
  assert.deepEqual([queue(s, 0), queue(s, 1)], [[], ['D', 'A', 'C', 'B']]);
  pick('D');
  click(s, id(s, 'Start', 0));
  assert.ok(!options(click(s, 'move')).some((o) => o.label === 'D')); // not while playing
  assert.match(text(pick('D')), /not waiting/);
  assert.match(text(pick('nobody')), /not waiting/);
});

test('a queue saved before there were two cabinets becomes the first one', () => {
  const old = { ...emptyState(), queue: [{ id: 'x', device: kai, names: ['A'] }], board: { channel: 'C', message: '1' } };
  const s = loadState(old);
  assert.deepEqual([queue(s, 0), queue(s, 1)], [['A'], []]);
  assert.deepEqual(s.board, old.board);
  assert.equal(loadState(s), s);
  assert.match(text(click(s, 'start:some-old-id')), /try again/);
});

const count = (c) => 1 + [...(c.components ?? []), ...(c.items ?? [])].reduce((sum, x) => sum + count(x), 0);
test('the busiest board with Fill spot stays inside 40 blocks', () => {
  const s = loadState();
  for (const n of [0, 1]) {
    add(s, `A${n}`, '', n);
    for (let i = 0; i < 49; i++) assert.ok(add(s, `${'x'.repeat(12)}${n}${10 + i}`, `${'y'.repeat(12)}${n}${10 + i}`, n).changed);
    assert.ok(labels(s, n).includes('Fill spot'));
    const lists = click(s, id(s, 'Fill spot', n)).reply.data.components;
    assert.ok(lists.length <= 5 && options(click(s, id(s, 'Fill spot', n))).length === 99);
    assert.ok(options(click(s, id(s, 'Fill spot', n))).every((o) => o.label.length <= 100 && o.value.length <= 100));
  }
  const card = board(s, config).components[0];
  assert.ok(count(card) + 2 <= 40, `${count(card)} blocks, and the banner adds up to 2`);
});

test("two full queues stay inside Discord's limits", () => {
  const s = loadState();
  for (const n of [0, 1]) {
    for (let i = 10; i < 61; i++) {
      assert.ok(add(s, `${'*'.repeat(13)}${n}${i}`, `${'_'.repeat(13)}${n}${i}`, n).changed);
      if (i === 10) click(s, id(s, 'Start', n));
    }
  }
  s.cabs[0].queue[5].away = true;
  const card = board(s, config).components[0];
  assert.ok(count(card) + 2 <= 40, `${count(card)} blocks, and the banner adds up to 2`);
  assert.ok(card.components.map((c) => c.content ?? '').join('').length < 3500);
  assert.ok(rows(s).every((r) => r.length <= 5));
  for (const press of ['remove', 'move']) {
    const lists = click(s, press).reply.data.components;
    assert.ok(lists.length <= 5 && lists.every((r) => (r.components[0].options ?? []).length <= 25));
    assert.equal(options(click(s, press)).length, 100); // the rest show once some are gone
  }
  for (const cab of s.cabs) cab.playing = null;
  assert.ok(rows(s).flat().every((b) => b.custom_id.length <= 100));
});

const oneQueue = () => {
  const s = loadState();
  setCabinets(s, 1, T);
  return s;
};

test('with one queue, cabinets and moving are not shown', () => {
  const s = oneQueue();
  assert.equal(click(s, 'add:0').reply.data.title, 'Add to the queue');
  for (const name of ['A', 'B', 'C']) add(s, name);
  const shown = [board(s, config), ...['remove', 'solo'].map((b) => click(s, b).reply.data)];
  assert.doesNotMatch(JSON.stringify(shown), /cabinet|"Move"/i);
  assert.deepEqual(rows(s).flat().map((b) => b.label), ['Start', 'Add', 'Skip', 'Remove', 'Go solo']);
  for (let n = 0; n < 30; n++) add(s, `P${n}`);
  assert.match(JSON.stringify(board(s, config)), /and 4 more turns/); // 33 players, 12 turns listed
});

test('buttons from the time with two cabinets do no harm', () => {
  const s = oneQueue();
  add(s, 'A');
  const before = structuredClone(s);
  for (const b of ['add:1', 'start:1:x', 'done:1:x', 'skip:1:x', 'fill:1:x', 'move']) assert.match(text(click(s, b)), /just changed|only one queue/);
  for (const [b, value] of [['pick-move', 'A'], ['pick-skip', 'one:1:A'], ['pick-fill', 'with:1:x:A']]) assert.match(text(click(s, b, T, [value])), /just changed|only one queue/);
  assert.deepEqual(s, before);
});

test('going to one queue keeps everyone, and going back to two works', () => {
  const s = loadState();
  add(s, 'A');
  add(s, 'B', 'C', 1);
  click(s, id(s, 'Start', 1));
  add(s, 'D', '', 1);
  setCabinets(s, 1, T);
  const one = loadState(JSON.parse(JSON.stringify(s))); // still one after a restart
  assert.equal(one.cabs.length, 1);
  assert.deepEqual(queue(one), ['A', 'B+C', 'D']);
  const up = rows(one)[0].find((b) => b.label === 'Start').custom_id;
  assert.ok(click(one, up).changed);
  setCabinets(one, 2, T);
  assert.deepEqual(one.cabs.map((cab) => cab.queue.length), [1, 0]);
});
