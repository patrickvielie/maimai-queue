//! Queue rules for one cabinet with two sides. No I/O here, so it is easy to test.
use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

const MAX_SKIPS: u32 = 3; // removed from the queue on this many skips
const IDLE_RESET_MS: i64 = 6 * 60 * 60_000; // clears yesterday's leftovers
const SOLO_BELOW: usize = 3; // playing alone is allowed while fewer turns than this are waiting
const MAX_QUEUE: usize = 50;

/// Something the person pressing did wrong. The text is shown to them.
#[derive(Debug, Clone, PartialEq)]
pub struct QueueError(pub String);

impl fmt::Display for QueueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for QueueError {}

pub type Result<T> = std::result::Result<T, QueueError>;

/// One player, or a duo that plays together. Field names in JSON match the JavaScript version.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entry {
    pub id: String,
    pub device: String,
    pub names: Vec<String>,
    pub skips: u32,
    pub away: bool,
    pub alone: bool,
    pub called_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Turn {
    pub id: String,
    pub entries: Vec<Entry>,
    pub started_at: i64,
}

/// One cabinet. Times are milliseconds since 1970.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Cab {
    pub playing: Option<Turn>,
    pub queue: Vec<Entry>,
    /// Only kept so the JavaScript version can still read the file.
    pub durations: Vec<i64>,
    pub last_activity: i64,
}

/// Who is up with an empty side, who could join, and which turn could go first instead.
#[derive(Debug, Clone, PartialEq)]
pub struct Spot {
    pub up: Entry,
    pub joiners: Vec<Entry>,
    pub next: Option<Vec<Entry>>,
}

/// Groups the queue into turns, as indexes into `queue`. A solo pairs with the next
/// solo in line, even past a duo: they fill an empty side, so nobody in between waits
/// any longer. Players marked `alone` keep the cabinet to themselves.
pub fn group_turns(queue: &[Entry]) -> Vec<Vec<usize>> {
    let shares = |i: usize| queue[i].names.len() == 1 && !queue[i].alone;
    let mut rest: Vec<usize> = (0..queue.len()).collect();
    let mut turns = Vec::new();
    while !rest.is_empty() {
        let mut pool = rest.clone();
        // Skipped players cannot be up, unless nobody else is there.
        if turns.is_empty() && rest.iter().any(|&i| !queue[i].away) {
            pool.retain(|&i| !queue[i].away);
        }
        let mut turn = vec![pool[0]];
        if shares(pool[0]) {
            turn.extend(pool[1..].iter().copied().find(|&i| shares(i)));
        }
        rest.retain(|i| !turn.contains(i));
        turns.push(turn);
    }
    turns
}

fn first_turn(queue: &[Entry]) -> Vec<usize> {
    group_turns(queue).into_iter().next().unwrap_or_default()
}

fn sync(cab: &mut Cab, now: i64) {
    if cab.queue.iter().all(|e| e.away) {
        cab.queue.iter_mut().for_each(|e| e.away = false);
    }
    let called = if cab.playing.is_some() { vec![] } else { first_turn(&cab.queue) };
    for (i, e) in cab.queue.iter_mut().enumerate() {
        e.called_at = called.contains(&i).then(|| e.called_at.unwrap_or(now));
    }
    cab.last_activity = now;
}

fn err<T>(message: impl Into<String>) -> Result<T> {
    Err(QueueError(message.into()))
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn same(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

fn has_name(entry: &Entry, name: &str) -> bool {
    entry.names.iter().any(|n| same(n, name))
}

// Takes the name out of the entry, which may leave it without names.
fn take_name(entry: &mut Entry, name: &str) -> Vec<String> {
    let at = entry.names.iter().position(|n| same(n, name));
    at.map(|i| entry.names.remove(i)).into_iter().collect()
}

// Invisible formatting characters (Unicode category Cf). They could make two names look the same.
fn is_format(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
        | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}'
        | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}'
        | '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}')
}

fn clean_names(names: &[String]) -> Result<Vec<String>> {
    if names.is_empty() || names.len() > 2 {
        return err("Enter one name, or two for a duo.");
    }
    let clean = |raw: &String| {
        let visible: String = raw.chars().filter(|&c| !c.is_control() && !is_format(c)).collect();
        let name = visible.split_whitespace().collect::<Vec<_>>().join(" ");
        if name.is_empty() {
            return err(if names.len() == 2 { "Enter both names." } else { "Enter a name." });
        }
        if name.chars().count() > 16 {
            return err("Names can be up to 16 characters.");
        }
        Ok(name)
    };
    names.iter().map(clean).collect()
}

pub fn join(cab: &mut Cab, names: &[String], device: &str, alone: bool, now: i64) -> Result<()> {
    let names = clean_names(names)?;
    if alone && names.len() > 1 {
        return err("Playing alone is for one player. Leave the partner name empty.");
    }
    if alone && !solo_allowed(cab) {
        return Err(solo_refused());
    }
    if cab.queue.len() >= MAX_QUEUE {
        return err("The queue is full.");
    }
    let playing = cab.playing.iter().flat_map(|t| &t.entries);
    let everyone: Vec<&Entry> = playing.chain(&cab.queue).collect();
    for (i, n) in names.iter().enumerate() {
        if everyone.iter().any(|e| has_name(e, n)) || names[..i].iter().any(|m| same(m, n)) {
            return err(format!("\"{n}\" is already taken. Pick another name."));
        }
    }
    cab.queue.push(Entry { id: new_id(), device: device.into(), names, alone, ..Default::default() });
    sync(cab, now);
    Ok(())
}

pub fn solo_allowed(cab: &Cab) -> bool {
    group_turns(&cab.queue).len() < SOLO_BELOW
}

pub fn solo_refused() -> QueueError {
    QueueError(format!("Playing alone only works while fewer than {SOLO_BELOW} pairs are waiting."))
}

/// Lets a player have their next turn alone, or takes that back. It lasts for one turn.
pub fn set_alone(cab: &mut Cab, id: &str, alone: bool, now: i64) -> Result<()> {
    let Some(at) = cab.queue.iter().position(|e| e.id == id && e.names.len() == 1) else {
        return err("That player is not waiting on their own.");
    };
    if alone && !cab.queue[at].alone && !solo_allowed(cab) {
        return Err(solo_refused());
    }
    cab.queue[at].alone = alone;
    sync(cab, now);
    Ok(())
}

/// Takes one player off by name, waiting or playing. A partner stays in.
pub fn remove_name(cab: &mut Cab, name: &str, now: i64) -> Result<()> {
    let playing = cab.playing.as_mut().map(|t| &mut t.entries);
    let found = playing.into_iter().chain([&mut cab.queue]).find_map(|list| {
        let at = list.iter().position(|e| has_name(e, name))?;
        Some((list, at))
    });
    let Some((list, at)) = found else {
        return err(format!("\"{name}\" is not in the queue."));
    };
    take_name(&mut list[at], name);
    if list[at].names.is_empty() {
        list.remove(at);
    }
    // The last one out ends the turn.
    cab.playing.take_if(|t| t.entries.is_empty());
    sync(cab, now);
    Ok(())
}

/// `ids` is who the caller saw on screen, so a stale tap cannot start someone else's turn.
pub fn start(cab: &mut Cab, ids: &[&str], now: i64) -> Result<()> {
    if cab.playing.is_some() {
        return err("Someone is already playing.");
    }
    let turn = first_turn(&cab.queue);
    if turn.is_empty() {
        return err("Nobody is waiting.");
    }
    if ids.len() != turn.len() || !turn.iter().all(|&i| ids.contains(&cab.queue[i].id.as_str())) {
        return err("The queue just changed. Check who is up and try again.");
    }
    let mut entries = Vec::new();
    for (i, mut e) in std::mem::take(&mut cab.queue).into_iter().enumerate() {
        if turn.contains(&i) {
            entries.push(e);
        } else {
            e.away = false;
            cab.queue.push(e);
        }
    }
    cab.playing = Some(Turn { id: new_id(), entries, started_at: now });
    sync(cab, now);
    Ok(())
}

/// Finished players go to the bottom of the list and stay there until they leave.
pub fn done(cab: &mut Cab, id: &str, now: i64) -> Result<()> {
    let Some(turn) = cab.playing.take_if(|t| t.id == id) else {
        return err("That turn has already ended.");
    };
    let fresh = |e| Entry { skips: 0, away: false, alone: false, called_at: None, ..e };
    cab.queue.extend(turn.entries.into_iter().map(fresh));
    sync(cab, now);
    Ok(())
}

// A time of 0 counts as not called, like in the JavaScript version.
fn is_up(entry: &Entry) -> bool {
    entry.called_at.is_some_and(|t| t != 0)
}

/// Skips a whole entry that is up.
pub fn skip(cab: &mut Cab, id: &str, now: i64) -> Result<()> {
    let Some(at) = cab.queue.iter().position(|e| e.id == id).filter(|&i| is_up(&cab.queue[i])) else {
        return err("That player is not up right now.");
    };
    cab.queue[at].skips += 1;
    if cab.queue[at].skips < MAX_SKIPS {
        step_back(cab, at);
    } else {
        cab.queue.remove(at);
    }
    sync(cab, now);
    Ok(())
}

// Puts an entry right behind the next turn.
fn step_back(cab: &mut Cab, at: usize) {
    let entry = cab.queue.remove(at);
    let to = first_turn(&cab.queue).first().map_or(0, |i| i + 1);
    cab.queue.insert(to, Entry { called_at: None, away: true, ..entry });
}

/// Skips one player who is up. A duo partner stays up.
pub fn skip_name(cab: &mut Cab, name: &str, now: i64) -> Result<()> {
    let Some(at) = cab.queue.iter().position(|e| is_up(e) && has_name(e, name)) else {
        return err("That player is not up right now.");
    };
    let mut id = cab.queue[at].id.clone();
    if cab.queue[at].names.len() > 1 {
        id = new_id();
        let names = take_name(&mut cab.queue[at], name);
        let single = Entry { id: id.clone(), names, ..cab.queue[at].clone() };
        cab.queue.insert(at + 1, single);
    }
    skip(cab, &id, now)
}

/// Moves one waiting player to the bottom of another cabinet's queue.
/// A duo partner keeps their place and becomes a single player.
pub fn move_name(from: &mut Cab, to: &mut Cab, name: &str, now: i64) -> Result<()> {
    let Some(at) = from.queue.iter().position(|e| has_name(e, name)) else {
        return err("That player is not waiting in the queue.");
    };
    if to.queue.len() >= MAX_QUEUE {
        return err("That queue is full.");
    }
    let names = take_name(&mut from.queue[at], name);
    let device = from.queue[at].device.clone();
    if from.queue[at].names.is_empty() {
        from.queue.remove(at);
    }
    to.queue.push(Entry { id: new_id(), device, names, ..Default::default() });
    sync(from, now);
    sync(to, now);
    Ok(())
}

/// When one player is up with an empty side and no single player to share with:
/// who could join them, and which turn could go first instead.
pub fn open_spot(cab: &Cab) -> Option<Spot> {
    if cab.playing.is_some() {
        return None;
    }
    let &[at] = first_turn(&cab.queue).as_slice() else { return None };
    let mut waiting = cab.queue.clone();
    let up = waiting.remove(at);
    if up.names.len() > 1 || up.alone {
        return None;
    }
    let next: Vec<Entry> = first_turn(&waiting).iter().map(|&i| waiting[i].clone()).collect();
    let next = next.first().is_some_and(|e| !e.away).then_some(next);
    let mut joiners = waiting;
    joiners.retain(|e| !e.alone);
    joiners.sort_by_key(|e| e.away); // just skipped comes last
    (!joiners.is_empty() || next.is_some()).then_some(Spot { up, joiners, next })
}

// `id` is who was up on screen, so a late press cannot change another turn.
fn check_spot(cab: &Cab, id: &str) -> Result<Spot> {
    match open_spot(cab) {
        Some(spot) if spot.up.id == id => Ok(spot),
        _ => err("The queue just changed. Check who is up and try again."),
    }
}

fn index_of(cab: &Cab, id: &str) -> usize {
    cab.queue.iter().position(|e| e.id == id).expect("the entry was just found in this queue")
}

/// One waiting player joins whoever is up. A duo partner keeps their place.
pub fn fill_spot(cab: &mut Cab, id: &str, name: &str, now: i64) -> Result<()> {
    let spot = check_spot(cab, id)?;
    let Some(joiner) = spot.joiners.into_iter().find(|e| has_name(e, name)) else {
        return err("That player is not waiting in the queue.");
    };
    let at = index_of(cab, &joiner.id);
    let names = take_name(&mut cab.queue[at], name);
    if cab.queue[at].names.is_empty() {
        cab.queue.remove(at);
    }
    let joined = Entry { id: new_id(), names, away: false, called_at: None, ..joiner };
    let up = index_of(cab, id);
    cab.queue.insert(up + 1, joined);
    sync(cab, now);
    Ok(())
}

/// The next turn goes first, and whoever is up plays right after. Not counted as a skip.
pub fn let_pass(cab: &mut Cab, id: &str, next_id: &str, now: i64) -> Result<()> {
    let spot = check_spot(cab, id)?;
    if spot.next.is_none_or(|turn| turn[0].id != next_id) {
        return err("The queue just changed. Check who is next and try again.");
    }
    step_back(cab, index_of(cab, id));
    sync(cab, now);
    Ok(())
}

/// Clears a cabinet after 6 hours without activity. True if it did.
pub fn expire(cab: &mut Cab, now: i64) -> bool {
    let used = cab.playing.is_some() || !cab.queue.is_empty();
    let old = used && now - cab.last_activity >= IDLE_RESET_MS;
    if old {
        cab.playing = None;
        cab.queue.clear();
    }
    old
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: i64 = 60_000;
    const T: i64 = 1_000_000;

    fn names(group: &str) -> Vec<String> {
        group.split('+').map(String::from).collect()
    }
    fn add(cab: &mut Cab, group: &str) -> Result<()> {
        join(cab, &names(group), "someone", false, T)
    }
    fn add_alone(cab: &mut Cab, group: &str) -> Result<()> {
        join(cab, &names(group), "someone", true, T)
    }
    fn setup(groups: &[&str]) -> Cab {
        let mut cab = Cab::default();
        for g in groups {
            add(&mut cab, g).unwrap();
        }
        cab
    }
    fn full() -> Cab {
        let mut cab = Cab::default();
        for i in 0..MAX_QUEUE {
            add(&mut cab, &format!("x{i}+y{i}")).unwrap();
        }
        cab
    }
    fn queue(cab: &Cab) -> Vec<String> {
        cab.queue.iter().map(|e| e.names.join("+")).collect()
    }
    fn turns(cab: &Cab) -> Vec<String> {
        let all = queue(cab);
        let label = |t: &Vec<usize>| t.iter().map(|&i| all[i].as_str()).collect::<Vec<_>>().join("+");
        group_turns(&cab.queue).iter().map(label).collect()
    }
    fn playing(cab: &Cab) -> Vec<String> {
        cab.playing.iter().flat_map(|t| &t.entries).flat_map(|e| e.names.clone()).collect()
    }
    fn id(cab: &Cab, name: &str) -> String {
        cab.queue.iter().find(|e| has_name(e, name)).unwrap().id.clone()
    }
    fn start_next(cab: &mut Cab) {
        let ids: Vec<String> = first_turn(&cab.queue).iter().map(|&i| cab.queue[i].id.clone()).collect();
        start(cab, &ids.iter().map(String::as_str).collect::<Vec<_>>(), T).unwrap();
    }
    fn finish(cab: &mut Cab, now: i64) {
        let id = cab.playing.as_ref().unwrap().id.clone();
        done(cab, &id, now).unwrap();
    }
    // The call must fail with this text and leave the cabinet as it was.
    #[track_caller]
    fn refused(cab: &mut Cab, message: &str, act: impl FnOnce(&mut Cab) -> Result<()>) {
        let before = cab.clone();
        assert_eq!(act(cab).unwrap_err().to_string(), message);
        assert_eq!(*cab, before);
    }

    const NOT_UP: &str = "That player is not up right now.";
    const NOT_WAITING: &str = "That player is not waiting in the queue.";
    const CHANGED: &str = "The queue just changed. Check who is up and try again.";
    const BUSY: &str = "Playing alone only works while fewer than 3 pairs are waiting.";

    #[test]
    fn solos_pair_up_even_past_a_duo() {
        assert_eq!(turns(&setup(&["A", "B", "C"])), ["A+B", "C"]);
        assert_eq!(turns(&setup(&["A", "X+Y", "B", "C"])), ["A+B", "X+Y", "C"]);
        assert!(group_turns(&[]).is_empty());
    }

    #[test]
    fn full_turn() {
        let mut s = setup(&["A", "X+Y", "B"]);
        s.durations = vec![5];
        start_next(&mut s);
        assert_eq!(playing(&s), ["A", "B"]);
        assert_eq!(turns(&s), ["X+Y"]);
        assert_eq!(s.queue[0].called_at, None);
        refused(&mut s, "Someone is already playing.", |s| start(s, &[], T));
        let turn = s.playing.as_ref().unwrap().id.clone();
        finish(&mut s, T + 10 * M);
        assert_eq!(turns(&s), ["X+Y", "A+B"]);
        assert_eq!(s.queue[0].called_at, Some(T + 10 * M));
        assert_eq!(s.queue[1].called_at, None);
        assert_eq!(s.durations, [5]);
        refused(&mut s, "That turn has already ended.", |s| done(s, &turn, T));
        start_next(&mut s);
        refused(&mut s, "That turn has already ended.", |s| done(s, &turn, T));
    }

    #[test]
    fn start_refuses_a_stale_screen() {
        refused(&mut Cab::default(), "Nobody is waiting.", |s| start(s, &[], T));
        let mut s = setup(&["A"]);
        let a = id(&s, "A");
        add(&mut s, "B").unwrap();
        refused(&mut s, CHANGED, |s| start(s, &[&a], T));
        refused(&mut s, CHANGED, |s| start(s, &[&a, "other"], T));
    }

    #[test]
    fn finishing_alone_calls_them_again() {
        let mut s = setup(&["A"]);
        start_next(&mut s);
        finish(&mut s, T + 10 * M);
        assert_eq!(s.queue[0].called_at, Some(T + 10 * M));
    }

    #[test]
    fn removing_keeps_the_partner_and_the_last_one_out_ends_the_turn() {
        let mut s = setup(&["A", "B", "X+Y"]);
        start_next(&mut s);
        remove_name(&mut s, "a", T).unwrap();
        assert_eq!(playing(&s), ["B"]);
        remove_name(&mut s, "B", T + M).unwrap();
        assert_eq!(s.playing, None);
        assert_eq!(s.queue[0].called_at, Some(T + M));
        start_next(&mut s);
        remove_name(&mut s, "X", T).unwrap();
        assert_eq!(playing(&s), ["Y"]);
        refused(&mut s, "\"X\" is not in the queue.", |s| remove_name(s, "X", T));
        add(&mut s, "P+Q").unwrap();
        remove_name(&mut s, "Q", T).unwrap();
        assert_eq!(queue(&s), ["P"]);
        remove_name(&mut s, "P", T).unwrap();
        assert!(s.queue.is_empty() && s.playing.is_some());
    }

    #[test]
    fn skip_drops_them_back_one_turn() {
        let mut s = setup(&["A", "X+Y", "P+Q"]);
        let (a, p) = (id(&s, "A"), id(&s, "P"));
        skip(&mut s, &a, T).unwrap();
        assert_eq!(turns(&s), ["X+Y", "A", "P+Q"]);
        refused(&mut s, NOT_UP, |s| skip(s, &p, T));
        refused(&mut s, NOT_UP, |s| skip(s, "nobody", T));

        let mut s = setup(&["A", "B", "X+Y", "C"]);
        skip_name(&mut s, "A", T).unwrap();
        assert_eq!(turns(&s), ["B+C", "A", "X+Y"]);
    }

    #[test]
    fn skipped_players_are_back_once_the_next_turn_starts() {
        let mut s = setup(&["A", "B"]);
        skip_name(&mut s, "A", T).unwrap();
        assert_eq!(turns(&s), ["B", "A"]);
        assert!(s.queue[1].away);
        start_next(&mut s);
        assert!(!s.queue[0].away);
    }

    #[test]
    fn a_time_of_zero_counts_as_not_called() {
        let mut s = setup(&["A"]);
        s.queue[0].called_at = Some(0);
        refused(&mut s, NOT_UP, |s| skip_name(s, "A", T));
        sync(&mut s, T);
        assert_eq!(s.queue[0].called_at, Some(0));
    }

    #[test]
    fn third_skip_removes_them() {
        let mut s = setup(&["A"]);
        for left in [1, 1, 0] {
            skip_name(&mut s, "A", T).unwrap();
            assert_eq!(s.queue.len(), left);
        }
    }

    #[test]
    fn skipping_one_of_a_duo_keeps_the_partner_up() {
        let mut s = setup(&["A+B", "C"]);
        let pair = id(&s, "A");
        skip_name(&mut s, "a", T + M).unwrap();
        assert_eq!(turns(&s), ["B+C", "A"]);
        let b = &s.queue[0];
        assert!(b.id == pair && b.skips == 0 && b.called_at == Some(T));
        let a = s.queue.iter().find(|e| has_name(e, "A")).unwrap();
        assert!(a.id != pair && a.away && a.skips == 1);
        refused(&mut s, NOT_UP, |s| skip_name(s, "A", T));
    }

    #[test]
    fn skipping_both_singles_gives_the_duo_between_them_the_turn() {
        let mut s = setup(&["A", "X+Y", "B"]);
        skip_name(&mut s, "B", T).unwrap(); // last one first, so A stays up until their own skip
        skip_name(&mut s, "A", T).unwrap();
        assert_eq!(turns(&s)[0], "X+Y");
    }

    #[test]
    fn join_rejects_bad_names() {
        let mut s = setup(&["A"]);
        for (group, message) in [
            ("a", "\"a\" is already taken. Pick another name."),
            ("Z+z", "\"z\" is already taken. Pick another name."),
            ("P+Q+R", "Enter one name, or two for a duo."),
            (" \u{200b}\u{a0}\u{feff}", "Enter a name."),
            ("B+ ", "Enter both names."),
            ("12345678901234567", "Names can be up to 16 characters."),
        ] {
            refused(&mut s, message, |s| add(s, group));
        }
        refused(&mut s, "Enter one name, or two for a duo.", |s| join(s, &[], "someone", false, T));
        start_next(&mut s);
        refused(&mut s, "\"A\" is already taken. Pick another name.", |s| add(s, "A"));
        refused(&mut full(), "The queue is full.", |s| add(s, "x1"));
    }

    #[test]
    fn join_cleans_names_and_compares_all_letters() {
        let sixteen = "🎵".repeat(16);
        let mut s = setup(&[" Kai \u{a0}\u{3000} T\u{200b}a\tn\u{ad} ", "ÉCLAIR", &sixteen]);
        assert_eq!(queue(&s)[0], "Kai Tan");
        refused(&mut s, "\"éclair\" is already taken. Pick another name.", |s| add(s, "éclair"));
    }

    #[test]
    fn playing_alone_lasts_one_turn() {
        let mut s = setup(&["A", "B", "C"]);
        let (a, b) = (id(&s, "A"), id(&s, "B"));
        set_alone(&mut s, &a, true, T).unwrap();
        assert_eq!(turns(&s), ["A", "B+C"]);
        set_alone(&mut s, &a, false, T).unwrap();
        assert_eq!(turns(&s), ["A+B", "C"]);
        set_alone(&mut s, &a, true, T).unwrap();
        add(&mut s, "D+E").unwrap();
        refused(&mut s, BUSY, |s| set_alone(s, &b, true, T));
        set_alone(&mut s, &a, true, T).unwrap(); // already alone, so still fine
        let duo = id(&s, "D");
        refused(&mut s, "That player is not waiting on their own.", |s| set_alone(s, &duo, true, T));
        start_next(&mut s);
        assert_eq!(playing(&s), ["A"]);
        finish(&mut s, T);
        assert!(!s.queue.last().unwrap().alone);
    }

    #[test]
    fn joining_alone() {
        let mut s = setup(&["A"]);
        add_alone(&mut s, "Z").unwrap();
        add(&mut s, "B").unwrap();
        assert_eq!(turns(&s), ["A+B", "Z"]);
        refused(&mut s, "Playing alone is for one player. Leave the partner name empty.", |s| add_alone(s, "X+Y"));
        add(&mut s, "D+E").unwrap();
        assert!(!solo_allowed(&s));
        refused(&mut s, BUSY, |s| add_alone(s, "A")); // checked before whether the name is taken
    }

    #[test]
    fn move_takes_one_person_and_a_partner_stays() {
        let (mut one, mut two) = (setup(&["A+B"]), setup(&["D"]));
        add_alone(&mut one, "C").unwrap();
        move_name(&mut one, &mut two, "a", T + M).unwrap();
        assert_eq!((queue(&one), queue(&two)), (names("B+C"), names("D+A")));
        assert_eq!(two.queue[1].called_at, Some(T + M));
        assert_eq!(two.queue[1].device, "someone");
        move_name(&mut one, &mut two, "C", T).unwrap();
        assert!(!two.queue[2].alone); // the solo turn was for the other queue
        start_next(&mut two);
        refused(&mut two, NOT_WAITING, |s| move_name(s, &mut one, "D", T)); // not while playing
        let mut full = full();
        refused(&mut one, NOT_WAITING, |s| move_name(s, &mut full, "nobody", T));
        refused(&mut one, "That queue is full.", |s| move_name(s, &mut full, "B", T));
        assert_eq!(full.queue.len(), MAX_QUEUE);
    }

    // A was skipped, B is up, and only pairs wait.
    fn pairs_next() -> Cab {
        let mut s = setup(&["A+B", "X+Y", "P+Q"]);
        skip_name(&mut s, "A", T).unwrap();
        s
    }

    #[test]
    fn open_spot_lists_who_can_join() {
        let spot = open_spot(&pairs_next()).unwrap();
        assert_eq!(spot.up.names, ["B"]);
        let joiners: Vec<_> = spot.joiners.iter().map(|e| e.names.join("+")).collect();
        assert_eq!(joiners, ["X+Y", "P+Q", "A"]);
        assert_eq!(spot.next.unwrap()[0].names, ["X", "Y"]);

        let mut s = setup(&["A", "B"]);
        skip_name(&mut s, "A", T).unwrap();
        assert_eq!(open_spot(&s).unwrap().next, None); // A was only just skipped
    }

    #[test]
    fn open_spot_needs_an_empty_side_and_others_waiting() {
        for groups in [&[][..], &["A"], &["A", "X+Y", "B"], &["X+Y", "P+Q"]] {
            assert_eq!(open_spot(&setup(groups)), None);
        }
        let mut s = setup(&["A", "X+Y"]);
        assert!(open_spot(&s).is_some());
        let a = id(&s, "A");
        set_alone(&mut s, &a, true, T).unwrap();
        assert_eq!(open_spot(&s), None);

        let mut s = setup(&["P+Q", "A", "X+Y"]);
        start_next(&mut s);
        assert_eq!(open_spot(&s), None); // not while someone plays

        let mut s = setup(&["A"]);
        add_alone(&mut s, "Z").unwrap(); // wants no partner, but can still go first
        let spot = open_spot(&s).unwrap();
        assert!(spot.joiners.is_empty());
        let_pass(&mut s, &spot.up.id, &spot.next.unwrap()[0].id, T).unwrap();
        assert_eq!(turns(&s), ["Z", "A"]);
    }

    #[test]
    fn fill_spot_takes_one_of_a_pair() {
        let mut s = pairs_next();
        let b = id(&s, "B");
        refused(&mut s, NOT_WAITING, |s| fill_spot(s, &b, "nobody", T));
        refused(&mut s, CHANGED, |s| fill_spot(s, "other", "X", T));
        fill_spot(&mut s, &b, "x", T + M).unwrap();
        assert_eq!(turns(&s)[0], "B+X");
        assert_eq!((s.queue[0].called_at, s.queue[1].called_at), (Some(T), Some(T + M)));
        refused(&mut s, CHANGED, |s| fill_spot(s, &b, "Y", T));
        add(&mut s, "new").unwrap(); // does not push X out
        assert_eq!(turns(&s)[0], "B+X");
        start_next(&mut s);
        assert_eq!(turns(&s)[0], "A+Y"); // both are single now, and come before P + Q
    }

    #[test]
    fn fill_spot_can_take_a_skipped_player() {
        let mut s = pairs_next();
        let b = id(&s, "B");
        fill_spot(&mut s, &b, "A", T).unwrap();
        assert_eq!(turns(&s), ["B+A", "X+Y", "P+Q"]);
        assert_eq!(s.queue[1].skips, 1);
    }

    #[test]
    fn let_pass_is_not_a_skip() {
        let mut s = pairs_next();
        let (b, x, p) = (id(&s, "B"), id(&s, "X"), id(&s, "P"));
        refused(&mut s, CHANGED, |s| let_pass(s, &x, &p, T));
        refused(&mut s, "The queue just changed. Check who is next and try again.", |s| let_pass(s, &b, &p, T));
        let_pass(&mut s, &b, &x, T).unwrap();
        assert_eq!(turns(&s)[0], "X+Y");
        let passed = s.queue.iter().find(|e| e.id == b).unwrap();
        assert!(passed.away && passed.skips == 0);
        start_next(&mut s);
        assert!(turns(&s)[0].contains('B'));
    }

    #[test]
    fn old_queues_expire() {
        let mut s = setup(&["A", "B", "C"]);
        s.durations = vec![5];
        start_next(&mut s);
        assert!(!expire(&mut s, T + IDLE_RESET_MS - 1));
        assert!(expire(&mut s, T + IDLE_RESET_MS));
        assert!(s.queue.is_empty() && s.playing.is_none());
        assert_eq!(s.durations, [5]);
        assert!(!expire(&mut s, T + 2 * IDLE_RESET_MS)); // nothing left to clear
    }
}
