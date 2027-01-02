//! The board, its buttons, and what they do. No network here, so it is easy to test.
use crate::queue::{self, Cab, Entry, QueueError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

/// With two cabinets, each has its own queue. Rename them here. With one, the name is not shown.
const CABS: [&str; 2] = ["Cabinet 1", "Cabinet 2"];
/// Turns listed on a board, which can hold 40 blocks.
const MAX_SHOWN: usize = 12;

/// The message the board is in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BoardMessage {
    pub channel: String,
    pub message: String,
}

/// Everything the bot remembers. Saved as JSON in the same shape as the JavaScript version.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct State {
    /// One or two cabinets.
    pub cabs: Vec<Cab>,
    #[serde(default)]
    pub board: Option<BoardMessage>,
}

impl State {
    pub fn new(cabinets: usize) -> Self {
        Self { cabs: vec![Cab::default(); cabinets], board: None }
    }

    fn cab_name(&self, n: usize) -> Option<&'static str> {
        (self.cabs.len() > 1).then_some(CABS[n])
    }
}

/// What to do after a press.
#[derive(Debug, Clone, PartialEq)]
pub struct Pressed {
    /// The interaction response to send: `{ "type": .., "data": .. }`.
    pub reply: Value,
    /// The queue changed, so save it and update the board.
    pub changed: bool,
    /// The private message it was pressed on should go away.
    pub close: bool,
}

/// Why a press did nothing.
enum Problem {
    /// The presser is told about it.
    Refused(QueueError),
    /// Not something our own buttons send.
    Malformed,
}
use Problem::Malformed;

impl From<QueueError> for Problem {
    fn from(err: QueueError) -> Self {
        Problem::Refused(err)
    }
}

type Result<T> = std::result::Result<T, Problem>;

const BOARD_CHANGED: &str = "The board just changed. Please try again.";
const ONE_QUEUE: &str = "There is only one queue now.";

fn refuse<T>(text: impl Into<String>) -> Result<T> {
    Err(QueueError(text.into()).into())
}

/// The slash commands to register. Everything else is a button on the board.
pub fn slash_commands() -> Value {
    json!([{
        "name": "queue", "type": 1, "contexts": [0], "description": "Use this channel for the queue and show the board",
        "options": [{
            "type": 4, "name": "queues", "description": "One queue, or one for each cabinet. Leave it out to keep it as it is.",
            "choices": [{ "name": "1 queue", "value": 1 }, { "name": "2 queues, one for each cabinet", "value": 2 }],
        }],
    }])
}

/// The number of queues picked in /queue, if any.
pub fn picked_cabinets(interaction: &Value) -> Option<usize> {
    let options = interaction["data"]["options"].as_array()?;
    let picked = options.iter().find(|o| o["name"] == "queues")?["value"].as_u64()?;
    (1..=CABS.len()).find(|&n| n as u64 == picked)
}

/// `saved` may be missing, or from before there were two cabinets.
/// That queue becomes the first one.
pub fn load_state(saved: Option<Value>) -> serde_json::Result<State> {
    let Some(saved) = saved.filter(|s| !s.is_null()) else {
        return Ok(State::new(2));
    };
    if saved["cabs"].is_null() {
        let board = Option::deserialize(&saved["board"])?;
        return Ok(State { cabs: vec![serde_json::from_value(saved)?, Cab::default()], board });
    }
    let state: State = serde_json::from_value(saved)?;
    if !(1..=CABS.len()).contains(&state.cabs.len()) {
        return Err(serde::de::Error::custom("there must be one or two cabinets in it"));
    }
    Ok(state)
}

/// One queue, or one for each of two cabinets.
pub fn set_cabinets(state: &mut State, cabinets: usize, now: i64) {
    let gone = state.cabs.split_off(cabinets.min(state.cabs.len()));
    state.cabs.resize(cabinets, Cab::default());
    // Players of a cabinet that is gone go to the bottom of the first queue.
    for cab in gone {
        for e in cab.playing.into_iter().flat_map(|turn| turn.entries).chain(cab.queue) {
            // Fails if the name is already in that queue, or if it is full.
            let _ = queue::join(&mut state.cabs[0], &e.names, &e.device, false, now);
        }
    }
}

/// True if a cabinet was cleared.
pub fn expire(state: &mut State, now: i64) -> bool {
    let mut cleared = false;
    for cab in &mut state.cabs {
        cleared |= queue::expire(cab, now);
    }
    cleared
}

fn called_turn(cab: &Cab) -> Vec<&Entry> {
    if cab.playing.is_some() {
        return vec![];
    }
    turns(cab).into_iter().next().unwrap_or_default()
}

fn turns(cab: &Cab) -> Vec<Vec<&Entry>> {
    let entries = |turn: Vec<usize>| turn.into_iter().map(|i| &cab.queue[i]).collect();
    queue::group_turns(&cab.queue).into_iter().map(entries).collect()
}

fn label<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> String {
    let names: Vec<_> = entries.into_iter().flat_map(|e| &e.names).map(String::as_str).collect();
    names.join(" + ")
}

fn ids(entries: &[&Entry]) -> String {
    let ids: Vec<_> = entries.iter().map(|e| e.id.as_str()).collect();
    ids.join(",")
}

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if r"\*_~`|<>[]()#:@-".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

// Discord's numbers for the ways to answer a press.
const NEW_MESSAGE: u8 = 4;
const NO_REPLY: u8 = 6;
const EDIT_MESSAGE: u8 = 7;
const POPUP: u8 = 9;

fn reply(kind: u8, data: Value) -> Pressed {
    Pressed { reply: json!({ "type": kind, "data": data }), changed: false, close: false }
}
fn no_reply() -> Pressed {
    Pressed { reply: json!({ "type": NO_REPLY }), changed: false, close: false }
}
fn done() -> Pressed {
    Pressed { changed: true, ..no_reply() }
}
fn done_and_close() -> Pressed {
    Pressed { close: true, ..done() }
}
fn say(content: String) -> Pressed {
    Pressed { changed: true, ..reply(EDIT_MESSAGE, only(&content, vec![])) }
}

const BLUE: u8 = 1;
const GREY: u8 = 2;
const GREEN: u8 = 3;
const RED: u8 = 4;

fn button(style: u8, text: &str, id: impl Into<String>) -> Value {
    json!({ "type": 2, "style": style, "label": text, "custom_id": id.into() })
}
fn cancel() -> Value {
    button(GREY, "Cancel", "close")
}
fn button_row(buttons: Vec<Value>) -> Value {
    json!({ "type": 1, "components": buttons })
}

/// A message just the presser sees.
fn only(content: &str, components: Vec<Value>) -> Value {
    json!({ "content": content, "components": components, "flags": 64, "allowed_mentions": { "parse": [] } })
}

fn field(id: &str, text: &str, required: bool) -> Value {
    json!({
        "type": 18, "label": text,
        "component": { "type": 4, "custom_id": id, "style": 1, "required": required, "max_length": 16 },
    })
}

fn add_popup(state: &State, n: usize) -> Value {
    let mut fields = vec![
        field("name", "Player name", true),
        field("partner", "Partner name (leave empty if none)", false),
    ];
    // The choice is left out while the queue is too long for it.
    if queue::solo_allowed(&state.cabs[n]) {
        fields.push(json!({
            "type": 18, "label": "Play alone or share?",
            "component": {
                "type": 3, "custom_id": "alone", "required": false,
                "options": [
                    { "label": "Share with the next single player", "value": "no", "default": true },
                    { "label": "Play alone", "value": "yes", "description": "For one turn" },
                ],
            },
        }));
    }
    json!({ "custom_id": format!("add:{n}"), "title": format!("Add to {}", state.cab_name(n).unwrap_or("the queue")), "components": fields })
}

/// A dropdown holds 25 options and a message holds 5 rows, the last one for buttons.
fn dropdowns(id: &str, placeholder: &str, options: &[Value], many: bool, buttons: Vec<Value>) -> Vec<Value> {
    let menu = |(i, part): (usize, &[Value])| {
        let mut menu = json!({ "type": 3, "custom_id": format!("{id}:{}", i * 25), "placeholder": placeholder });
        if many {
            menu["min_values"] = json!(0);
            menu["max_values"] = json!(part.len());
        }
        menu["options"] = json!(part);
        json!({ "type": 1, "components": [menu] })
    };
    let mut rows: Vec<_> = options.chunks(25).take(4).enumerate().map(menu).collect();
    rows.push(button_row(buttons));
    rows
}

fn option(label: &str, value: String, description: Option<String>) -> Value {
    let mut option = json!({ "label": label, "value": value });
    if let Some(description) = description {
        option["description"] = json!(description);
    }
    option
}

fn ask(question: &str, pick_id: &str, options: &[Value], placeholder: &str) -> Pressed {
    reply(NEW_MESSAGE, only(question, dropdowns(pick_id, placeholder, options, false, vec![cancel()])))
}

/// Single players who can go solo now, and those who already are and may change their mind.
fn solo_choices(cab: &Cab) -> impl Iterator<Item = &Entry> {
    let allowed = queue::solo_allowed(cab);
    cab.queue.iter().filter(move |e| e.names.len() == 1 && (e.alone || allowed))
}

/// Every entry, with its cabinet and whether it is playing now.
fn everyone(state: &State) -> impl Iterator<Item = (usize, bool, &Entry)> {
    state.cabs.iter().enumerate().flat_map(|(n, cab)| {
        let playing = cab.playing.iter().flat_map(|turn| &turn.entries);
        playing.map(move |e| (n, true, e)).chain(cab.queue.iter().map(move |e| (n, false, e)))
    })
}

fn partner_of<'a>(entry: &'a Entry, name: &str) -> Option<&'a String> {
    entry.names.iter().find(|other| *other != name)
}

/// Ticking names only marks them. They go when Remove is pressed.
fn remove_list(state: &State, ticked: &[&str], said: Option<&str>) -> Value {
    let mut count = 0;
    let mut options = vec![];
    for (n, playing, e) in everyone(state) {
        for name in &e.names {
            let mut notes: Vec<_> = state.cab_name(n).map(String::from).into_iter().collect();
            if playing {
                notes.push("playing now".to_string());
            }
            if let Some(partner) = partner_of(e, name) {
                notes.push(format!("with {partner}"));
            }
            let is_ticked = ticked.contains(&name.as_str());
            count += usize::from(is_ticked);
            let mut option = option(name, name.clone(), (!notes.is_empty()).then(|| notes.join(", ")));
            option["default"] = json!(is_ticked);
            options.push(option);
        }
    }
    if options.is_empty() {
        return only(said.unwrap_or("Nobody is in the queue."), vec![]);
    }
    let text = match count {
        0 => "Remove".to_string(),
        1 => "Remove 1 player".to_string(),
        _ => format!("Remove {count} players"),
    };
    let mut confirm = button(RED, &text, "confirm-remove");
    confirm["disabled"] = json!(count == 0);
    let said = said.map(|s| format!("{s} ")).unwrap_or_default();
    only(
        &format!("{said}Tick who should be removed, then press Remove."),
        dropdowns("pick-remove", "Pick one or more players", &options, true, vec![confirm, cancel()]),
    )
}

/// The ticks are kept in the message itself, so nothing has to be remembered here.
fn ticked_in<'a>(message: &'a Value, except: &str) -> Result<Vec<&'a str>> {
    let rows = message["components"].as_array().ok_or(Malformed)?;
    Ok(rows
        .iter()
        .filter_map(|row| row["components"].as_array())
        .flatten()
        .filter(|menu| menu["custom_id"] != except)
        .filter_map(|menu| menu["options"].as_array())
        .flatten()
        .filter(|o| o["default"] == true)
        .filter_map(|o| o["value"].as_str())
        .collect())
}

/// The cabinet whose queue has this name, if any.
fn holder(state: &State, name: &str) -> Option<usize> {
    everyone(state).find(|(_, _, e)| e.names.iter().any(|n| same(n, name))).map(|(n, ..)| n)
}

fn still_up<'a>(cab: &'a Cab, on_screen: &str) -> Result<Vec<&'a Entry>> {
    let up = called_turn(cab);
    if ids(&up) != on_screen {
        return refuse("The queue just changed. Check who is up and try again.");
    }
    Ok(up)
}

/// Last one first, so the other stays up until their own skip.
fn skip_all(cab: &mut Cab, on_screen: &str, now: i64) -> Result<()> {
    still_up(cab, on_screen)?;
    for id in on_screen.rsplit(',') {
        queue::skip(cab, id, now)?;
    }
    Ok(())
}

/// Buttons carry the cabinet as one digit.
fn cab_index(n: &str) -> Option<usize> {
    if n.len() == 1 { n.parse().ok() } else { None }
}

fn cab_at<'a>(state: &'a mut State, n: &str) -> Result<&'a mut Cab> {
    match state.cabs.get_mut(cab_index(n).ok_or(Malformed)?) {
        Some(cab) => Ok(cab),
        None => refuse(BOARD_CHANGED),
    }
}

/// Buttons under a cabinet. Start, Done, Skip and Fill spot carry who was on screen,
/// so a late press cannot hit the next players.
fn cab_action(cab: &mut Cab, n: usize, name: &str, arg: &str, now: i64) -> Result<Pressed> {
    match name {
        "start" => queue::start(cab, &arg.split(',').collect::<Vec<_>>(), now)?,
        "done" => queue::done(cab, arg, now)?,
        "skip" => {
            let up = still_up(cab, arg)?;
            let players: Vec<_> = up.iter().flat_map(|e| &e.names).collect();
            if players.len() != 1 {
                let mut options: Vec<_> =
                    players.iter().map(|name| option(name, format!("one:{n}:{name}"), None)).collect();
                options.push(option("Both players", format!("both:{n}:{arg}"), None));
                return Ok(ask("Who should be skipped?", "pick-skip", &options, "Pick a player"));
            }
            skip_all(cab, arg, now)?;
        }
        "fill" => return ask_fill(cab, n, arg),
        _ => return Err(Malformed),
    }
    Ok(done())
}

fn ask_fill(cab: &Cab, n: usize, id: &str) -> Result<Pressed> {
    let Some(spot) = queue::open_spot(cab).filter(|spot| spot.up.id == id) else {
        return refuse("The queue just changed. Check who is up and try again.");
    };
    let name = label([&spot.up]);
    let mut options = vec![];
    for e in &spot.joiners {
        for joiner in &e.names {
            let note = partner_of(e, joiner).map(|partner| format!("{partner} keeps their place in line"));
            options.push(option(joiner, format!("with:{n}:{id}:{joiner}"), note));
        }
    }
    if let Some(next) = &spot.next {
        let text = format!("Let {} go first", label(next));
        options.push(option(&text, format!("pass:{n}:{id}:{}", next[0].id), Some(format!("{name} plays right after"))));
    }
    let question = format!("Who plays with {}?", escape(&name));
    Ok(ask(&question, "pick-fill", &options, "Pick a player, or let the next go first"))
}

fn ask_move(state: &State) -> Result<Pressed> {
    if state.cabs.len() < 2 {
        return refuse(ONE_QUEUE);
    }
    let mut options = vec![];
    for (n, _, e) in everyone(state).filter(|(_, playing, _)| !playing) {
        for name in &e.names {
            let note = match partner_of(e, name) {
                Some(partner) => format!("{}, with {partner}, who stays", CABS[n]),
                None => CABS[n].to_string(),
            };
            options.push(option(name, name.clone(), Some(note)));
        }
    }
    if options.is_empty() {
        return refuse("Nobody is waiting. Players can move after their turn.");
    }
    let question = "Who is changing cabinets? They go to the bottom of the other queue.";
    Ok(ask(question, "pick-move", &options, "Pick a player"))
}

fn ask_solo(state: &State) -> Result<Pressed> {
    let mut options = vec![];
    for (n, cab) in state.cabs.iter().enumerate() {
        for e in solo_choices(cab) {
            let (want, note) = if e.alone {
                ("off", Some("Going solo. Pick to allow a partner again"))
            } else {
                ("on", state.cab_name(n))
            };
            options.push(option(&label([e]), format!("{want}:{}", e.id), note.map(String::from)));
        }
    }
    if options.is_empty() {
        return Err(queue::solo_refused().into());
    }
    Ok(ask("Who wants the next turn alone?", "pick-solo", &options, "Pick a player"))
}

fn confirm_remove(state: &mut State, message: &Value, now: i64) -> Result<Pressed> {
    // Someone else may have removed a few of them already. The rest still go.
    let mut changed = false;
    for name in ticked_in(message, "")? {
        if let Some(n) = holder(state, name) {
            queue::remove_name(&mut state.cabs[n], name, now)?;
            changed = true;
        }
    }
    if changed {
        return Ok(done_and_close());
    }
    Ok(reply(EDIT_MESSAGE, remove_list(state, &[], Some("They were already removed."))))
}

fn pick_move(state: &mut State, name: &str, now: i64) -> Result<Pressed> {
    let from = holder(state, name);
    let [first, second] = &mut state.cabs[..] else { return refuse(ONE_QUEUE) };
    let Some(from) = from else {
        return refuse("That player is not waiting in the queue.");
    };
    let (from_cab, to_cab) = if from == 0 { (first, second) } else { (second, first) };
    queue::move_name(from_cab, to_cab, name, now)?;
    Ok(say(format!("{} moved to the bottom of {}.", escape(name), CABS[1 - from])))
}

/// `one:cabinet:name` or `both:cabinet:ids`. A name may contain colons.
fn pick_skip(state: &mut State, value: &str, now: i64) -> Result<Pressed> {
    let (who, rest) = value.split_once(':').ok_or(Malformed)?;
    let (n, rest) = rest.split_once(':').filter(|(_, rest)| !rest.is_empty()).ok_or(Malformed)?;
    let cab = cab_at(state, n)?;
    match who {
        "one" => queue::skip_name(cab, rest, now)?,
        "both" => skip_all(cab, rest, now)?,
        _ => return Err(Malformed),
    }
    Ok(done_and_close())
}

/// `with:cabinet:id:name` or `pass:cabinet:id:next id`. A name may contain colons.
fn pick_fill(state: &mut State, value: &str, now: i64) -> Result<Pressed> {
    let parts: Vec<_> = value.splitn(4, ':').collect();
    let [how, n, id, rest] = parts[..] else { return Err(Malformed) };
    if id.is_empty() || rest.is_empty() {
        return Err(Malformed);
    }
    let cab = cab_at(state, n)?;
    match how {
        "with" => queue::fill_spot(cab, id, rest, now)?,
        "pass" => queue::let_pass(cab, id, rest, now)?,
        _ => return Err(Malformed),
    }
    Ok(done_and_close())
}

/// `on:id` or `off:id`.
fn pick_solo(state: &mut State, value: &str, now: i64) -> Result<Pressed> {
    let mut parts = value.split(':');
    let alone = parts.next() == Some("on");
    let id = parts.next().unwrap_or_default();
    let Some((n, _, entry)) = everyone(state).find(|(_, playing, e)| !playing && e.id == id) else {
        return refuse("That player is not waiting in the queue.");
    };
    let name = escape(&label([entry]));
    queue::set_alone(&mut state.cabs[n], id, alone, now)?;
    Ok(say(if alone {
        format!("{name} plays the next turn alone.")
    } else {
        format!("{name} can get a partner again.")
    }))
}

/// Same as in JavaScript, which also trims U+FEFF but not U+0085.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn submit_add(state: &mut State, n: usize, i: &Value, now: i64) -> Result<Pressed> {
    let mut typed = HashMap::new();
    for row in i["data"]["components"].as_array().ok_or(Malformed)? {
        let c = row.get("component").ok_or(Malformed)?;
        let value = c["value"].as_str().map(trim).or_else(|| c["values"][0].as_str());
        typed.insert(c["custom_id"].as_str().unwrap_or_default(), value.unwrap_or_default());
    }
    let get = |id| typed.get(id).copied().unwrap_or_default();
    let mut names = vec![get("name").to_string()];
    if !get("partner").is_empty() {
        names.push(get("partner").to_string());
    }
    for name in &names {
        if holder(state, name).is_some_and(|other| other != n) {
            return refuse(format!("\"{name}\" is already in the {} queue. Use Move to switch.", CABS[1 - n]));
        }
    }
    // Any account can add any number of players.
    let device = i["member"]["user"]["id"].as_str().ok_or(Malformed)?;
    queue::join(&mut state.cabs[n], &names, device, get("alone") == "yes", now)?;
    Ok(done())
}

fn act(state: &mut State, i: &Value, custom_id: &str, now: i64) -> Result<Pressed> {
    let mut parts = custom_id.split(':');
    let mut part = || parts.next().unwrap_or_default();
    let (name, n, arg) = (part(), part(), part());
    let data = &i["data"];
    let value = || data["values"][0].as_str().ok_or(Malformed);
    match name {
        "add" | "start" | "done" | "skip" | "fill" => {
            let Some(n) = cab_index(n).filter(|&n| n < state.cabs.len()) else {
                return refuse(BOARD_CHANGED);
            };
            if i["type"] == 5 {
                return submit_add(state, n, i, now);
            }
            if name == "add" {
                return Ok(reply(POPUP, add_popup(state, n)));
            }
            cab_action(&mut state.cabs[n], n, name, arg, now)
        }
        // Everything else works across all cabinets.
        "remove" => Ok(reply(NEW_MESSAGE, remove_list(state, &[], None))),
        "move" => ask_move(state),
        "solo" => ask_solo(state),
        "close" => Ok(Pressed { close: true, ..no_reply() }),
        "pick-remove" => {
            // A long queue has several dropdowns, and a press only reports one of them.
            let mut ticked = ticked_in(&i["message"], custom_id)?;
            let values = data["values"].as_array().ok_or(Malformed)?;
            ticked.extend(values.iter().filter_map(Value::as_str));
            Ok(reply(EDIT_MESSAGE, remove_list(state, &ticked, None)))
        }
        "confirm-remove" => confirm_remove(state, &i["message"], now),
        "pick-move" => pick_move(state, value()?, now),
        "pick-skip" => pick_skip(state, value()?, now),
        "pick-fill" => pick_fill(state, value()?, now),
        "pick-solo" => pick_solo(state, value()?, now),
        _ => Err(Malformed),
    }
}

/// Handles a button, dropdown or popup.
pub fn press(state: &mut State, interaction: &Value, now: i64) -> Pressed {
    let custom_id = interaction["data"]["custom_id"].as_str().unwrap_or_default();
    match act(state, interaction, custom_id, now) {
        Ok(pressed) => pressed,
        Err(Malformed) => no_reply(),
        Err(Problem::Refused(err)) => {
            let kind = if custom_id.starts_with("pick-") { EDIT_MESSAGE } else { NEW_MESSAGE };
            reply(kind, only(&escape(&err.0), vec![]))
        }
    }
}

fn cab_buttons(cab: &Cab, n: usize) -> Value {
    let up = called_turn(cab);
    let ids = ids(&up);
    let mut row = vec![];
    if let Some(turn) = &cab.playing {
        row.push(button(GREEN, "Done", format!("done:{n}:{}", turn.id)));
    }
    if !up.is_empty() {
        row.push(button(GREEN, "Start", format!("start:{n}:{ids}")));
    }
    row.push(button(BLUE, "Add", format!("add:{n}")));
    if !up.is_empty() {
        row.push(button(GREY, "Skip", format!("skip:{n}:{ids}")));
    }
    if queue::open_spot(cab).is_some() {
        row.push(button(GREY, "Fill spot", format!("fill:{n}:{ids}")));
    }
    button_row(row)
}

fn shared_buttons(state: &State) -> Vec<Value> {
    let mut row = vec![];
    if everyone(state).next().is_some() {
        row.push(button(GREY, "Remove", "remove"));
    }
    if state.cabs.len() > 1 && state.cabs.iter().any(|cab| !cab.queue.is_empty()) {
        row.push(button(GREY, "Move", "move"));
    }
    if state.cabs.iter().any(|cab| solo_choices(cab).next().is_some()) {
        row.push(button(GREY, "Go solo", "solo"));
    }
    if row.is_empty() { vec![] } else { vec![line(), button_row(row)] }
}

/// The card layout. Messages with it cannot have normal text, so everything is a block.
const CARD: u32 = 32768;

fn text(content: String) -> Value {
    json!({ "type": 10, "content": content })
}
fn line() -> Value {
    json!({ "type": 14, "divider": true, "spacing": 2 })
}

fn section(state: &State, n: usize) -> Vec<Value> {
    fn names<'a>(entries: impl IntoIterator<Item = &'a Entry>) -> String {
        let name = |e: &Entry| escape(&label([e])) + if e.alone { " (solo)" } else { "" };
        entries.into_iter().map(name).collect::<Vec<_>>().join(" + ")
    }
    let cab = &state.cabs[n];
    let title = state.cab_name(n).map(|name| format!("### {}\n", escape(name))).unwrap_or_default();
    let shown = MAX_SHOWN / state.cabs.len();
    let mut waiting = turns(cab);
    let mut parts = vec![line()];

    parts.push(text(if let Some(turn) = &cab.playing {
        format!("{title}-# NOW PLAYING\n## {}\nPress **Done** when you finish.", names(&turn.entries))
    } else if waiting.is_empty() {
        format!("{title}Free right now. Press **Add** to play.")
    } else {
        let called = names(waiting.remove(0));
        let hint = if queue::open_spot(cab).is_some() {
            "Press **Start** to play alone, or **Fill spot** to choose who joins or goes first."
        } else {
            "Press **Start** when you begin."
        };
        format!("{title}-# UP NOW\n## {called}\n{hint}")
    }));

    if !waiting.is_empty() {
        let more = waiting.len().saturating_sub(shown);
        parts.push(text("-# UP NEXT".to_string()));
        // One block per turn, so Discord leaves space between them.
        for (i, turn) in waiting.into_iter().take(shown).enumerate() {
            parts.push(text(format!("**{}.**  **{}**", i + 1, names(turn))));
        }
        if more > 0 {
            parts.push(text(format!("-# and {more} more turns")));
        }
    }
    parts.push(cab_buttons(cab, n));
    parts
}

/// The board as a message body: `{ "flags": .., "components": [..] }`.
pub fn board(state: &State, outlet: &str) -> Value {
    let mut parts = vec![text(format!("### maimai queue\n-# {}", escape(outlet)))];
    parts.extend((0..state.cabs.len()).flat_map(|n| section(state, n)));
    parts.extend(shared_buttons(state));
    json!({ "flags": CARD, "components": [{ "type": 17, "accent_color": 0xd8246f, "components": parts }] })
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: i64 = 1_000_000;
    const M: i64 = 60_000;
    const KAI: &str = "10000000000000001";

    fn popup(s: &mut State, n: usize, fields: Value) -> Pressed {
        let rows: Vec<_> = fields.as_array().unwrap().iter().map(|c| json!({ "type": 18, "component": c })).collect();
        let data = json!({ "custom_id": format!("add:{n}"), "components": rows });
        press(s, &json!({ "type": 5, "member": { "user": { "id": KAI } }, "data": data }), T)
    }
    fn add_to(s: &mut State, n: usize, name: &str, partner: &str) -> Pressed {
        popup(s, n, json!([{ "custom_id": "name", "value": name }, { "custom_id": "partner", "value": partner }]))
    }
    fn add(s: &mut State, name: &str) -> Pressed {
        add_to(s, 0, name, "")
    }
    fn add_duo(s: &mut State, name: &str, partner: &str) -> Pressed {
        add_to(s, 0, name, partner)
    }
    fn add_alone(s: &mut State, name: &str, partner: &str) -> Pressed {
        popup(
            s,
            0,
            json!([
                { "custom_id": "name", "value": name },
                { "custom_id": "partner", "value": partner },
                { "custom_id": "alone", "values": ["yes"] },
            ]),
        )
    }

    fn interact(s: &mut State, data: Value, message: &Value, now: i64) -> Pressed {
        press(s, &json!({ "type": 3, "member": { "user": { "id": KAI } }, "message": message, "data": data }), now)
    }
    fn click_at(s: &mut State, id: &str, now: i64) -> Pressed {
        interact(s, json!({ "custom_id": id }), &Value::Null, now)
    }
    fn click(s: &mut State, id: &str) -> Pressed {
        click_at(s, id, T)
    }
    fn click_on(s: &mut State, id: &str, message: &Value) -> Pressed {
        interact(s, json!({ "custom_id": id }), message, T)
    }
    fn pick(s: &mut State, id: &str, value: &str) -> Pressed {
        interact(s, json!({ "custom_id": id, "values": [value] }), &Value::Null, T)
    }
    /// Ticks names in the remove list and gives the new list.
    fn tick(s: &mut State, id: &str, names: &[&str], shown: &Value) -> Value {
        let r = interact(s, json!({ "custom_id": id, "values": names }), shown, T);
        assert!(!r.changed);
        r.reply["data"].clone()
    }
    fn remove_now(s: &mut State, names: &[&str]) -> Pressed {
        let shown = click(s, "remove").reply["data"].clone();
        let shown = tick(s, "pick-remove:0", names, &shown);
        click_on(s, "confirm-remove", &shown)
    }

    fn list(v: &Value) -> &[Value] {
        v.as_array().map_or(&[], Vec::as_slice)
    }
    fn card(s: &State) -> Value {
        board(s, "Test")["components"][0].clone()
    }
    fn contents(s: &State) -> Vec<String> {
        list(&card(s)["components"]).iter().filter_map(|c| c["content"].as_str()).map(String::from).collect()
    }
    fn rows(s: &State) -> Vec<Vec<Value>> {
        let card = card(s);
        list(&card["components"]).iter().filter(|c| c["type"] == 1).map(|r| list(&r["components"]).to_vec()).collect()
    }
    /// One cabinet's buttons and the shared ones.
    fn row(s: &State, n: usize) -> Vec<Value> {
        let rows = rows(s);
        [rows[n].clone(), rows.get(2).cloned().unwrap_or_default()].concat()
    }
    fn labels(s: &State, n: usize) -> Vec<String> {
        strings(&row(s, n), "label")
    }
    fn has(s: &State, label: &str) -> bool {
        labels(s, 0).iter().any(|l| l == label)
    }
    fn id_in(s: &State, label: &str, n: usize) -> String {
        row(s, n).iter().find(|b| b["label"] == label).unwrap()["custom_id"].as_str().unwrap().to_string()
    }
    fn id(s: &State, label: &str) -> String {
        id_in(s, label, 0)
    }
    /// Presses a button that is on the board now.
    fn push_in(s: &mut State, label: &str, n: usize) -> Pressed {
        let id = id_in(s, label, n);
        click(s, &id)
    }
    fn push(s: &mut State, label: &str) -> Pressed {
        push_in(s, label, 0)
    }
    fn queued(s: &State, n: usize) -> Vec<String> {
        s.cabs[n].queue.iter().map(|e| e.names.join("+")).collect()
    }
    fn playing(s: &State, n: usize) -> Vec<String> {
        s.cabs[n].playing.iter().flat_map(|t| &t.entries).map(|e| e.names.join("+")).collect()
    }
    fn strings(values: &[Value], key: &str) -> Vec<String> {
        values.iter().map(|v| v[key].as_str().unwrap().to_string()).collect()
    }
    fn options(r: &Pressed) -> Vec<Value> {
        list(&r.reply["data"]["components"]).iter().flat_map(|c| list(&c["components"][0]["options"]).to_vec()).collect()
    }
    fn closer(r: &Pressed) -> Value {
        let rows = list(&r.reply["data"]["components"]);
        list(&rows.last().unwrap()["components"]).last().unwrap().clone()
    }
    /// The Remove button under the list of names.
    fn confirm(shown: &Value) -> &Value {
        &list(&shown["components"]).last().unwrap()["components"][0]
    }
    fn value_of(r: &Pressed, label: &str) -> String {
        options(r).iter().find(|o| o["label"] == label).unwrap()["value"].as_str().unwrap().to_string()
    }
    fn up(s: &State) -> String {
        let contents = contents(s);
        let block = contents.iter().find(|c| c.contains("UP NOW")).unwrap();
        block.lines().find_map(|l| l.strip_prefix("## ")).unwrap().to_string()
    }
    #[track_caller]
    fn says(r: &Pressed, part: &str) {
        let content = r.reply["data"]["content"].as_str().unwrap();
        assert!(content.contains(part), "{content:?} does not contain {part:?}");
    }

    #[test]
    fn one_account_adds_many_players_solo_or_as_a_pair() {
        let s = &mut State::new(2);
        assert_eq!(click(s, "add:0").reply["type"], 9);
        assert!(add(s, "sirrah").changed);
        assert!(add_duo(s, "Kai Tan", " asdasd ").changed);
        assert_eq!(queued(s, 0), ["sirrah", "Kai Tan+asdasd"]);
        says(&add(s, "SIRRAH"), "already taken");
        says(&add(s, "  "), "Enter a name");
        assert_eq!(s.cabs[0].queue.len(), 2);
    }

    #[test]
    fn the_board_only_shows_buttons_that_do_something() {
        let s = &mut State::new(2);
        assert_eq!(labels(s, 0), ["Add"]);
        add(s, "A");
        assert_eq!(labels(s, 0), ["Start", "Add", "Skip", "Remove", "Move", "Go solo"]);
        push(s, "Start");
        assert_eq!(labels(s, 0), ["Done", "Add", "Remove"]);
    }

    #[test]
    fn start_and_done_and_late_presses_change_nothing() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        add_duo(s, "C", "D");
        let start = id(s, "Start");
        assert!(click(s, &start).changed);
        says(&click(s, &start), "already playing");
        let done = id(s, "Done");
        assert!(click_at(s, &done, T + 10 * M).changed);
        assert_eq!(queued(s, 0), ["C+D", "A+B"]);
        says(&click(s, &done), "already ended");
        says(&click(s, &start), "just changed");
        assert_eq!(s.cabs[0].playing, None);
    }

    #[test]
    fn remove_lists_everyone_and_a_partner_stays_in() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        add(s, "C");
        push(s, "Start");
        let shown = options(&click(s, "remove"));
        assert_eq!(strings(&shown, "value"), ["A", "B", "C"]);
        assert_eq!(
            strings(&shown, "description"),
            ["Cabinet 1, playing now, with B", "Cabinet 1, playing now, with A", "Cabinet 1"]
        );
        let r = remove_now(s, &["B"]);
        assert!(r.changed && r.close);
        assert_eq!(strings(&options(&click(s, "remove")), "value"), ["A", "C"]);
        assert_eq!(playing(s, 0), ["A"]);
        remove_now(s, &["A"]);
        remove_now(s, &["C"]);
        assert_eq!(labels(s, 0), ["Add"]);
    }

    fn skip_now(s: &mut State, who: &str, n: usize) -> Pressed {
        let value = value_of(&push_in(s, "Skip", n), who);
        pick(s, "pick-skip:0", &value)
    }

    #[test]
    fn skip_acts_at_once_for_one_player() {
        let s = &mut State::new(2);
        add_alone(s, "A", "");
        add_duo(s, "B", "C");
        let skip = id(s, "Skip");
        assert!(click(s, &skip).changed);
        assert_eq!(up(s), "B + C");
        says(&click(s, &skip), "just changed"); // a second press does not hit B and C
    }

    #[test]
    fn skip_asks_who_when_two_singles_are_up() {
        let s = &mut State::new(2);
        // A name may contain a colon.
        for name in ["A", "B:1", "C", "D"] {
            add(s, name);
        }
        let r = push(s, "Skip");
        assert!(!r.changed);
        assert_eq!(strings(&options(&r), "label"), ["A", "B:1", "Both players"]);
        assert_eq!(closer(&r)["label"], "Cancel");
        let stale = strings(&options(&r), "value");
        let done = skip_now(s, "B:1", 0);
        assert!(done.changed && done.close);
        assert_eq!(up(s), "A + C");
        says(&pick(s, "pick-skip:0", &stale[1]), "not up right now");
        says(&pick(s, "pick-skip:0", &stale[2]), "just changed");
        assert_eq!(up(s), "A + C");
        let shown = board(s, "Test").to_string();
        assert!(!shown.contains("skipped") && !shown.contains("Bring back"));
        push(s, "Start"); // once they play, everyone skipped is back in line by themselves
        assert!(s.cabs[0].queue.iter().all(|e| !e.away));
    }

    #[test]
    fn skipping_one_of_a_duo_keeps_the_partner_up_in_either_cabinet() {
        let s = &mut State::new(2);
        add_to(s, 1, "A", "B");
        add_to(s, 1, "C", "");
        add(s, "Z"); // the other cabinet is left alone
        assert!(skip_now(s, "A", 1).changed);
        push_in(s, "Start", 1);
        assert_eq!(playing(s, 1), ["B", "C"]);
        assert_eq!(queued(s, 0), ["Z"]);
        assert_eq!(queued(s, 1), ["A"]);
    }

    #[test]
    fn skipping_both_singles_with_a_duo_between_them_gives_the_duo_the_turn() {
        let s = &mut State::new(2);
        add(s, "A");
        add_duo(s, "X", "Y");
        add(s, "B"); // A + B are up, X + Y are next
        assert!(skip_now(s, "Both players", 0).changed);
        push(s, "Start");
        assert_eq!(playing(s, 0), ["X+Y"]);
        push(s, "Done");
        push(s, "Start"); // they only dropped back one turn
        let mut names = playing(s, 0);
        names.sort();
        assert_eq!(names, ["A", "B"]);
    }

    fn fill(s: &mut State, who: &str) -> Pressed {
        let value = value_of(&push(s, "Fill spot"), who);
        pick(s, "pick-fill:0", &value)
    }
    /// A was skipped, B is up, and only pairs wait.
    fn pairs_next() -> State {
        let mut s = State::new(2);
        add_duo(&mut s, "A", "B");
        add_duo(&mut s, "X", "Y");
        add_duo(&mut s, "P", "Q");
        skip_now(&mut s, "A", 0);
        s
    }

    #[test]
    fn fill_spot_one_of_the_next_pair_joins_and_the_other_keeps_their_place() {
        let s = &mut pairs_next();
        assert_eq!(up(s), "B");
        let r = push(s, "Fill spot");
        assert_eq!(strings(&options(&r), "label"), ["X", "Y", "P", "Q", "A", "Let X + Y go first"]);
        assert_eq!(closer(&r)["label"], "Cancel");
        let done = fill(s, "X");
        assert!(done.changed && done.close);
        assert_eq!(up(s), "B + X");
        assert!(!has(s, "Fill spot"));
        says(&pick(s, "pick-fill:0", &value_of(&r, "Y")), "just changed"); // a second answer comes too late
        add(s, "new"); // does not push X out
        assert_eq!(up(s), "B + X");
        push(s, "Start");
        push(s, "Done");
        assert_eq!(up(s), "A + Y"); // both are single now, and come before P + Q
    }

    #[test]
    fn fill_spot_a_skipped_player_who_shows_up_can_be_picked() {
        let s = &mut pairs_next();
        fill(s, "A");
        assert_eq!(up(s), "B + A");
    }

    #[test]
    fn fill_spot_let_the_next_pair_go_first_without_counting_as_a_skip() {
        let s = &mut pairs_next();
        assert!(fill(s, "Let X + Y go first").changed);
        assert_eq!(up(s), "X + Y");
        assert_eq!(s.cabs[0].queue.iter().find(|e| e.names[0] == "B").unwrap().skips, 0);
        push(s, "Start");
        assert_eq!(playing(s, 0), ["X+Y"]);
        push(s, "Done");
        assert!(up(s).contains('B'));
    }

    #[test]
    fn fill_spot_only_shows_for_one_player_with_an_empty_side_and_others_waiting() {
        let s = &mut State::new(2);
        add(s, "A");
        assert!(!has(s, "Fill spot")); // nobody else
        add_duo(s, "X", "Y");
        assert!(has(s, "Fill spot"));
        assert!(board(s, "Test").to_string().contains("to play alone, or"));
        add(s, "B");
        assert!(!has(s, "Fill spot")); // A and B share
        let t = &mut State::new(2);
        add_alone(t, "A", "");
        add_duo(t, "X", "Y");
        assert!(!has(t, "Fill spot")); // A asked to play alone
        let u = &mut State::new(2);
        add_duo(u, "X", "Y");
        add_duo(u, "P", "Q");
        assert!(!has(u, "Fill spot")); // no empty side
        let v = &mut State::new(2);
        add(v, "A");
        add_alone(v, "Z", ""); // wants no partner, but can still go first
        assert_eq!(strings(&options(&push(v, "Fill spot")), "label"), ["Let Z go first"]);
        fill(v, "Let Z go first");
        assert_eq!(up(v), "Z (solo)");
    }

    #[test]
    fn the_third_skip_removes_them() {
        let s = &mut State::new(2);
        add(s, "A");
        add(s, "B");
        for _ in 0..3 {
            assert!(skip_now(s, "Both players", 0).changed);
        }
        assert!(queued(s, 0).is_empty());
    }

    #[test]
    fn remove_several_at_once_only_after_confirming() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        add_duo(s, "C", "D");
        add(s, "E");
        push(s, "Start");
        let shown = click(s, "remove").reply["data"].clone();
        assert_eq!(confirm(&shown)["disabled"], true);
        let shown = tick(s, "pick-remove:0", &["A", "B", "D", "E"], &shown);
        assert_eq!(confirm(&shown)["label"], "Remove 4 players");
        let shown = tick(s, "pick-remove:0", &[], &shown);
        assert_eq!(confirm(&shown)["disabled"], true);
        let shown = tick(s, "pick-remove:0", &["A", "B", "D"], &shown);
        assert!(s.cabs[0].playing.is_some() && s.cabs[0].queue.len() == 2); // still nobody gone
        let r = click_on(s, "confirm-remove", &shown);
        assert!(r.changed && r.close);
        assert_eq!(s.cabs[0].playing, None);
        assert_eq!(queued(s, 0), ["C", "E"]);
        let again = click_on(s, "confirm-remove", &shown);
        assert!(!again.changed);
        says(&again, "already removed");
    }

    #[test]
    fn ticks_in_a_long_queue_survive_across_dropdowns() {
        let s = &mut State::new(2);
        for n in 10..40 {
            add(s, &format!("P{n}"));
        }
        let shown = click(s, "remove").reply["data"].clone();
        let shown = tick(s, "pick-remove:0", &["P10", "P11"], &shown);
        let shown = tick(s, "pick-remove:25", &["P39"], &shown);
        assert_eq!(confirm(&shown)["label"], "Remove 3 players");
        click_on(s, "confirm-remove", &shown);
        assert_eq!(s.cabs[0].queue.len(), 27);
    }

    #[test]
    fn remove_can_be_cancelled() {
        let s = &mut State::new(2);
        add(s, "A");
        let cancel = closer(&click(s, "remove"));
        assert_eq!(cancel["label"], "Cancel");
        let closed = click(s, cancel["custom_id"].as_str().unwrap());
        assert!(!closed.changed && closed.close);
        assert_eq!(queued(s, 0), ["A"]);
    }

    #[test]
    fn going_solo_only_while_fewer_than_3_pairs_wait_for_one_turn_and_it_can_be_undone() {
        let s = &mut State::new(2);
        let choice = |s: &mut State, name| value_of(&click(s, "solo"), name);
        for name in ["A", "B", "C"] {
            add(s, name); // A+B, C
        }
        let a = choice(s, "A");
        says(&pick(s, "pick-solo:0", &a), "A plays the next turn alone");
        assert_eq!(up(s), "A (solo)");
        assert!(contents(s).iter().any(|c| c.contains("B + C")));
        let a = choice(s, "A");
        pick(s, "pick-solo:0", &a); // picked again: undone
        let late = choice(s, "B");
        let a = choice(s, "A");
        pick(s, "pick-solo:0", &a);
        add_duo(s, "D", "E"); // A, B+C, D+E
        says(&pick(s, "pick-solo:0", &late), "fewer than 3");
        assert_eq!(strings(&options(&click(s, "solo")), "label"), ["A"]); // can still change their mind
        push(s, "Start");
        assert_eq!(playing(s, 0), ["A"]);
        let done = id(s, "Done");
        click_at(s, &done, T + 10 * M);
        assert!(!s.cabs[0].queue.last().unwrap().alone);
    }

    #[test]
    fn choosing_to_play_alone_in_the_add_popup() {
        let s = &mut State::new(2);
        let fields = |s: &mut State| list(&click(s, "add:0").reply["data"]["components"]).len();
        add(s, "nite");
        assert_eq!(fields(s), 3);
        assert!(add_alone(s, "try", "").changed);
        says(&add_alone(s, "X", "Y"), "one player");
        add(s, "C");
        push(s, "Start"); // nite plays with C, and try keeps the cabinet to themself
        assert_eq!(playing(s, 0), ["nite", "C"]);
        let done = id(s, "Done");
        click_at(s, &done, T + 10 * M);
        push(s, "Start");
        assert_eq!(playing(s, 0), ["try"]);
        add_duo(s, "D", "E");
        add_duo(s, "F", "G"); // three turns wait now
        assert_eq!(fields(s), 2);
        says(&add_alone(s, "late", ""), "fewer than 3");
        assert_eq!(s.cabs[0].queue.len(), 4); // and nobody was added
    }

    #[test]
    fn no_go_solo_button_for_duos_or_a_busy_queue() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        assert!(!has(s, "Go solo"));
        add_duo(s, "C", "D");
        add(s, "E");
        assert!(!has(s, "Go solo"));
        says(&click(s, "solo"), "fewer than 3");
    }

    #[test]
    fn two_cabinets_keep_separate_queues_and_nobody_is_in_both() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        add_to(s, 1, "C", "");
        add(s, "D");
        assert_eq!(queued(s, 0), ["A+B", "D"]); // singles do not pair across cabinets
        assert_eq!(queued(s, 1), ["C"]);
        says(&add_to(s, 1, "a", ""), "already in the Cabinet 1 queue");
        says(&add_duo(s, "X", "c"), "already in the Cabinet 2 queue");
        push_in(s, "Start", 1);
        assert_eq!(s.cabs[0].playing, None);
        push_in(s, "Start", 0);
        push_in(s, "Done", 1);
        assert!(s.cabs[0].playing.is_some() && s.cabs[1].playing.is_none());
        assert_eq!(queued(s, 1), ["C"]); // back to the bottom of the same cabinet
        remove_now(s, &["B", "C"]);
        assert_eq!(playing(s, 0), ["A"]);
        assert!(queued(s, 1).is_empty());
    }

    #[test]
    fn move_takes_one_person_to_the_bottom_of_the_other_queue_and_a_partner_stays() {
        let s = &mut State::new(2);
        add_duo(s, "A", "B");
        add_alone(s, "C", "");
        add_to(s, 1, "D", "");
        let r = click(s, "move");
        assert_eq!(strings(&options(&r), "label"), ["A", "B", "C", "D"]);
        assert_eq!(
            strings(&options(&r), "description"),
            ["Cabinet 1, with B, who stays", "Cabinet 1, with A, who stays", "Cabinet 1", "Cabinet 2"]
        );
        assert_eq!(closer(&r)["label"], "Cancel");
        says(&pick(s, "pick-move:0", "A"), "A moved to the bottom of Cabinet 2");
        assert_eq!(queued(s, 0), ["B", "C"]);
        assert_eq!(queued(s, 1), ["D", "A"]);
        pick(s, "pick-move:0", "C");
        assert!(!s.cabs[1].queue.last().unwrap().alone); // the solo turn was for the other queue
        pick(s, "pick-move:0", "B");
        assert!(queued(s, 0).is_empty());
        assert_eq!(queued(s, 1), ["D", "A", "C", "B"]);
        pick(s, "pick-move:0", "D");
        push(s, "Start");
        assert!(!strings(&options(&click(s, "move")), "label").contains(&"D".to_string())); // not while playing
        says(&pick(s, "pick-move:0", "D"), "not waiting");
        says(&pick(s, "pick-move:0", "nobody"), "not waiting");
    }

    #[test]
    fn a_queue_saved_before_there_were_two_cabinets_becomes_the_first_one() {
        let old = json!({
            "playing": null, "queue": [{ "id": "x", "device": KAI, "names": ["A"] }], "durations": [], "lastActivity": 0,
            "board": { "channel": "C", "message": "1" }, "today": { "day": "2026-1-1", "players": [] },
        });
        let s = &mut load_state(Some(old)).unwrap();
        assert_eq!(queued(s, 0), ["A"]);
        assert!(queued(s, 1).is_empty());
        assert_eq!(s.board, Some(BoardMessage { channel: "C".into(), message: "1".into() }));
        assert_eq!(load_state(Some(json!(s))).unwrap(), *s);
        says(&click(s, "start:some-old-id"), "try again");
    }

    #[test]
    fn nothing_saved_gives_an_empty_state() {
        assert_eq!(load_state(None).unwrap(), State::new(2));
        assert_eq!(load_state(Some(Value::Null)).unwrap(), State::new(2));
    }

    #[test]
    fn presses_our_buttons_never_send_do_nothing() {
        let s = &mut State::new(2);
        add(s, "A");
        let before = s.clone();
        let fields = json!([{ "component": { "custom_id": "name", "value": "B" } }]);
        let mut presses = vec![
            json!(null),
            json!([]),
            json!({ "data": { "custom_id": 1 } }),
            json!({ "type": 5, "data": { "custom_id": "add:0" } }),
            json!({ "type": 5, "data": { "custom_id": "add:0", "components": fields } }), // no user in it
        ];
        let picks = ["pick-remove:0", "pick-move:0", "pick-skip:0", "pick-fill:0", "pick-solo:0"];
        for id in ["", "nope", "confirm-remove"].into_iter().chain(picks) {
            presses.push(json!({ "type": 3, "data": { "custom_id": id } }));
        }
        for value in ["", "one", "one:0", "one:0:", "two:0:A"] {
            presses.push(json!({ "type": 3, "data": { "custom_id": "pick-skip:0", "values": [value] } }));
        }
        for value in ["with:0:x", "with:0::A", "swap:0:x:A"] {
            presses.push(json!({ "type": 3, "data": { "custom_id": "pick-fill:0", "values": [value] } }));
        }
        for i in presses {
            assert_eq!(press(s, &i, T), no_reply(), "{i}");
        }
        says(&click(s, "skip:2:x"), "The board just changed");
        for (id, value) in [("pick-skip", "one:2:A"), ("pick-skip", "both:9:x"), ("pick-fill", "with:7:x:A")] {
            says(&pick(s, id, value), "The board just changed");
        }
        assert_eq!(*s, before);
    }

    fn count(c: &Value) -> usize {
        1 + list(&c["components"]).iter().chain(list(&c["items"])).map(count).sum::<usize>()
    }

    #[test]
    fn the_busiest_board_with_fill_spot_stays_inside_40_blocks() {
        let s = &mut State::new(2);
        for n in 0..2 {
            add_to(s, n, &format!("A{n}"), "");
            for i in 10..59 {
                let (x, y) = ("x".repeat(12), "y".repeat(12));
                assert!(add_to(s, n, &format!("{x}{n}{i}"), &format!("{y}{n}{i}")).changed);
            }
            let r = push_in(s, "Fill spot", n);
            assert!(list(&r.reply["data"]["components"]).len() <= 5);
            let options = options(&r);
            assert_eq!(options.len(), 99);
            let short = |key| strings(&options, key).iter().all(|text| text.len() <= 100);
            assert!(short("label") && short("value"));
        }
        let blocks = count(&card(s));
        assert!(blocks + 2 <= 40, "{blocks} blocks, and the banner adds up to 2");
    }

    #[test]
    fn two_full_queues_stay_inside_discords_limits() {
        let s = &mut State::new(2);
        for n in 0..2 {
            for i in 10..61 {
                let (stars, lines) = ("*".repeat(13), "_".repeat(13));
                assert!(add_to(s, n, &format!("{stars}{n}{i}"), &format!("{lines}{n}{i}")).changed);
                if i == 10 {
                    push_in(s, "Start", n);
                }
            }
        }
        s.cabs[0].queue[5].away = true;
        let blocks = count(&card(s));
        assert!(blocks + 2 <= 40, "{blocks} blocks, and the banner adds up to 2");
        assert!(contents(s).concat().len() < 3500);
        assert!(rows(s).iter().all(|r| r.len() <= 5));
        for button in ["remove", "move"] {
            let r = click(s, button);
            let lists = list(&r.reply["data"]["components"]);
            assert!(lists.len() <= 5);
            assert!(lists.iter().all(|row| list(&row["components"][0]["options"]).len() <= 25));
            assert_eq!(options(&r).len(), 100); // the rest show once some are gone
        }
        for cab in &mut s.cabs {
            cab.playing = None;
        }
        assert!(strings(&rows(s).concat(), "custom_id").iter().all(|id| id.len() <= 100));
    }

    #[test]
    fn one_queue_hides_cabinets_and_moving() {
        let s = &mut State::new(1);
        assert_eq!(click(s, "add:0").reply["data"]["title"], "Add to the queue");
        for name in ["A", "B", "C"] {
            add(s, name);
        }
        let shown = format!("{}{}{}", card(s), click(s, "remove").reply, click(s, "solo").reply);
        assert!(!shown.to_lowercase().contains("cabinet") && !shown.contains("Move"), "{shown}");
        let labels: Vec<_> = rows(s).concat().iter().map(|b| b["label"].clone()).collect();
        assert_eq!(labels, ["Start", "Add", "Skip", "Remove", "Go solo"]);
        for n in 0..30 {
            add(s, &format!("P{n}"));
        }
        assert!(card(s).to_string().contains("and 4 more turns")); // 33 players, 12 turns listed
    }

    #[test]
    fn buttons_from_two_cabinets_do_no_harm() {
        let s = &mut State::new(1);
        add(s, "A");
        let before = s.clone();
        for id in ["add:1", "start:1:x", "done:1:x", "skip:1:x", "fill:1:x", "move"] {
            assert!(!click(s, id).changed);
        }
        for (id, value) in [("pick-move", "A"), ("pick-skip", "one:1:A"), ("pick-fill", "with:1:x:A")] {
            assert!(!pick(s, id, value).changed);
        }
        assert_eq!(*s, before);
    }

    #[test]
    fn one_queue_keeps_everyone() {
        let s = &mut State::new(2);
        add(s, "A");
        add_to(s, 1, "B", "C");
        let up = format!("start:1:{}", s.cabs[1].queue[0].id);
        assert!(click(s, &up).changed);
        add_to(s, 1, "D", "");
        set_cabinets(s, 1, T);
        let mut one = load_state(Some(json!(s))).unwrap(); // still one after a restart
        let names: Vec<_> = one.cabs[0].queue.iter().map(|e| e.names.join("+")).collect();
        assert_eq!((one.cabs.len(), names), (1, vec!["A".to_string(), "B+C".to_string(), "D".to_string()]));
        set_cabinets(&mut one, 2, T);
        assert_eq!((one.cabs.len(), &one.cabs[1]), (2, &Cab::default()));
        assert!(load_state(Some(json!({ "cabs": [] }))).is_err());
    }
}
