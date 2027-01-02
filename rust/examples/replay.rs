//! Runs presses from stdin and prints what happened, one JSON line each.
//! Used by tests/parity.mjs to compare this version with the JavaScript one.
use maimai_queue::commands::{State, board, expire, load_state, press, set_cabinets};
use serde_json::{Value, json};
use std::io::{BufRead, Write, stdin, stdout};

fn main() {
    let mut state = State::new(2);
    let mut out = stdout().lock();
    for line in stdin().lock().lines() {
        let step: Value = serde_json::from_str(&line.unwrap()).expect("a JSON line");
        let mut said = json!({});
        if let Some(saved) = step.get("load") {
            match load_state(Some(saved.clone())) {
                Ok(loaded) => state = loaded,
                Err(err) => said["error"] = json!(err.to_string()),
            }
        } else if let Some(cabinets) = step.get("cabinets") {
            set_cabinets(&mut state, cabinets.as_u64().unwrap() as usize, step["now"].as_i64().unwrap());
        } else if let Some(now) = step.get("expire") {
            said["changed"] = json!(expire(&mut state, now.as_i64().unwrap()));
        } else if let Some(interaction) = step.get("press") {
            let done = press(&mut state, interaction, step["now"].as_i64().unwrap());
            said = json!({ "reply": done.reply, "changed": done.changed, "close": done.close });
        }
        said["board"] = board(&state, "My arcade");
        said["state"] = json!(state);
        writeln!(out, "{said}").unwrap();
        out.flush().unwrap();
    }
}
