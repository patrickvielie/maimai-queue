// The board, its buttons, and what they do. No network here, so it is easy to test.
import * as q from './queue.js';

// With two cabinets, each has its own queue. Rename them here. With one, the name is not shown.
const CABS = ['Cabinet 1', 'Cabinet 2'];
const MAX_SHOWN = 12; // turns listed on a board, which can hold 40 blocks

const cabName = (state, n) => (state.cabs.length > 1 ? CABS[n] : undefined);

// `saved` may be from before there were two cabinets. That queue becomes the first one.
export function loadState(saved) {
  if (saved?.cabs) return saved;
  const { board = null, ...first } = saved ?? q.emptyState();
  return { cabs: [first, q.emptyState()], board };
}

// One queue, or one for each of two cabinets.
export function setCabinets(state, cabinets, now) {
  while (state.cabs.length < cabinets) state.cabs.push(q.emptyState());
  // Players of a cabinet that is gone go to the bottom of the first queue.
  for (const { playing, queue } of state.cabs.splice(cabinets)) {
    for (const { names, device } of [...(playing?.entries ?? []), ...queue]) {
      try {
        q.join(state.cabs[0], { names, device }, now);
      } catch (err) {
        if (!(err instanceof q.QueueError)) throw err; // already in that queue, or it is full
      }
    }
  }
}
export const expire = (state, now) => state.cabs.map((cab) => q.expire(cab, now)).includes(true);

// The only slash command. Everything else is a button on the board.
export const COMMANDS = [{ name: 'queue', type: 1, contexts: [0], description: 'Use this channel for the queue and show the board',
  options: [{
    type: 4, name: 'queues', description: 'One queue, or one for each cabinet. Leave it out to keep it as it is.',
    choices: [{ name: '1 queue', value: 1 }, { name: '2 queues, one for each cabinet', value: 2 }],
  }],
}];
// The number of queues picked in /queue, if any.
export const pickedCabinets = (i) => i.data.options?.find((o) => o.name === 'queues')?.value;

const calledTurn = (state) => (state.playing ? [] : (q.groupTurns(state.queue)[0] ?? []));
const label = (entries) => entries.flatMap((e) => e.names).join(' + ');
const escape = (s) => s.replace(/[\\*_~`|<>[\]()#:@-]/g, '\\$&');

// Discord's numbers for the ways to answer a press.
const NEW_MESSAGE = 4;
const NO_REPLY = 6;
const EDIT_MESSAGE = 7;
const POPUP = 9;

const button = (style, text, id) => ({ type: 2, style, label: text, custom_id: id });
const [BLUE, GREY, GREEN, RED] = [1, 2, 3, 4];
const only = (content, components = []) => ({ content, components, flags: 64, allowed_mentions: { parse: [] } }); // just the presser sees it

const field = (id, text, required) => ({
  type: 18, label: text, component: { type: 4, custom_id: id, style: 1, required, max_length: 16 },
});
const ALONE_CHOICE = {
  type: 18, label: 'Play alone or share?',
  component: {
    type: 3, custom_id: 'alone', required: false,
    options: [
      { label: 'Share with the next single player', value: 'no', default: true },
      { label: 'Play alone', value: 'yes', description: 'For one turn' },
    ],
  },
};
// The choice is left out while the queue is too long for it.
const addPopup = (state, cab, n) => ({
  custom_id: `add:${n}`, title: `Add to ${cabName(state, n) ?? 'the queue'}`,
  components: [
    field('name', 'Player name', true),
    field('partner', 'Partner name (leave empty if none)', false),
    ...(q.soloAllowed(cab) ? [ALONE_CHOICE] : []),
  ],
});

// A dropdown holds 25 options and a message holds 5 rows, the last one for buttons.
const MAX_OPTIONS = 100;
function dropdowns(id, placeholder, options, { many = false, buttons = [button(GREY, 'Cancel', 'close')] } = {}) {
  const rows = [];
  for (let i = 0; i < Math.min(options.length, MAX_OPTIONS); i += 25) {
    const part = options.slice(i, i + 25);
    const limits = many && { min_values: 0, max_values: part.length };
    rows.push({ type: 1, components: [{ type: 3, custom_id: `${id}:${i}`, placeholder, ...limits, options: part }] });
  }
  return [...rows, { type: 1, components: buttons }];
}

// Single players who can go solo now, and those who already are and may change their mind.
const soloChoices = (cab) => cab.queue.filter((e) => e.names.length === 1 && (e.alone || q.soloAllowed(cab)));

const everyone = (state) => state.cabs.flatMap((cab) => [...(cab.playing?.entries ?? []), ...cab.queue]);
const cabOf = (state, entry) => state.cabs.findIndex((cab) => cab.queue.includes(entry) || cab.playing?.entries.includes(entry));

// Ticking names only marks them. They go when Remove is pressed.
function removeList(state, { said, ticked = [] } = {}) {
  const options = everyone(state).flatMap((e) => e.names.map((name) => {
    const n = cabOf(state, e);
    const notes = [cabName(state, n), !state.cabs[n].queue.includes(e) && 'playing now', e.names.length > 1 && `with ${e.names.find((other) => other !== name)}`];
    return { label: name, value: name, default: ticked.includes(name), description: notes.filter(Boolean).join(', ') || undefined };
  }));
  if (!options.length) return only(said ?? 'Nobody is in the queue.');
  const count = options.filter((o) => o.default).length;
  const confirm = button(RED, count ? `Remove ${count} ${count === 1 ? 'player' : 'players'}` : 'Remove', 'confirm-remove');
  return only(`${said ? `${said} ` : ''}Tick who should be removed, then press Remove.`, dropdowns('pick-remove', 'Pick one or more players', options, {
    many: true, buttons: [{ ...confirm, disabled: !count }, button(GREY, 'Cancel', 'close')],
  }));
}

// The ticks are kept in the message itself, so nothing has to be remembered here.
const tickedIn = (message, except) => message.components.flatMap((row) => row.components)
  .filter((c) => c.options && c.custom_id !== except)
  .flatMap((c) => c.options.filter((o) => o.default).map((o) => o.value));

// The cabinet whose queue has this name, if any.
const holder = (state, name) => state.cabs[cabOf(state, everyone(state).find((e) => e.names.some((n) => n.toLowerCase() === name.toLowerCase())))];

// Finds a waiting player in either queue.
function find(state, id) {
  const n = state.cabs.findIndex((cab) => cab.queue.some((e) => e.id === id));
  if (n < 0) throw new q.QueueError('That player is not waiting in the queue.');
  const entry = state.cabs[n].queue.find((e) => e.id === id);
  return { cab: state.cabs[n], name: escape(label([entry])) };
}

function ask(question, pickId, options, placeholder = 'Pick a player') {
  return { reply: { type: NEW_MESSAGE, data: only(question, dropdowns(pickId, placeholder, options)) } };
}
const option = (state, e) => ({ label: label([e]), value: e.id, description: cabName(state, cabOf(state, e)) });
const DONE = { changed: true, reply: { type: NO_REPLY } };
const say = (content) => ({ changed: true, reply: { type: EDIT_MESSAGE, data: only(content) } });

function cabAt(state, n) {
  if (!state.cabs[n]) throw new q.QueueError('The board just changed. Please try again.');
  return state.cabs[n];
}
function needTwo(state) {
  if (state.cabs.length < 2) throw new q.QueueError('There is only one queue now.');
}
function stillUp(cab, ids) {
  const up = calledTurn(cab);
  if (up.map((e) => e.id).join() !== ids) throw new q.QueueError('The queue just changed. Check who is up and try again.');
  return up;
}
// Last one first, so the other stays up until their own skip.
const skipAll = (cab, ids, now) => stillUp(cab, ids).reverse().forEach((e) => q.skip(cab, { id: e.id }, now, 0));

// Buttons under a cabinet. Start, Done, Skip and Fill spot carry who was on screen,
// so a late press cannot hit the next players.
const cabActions = {
  add: (cab, n, arg, now, state) => ({ reply: { type: POPUP, data: addPopup(state, cab, n) } }),
  start(cab, n, ids, now) {
    q.start(cab, { ids: ids.split(',') }, now);
    return DONE;
  },
  done(cab, n, id, now) {
    q.done(cab, { id }, now);
    return DONE;
  },
  skip(cab, n, ids, now) {
    const players = stillUp(cab, ids).flatMap((e) => e.names);
    if (players.length === 1) {
      skipAll(cab, ids, now);
      return DONE;
    }
    const options = players.map((name) => ({ label: name, value: `one:${n}:${name}` }));
    return ask('Who should be skipped?', 'pick-skip', [...options, { label: 'Both players', value: `both:${n}:${ids}` }]);
  },
  fill(cab, n, id) {
    const spot = q.openSpot(cab);
    if (spot?.up.id !== id) throw new q.QueueError('The queue just changed. Check who is up and try again.');
    const name = label([spot.up]);
    const options = spot.joiners.flatMap((e) => e.names.map((joiner) => {
      const partner = e.names.find((other) => other !== joiner);
      return { label: joiner, value: `with:${n}:${id}:${joiner}`, ...(partner && { description: `${partner} keeps their place in line` }) };
    }));
    if (spot.next) options.push({ label: `Let ${label(spot.next)} go first`, value: `pass:${n}:${id}:${spot.next[0].id}`, description: `${name} plays right after` });
    return ask(`Who plays with ${escape(name)}?`, 'pick-fill', options, 'Pick a player, or let the next go first');
  },
};

// Everything else works across all cabinets.
const actions = {
  remove: (state) => ({ reply: { type: NEW_MESSAGE, data: removeList(state) } }),
  move(state) {
    needTwo(state);
    const options = state.cabs.flatMap((cab, n) => cab.queue.flatMap((e) => e.names.map((name) => {
      const partner = e.names.find((other) => other !== name);
      return { label: name, value: name, description: partner ? `${CABS[n]}, with ${partner}, who stays` : CABS[n] };
    })));
    if (!options.length) throw new q.QueueError('Nobody is waiting. Players can move after their turn.');
    return ask('Who is changing cabinets? They go to the bottom of the other queue.', 'pick-move', options);
  },
  solo(state) {
    const options = state.cabs.flatMap(soloChoices).map((e) => ({
      ...option(state, e), value: `${e.alone ? 'off' : 'on'}:${e.id}`,
      ...(e.alone && { description: 'Going solo. Pick to allow a partner again' }),
    }));
    if (!options.length) throw q.soloRefused();
    return ask('Who wants the next turn alone?', 'pick-solo', options);
  },
  close: () => ({ close: true, reply: { type: NO_REPLY } }),
  // A long queue has several dropdowns, and a press only reports one of them.
  'pick-remove': (state, { values, message, customId }) => (
    { reply: { type: EDIT_MESSAGE, data: removeList(state, { ticked: [...tickedIn(message, customId), ...values] }) } }
  ),
  'confirm-remove'(state, { message }, now) {
    // Someone else may have removed a few of them already. The rest still go.
    const gone = tickedIn(message).filter((name) => holder(state, name));
    for (const name of gone) q.removeName(holder(state, name), name, now);
    if (gone.length) return { changed: true, close: true, reply: { type: NO_REPLY } };
    return { reply: { type: EDIT_MESSAGE, data: removeList(state, { said: 'They were already removed.' }) } };
  },
  'pick-move'(state, { value }, now) {
    needTwo(state);
    const from = state.cabs.indexOf(holder(state, value));
    if (from < 0) throw new q.QueueError('That player is not waiting in the queue.');
    const to = 1 - from;
    q.move(state.cabs[from], state.cabs[to], value, now);
    return say(`${escape(value)} moved to the bottom of ${CABS[to]}.`);
  },
  'pick-skip'(state, { value }, now) {
    const [, who, n, rest] = /^(one|both):(\d):(.+)$/.exec(value);
    const cab = cabAt(state, n);
    if (who === 'both') skipAll(cab, rest, now);
    else q.skipName(cab, rest, now, 0);
    return { ...DONE, close: true };
  },
  'pick-fill'(state, { value }, now) {
    const [, how, n, id, rest] = /^(with|pass):(\d):([^:]+):(.+)$/.exec(value);
    const cab = cabAt(state, n);
    if (how === 'pass') q.letPass(cab, { id, nextId: rest }, now);
    else q.fillSpot(cab, { id, name: rest }, now);
    return { ...DONE, close: true };
  },
  'pick-solo'(state, { value }, now) {
    const [want, id] = value.split(':');
    const { cab, name } = find(state, id);
    q.setAlone(cab, { id, alone: want === 'on' }, now);
    return say(want === 'on' ? `${name} plays the next turn alone.` : `${name} can get a partner again.`);
  },
};

function submitAdd(state, n, i, now) {
  const typed = Object.fromEntries(i.data.components.map(({ component: c }) => [c.custom_id, c.value?.trim() ?? c.values?.[0] ?? '']));
  const names = [typed.name, typed.partner].filter((name, at) => at === 0 || name);
  for (const name of names) {
    const other = holder(state, name);
    if (other && other !== state.cabs[n]) throw new q.QueueError(`"${name}" is already in the ${CABS[1 - n]} queue. Use Move to switch.`);
  }
  // Any account can add any number of players.
  q.join(state.cabs[n], { names, device: i.member.user.id, alone: typed.alone === 'yes' }, now);
  return DONE;
}

// Handles a button, dropdown or popup. Gives { reply, changed, close }.
// `close` means the private message it was pressed on should go away.
export function press(state, i, now) {
  const [name, n, arg = ''] = i.data.custom_id.split(':');
  try {
    if (Object.hasOwn(cabActions, name)) {
      const cab = cabAt(state, n);
      return i.type === 5 ? submitAdd(state, Number(n), i, now) : cabActions[name](cab, Number(n), arg, now, state);
    }
    if (!Object.hasOwn(actions, name)) return { reply: { type: NO_REPLY } };
    return actions[name](state, { value: i.data.values?.[0], values: i.data.values, message: i.message, customId: i.data.custom_id }, now);
  } catch (err) {
    if (!(err instanceof q.QueueError)) throw err;
    return { reply: { type: name.startsWith('pick-') ? EDIT_MESSAGE : NEW_MESSAGE, data: only(escape(err.message)) } };
  }
}

const buttonRow = (components) => ({ type: 1, components });

function cabButtons(cab, n) {
  const up = calledTurn(cab);
  const ids = up.map((e) => e.id).join();
  const row = [];
  if (cab.playing) row.push(button(GREEN, 'Done', `done:${n}:${cab.playing.id}`));
  if (up.length) row.push(button(GREEN, 'Start', `start:${n}:${ids}`));
  row.push(button(BLUE, 'Add', `add:${n}`));
  if (up.length) row.push(button(GREY, 'Skip', `skip:${n}:${ids}`));
  if (q.openSpot(cab)) row.push(button(GREY, 'Fill spot', `fill:${n}:${ids}`));
  return buttonRow(row);
}

function sharedButtons(state) {
  const row = [];
  if (everyone(state).length) row.push(button(GREY, 'Remove', 'remove'));
  if (state.cabs.length > 1 && state.cabs.some((cab) => cab.queue.length)) row.push(button(GREY, 'Move', 'move'));
  if (state.cabs.some((cab) => soloChoices(cab).length)) row.push(button(GREY, 'Go solo', 'solo'));
  return row.length ? [LINE, buttonRow(row)] : [];
}

// The card layout. Messages with it cannot have normal text, so everything is a block.
const CARD = 32768;
const text = (content) => ({ type: 10, content });
const LINE = { type: 14, divider: true, spacing: 2 };

function section(cab, n, cabs) {
  const { playing } = cab;
  const turns = q.groupTurns(cab.queue);
  const called = playing ? null : turns[0];
  const waiting = playing ? turns : turns.slice(1);
  const names = (entries) => entries.map((e) => escape(label([e])) + (e.alone ? ' (solo)' : '')).join(' + ');
  const title = cabs.length > 1 ? `### ${escape(CABS[n])}\n` : '';
  const shown = MAX_SHOWN / cabs.length;
  const parts = [];

  if (playing) parts.push(text(`${title}-# NOW PLAYING\n## ${names(playing.entries)}\nPress **Done** when you finish.`));
  else if (called) parts.push(text(`${title}-# UP NOW\n## ${names(called)}\n${q.openSpot(cab) ? 'Press **Start** to play alone, or **Fill spot** to choose who joins or goes first.' : 'Press **Start** when you begin.'}`));
  else parts.push(text(`${title}Free right now. Press **Add** to play.`));

  if (waiting.length) {
    parts.push(text('-# UP NEXT'));
    // One block per turn, so Discord leaves space between them.
    waiting.slice(0, shown).forEach((t, i) => parts.push(text(`**${i + 1}.**  **${names(t)}**`)));
    if (waiting.length > shown) parts.push(text(`-# and ${waiting.length - shown} more turns`));
  }
  return [LINE, ...parts, cabButtons(cab, n)];
}

export function board(state, config) {
  const parts = [text(`### maimai queue\n-# ${escape(config.outlet)}`), ...state.cabs.flatMap(section), ...sharedButtons(state)];
  return { flags: CARD, components: [{ type: 17, accent_color: 0xd8246f, components: parts }] };
}
