//! Connects the queue to Discord. The board and its buttons are in commands.rs.
use futures_util::{SinkExt, StreamExt};
use maimai_queue::commands::{self, BoardMessage, Pressed, State};
use reqwest::multipart::{Form, Part};
use reqwest::{Client, Method, StatusCode, Url};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{env, fmt, fs, io};
use tokio::net::TcpStream;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::{LocalSet, spawn_local};
use tokio::time::{Instant, sleep, sleep_until, timeout, timeout_at};
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const API: &str = "https://discord.com/api/v10";
const GATEWAY: &str = "wss://gateway.discord.gg/?v=10&encoding=json";
const PERMISSIONS: u32 = 1024 + 2048 + 16384 + 32768; // see channels, send messages, embed links, attach files
const INTENTS: u32 = 512; // only to notice new messages, not what they say
const STICK_AFTER: Duration = Duration::from_secs(3);
const SILENT: u64 = 4096; // no notification sound when the board is posted again

fn stop(message: impl fmt::Display) -> ! {
    eprintln!("{message}");
    std::process::exit(1)
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |t| t.as_millis() as i64)
}

/// A text field from Discord, or "" if it is not there.
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

struct ApiError {
    status: Option<StatusCode>,
    message: String,
}

impl ApiError {
    fn new(message: impl fmt::Display) -> Self {
        Self { status: None, message: message.to_string() }
    }
}

type Result<T = ()> = std::result::Result<T, ApiError>;

fn log(result: Result) {
    if let Err(err) = result {
        eprintln!("{}", err.message);
    }
}

/// Work on the board message.
enum Job {
    Refresh,
    Repost,
    CatchUp,
    /// Someone used /queue. Holds the interaction.
    Command(Value),
}

/// What everything shares. `state` is only borrowed between awaits, so a press never waits for the network.
struct Bot {
    http: Client,
    api: String,
    token: String,
    outlet: String,
    state_file: PathBuf,
    state: RefCell<State>,
    sticking: Cell<bool>,
    jobs: UnboundedSender<Job>,
    /// The moving strip on top of the board. `banner` is empty while the channel does not allow files.
    banner_file: Option<Rc<Vec<u8>>>,
    banner: RefCell<Option<Rc<Vec<u8>>>>,
    /// The board as last sent, to skip edits that change nothing. Empty if that is not certain.
    shown: RefCell<String>,
    /// Board changes sent so far, and how many are still on their way.
    sent: Cell<u64>,
    sending: Cell<u32>,
}

/// One board change on its way to Discord.
struct Sending {
    number: u64,
    alone: bool,
}

impl Bot {
    fn save(&self) {
        let tmp = self.state_file.with_extension("json.tmp");
        let write = || -> io::Result<()> {
            fs::write(&tmp, serde_json::to_vec(&*self.state.borrow())?)?;
            fs::rename(&tmp, &self.state_file)
        };
        if let Err(err) = write() {
            eprintln!("Could not save the queue: {err}");
        }
    }

    fn later(&self, job: Job) {
        let _ = self.jobs.send(job); // only fails while shutting down
    }

    fn begin(&self) -> Sending {
        let sending = Sending { number: self.sent.get() + 1, alone: self.sending.get() == 0 };
        self.sent.set(sending.number);
        self.sending.set(self.sending.get() + 1);
        sending
    }

    /// When two changes overlap, either may land last. Then nothing counts as shown,
    /// so the next refresh sends the board again.
    fn end(&self, sending: Sending, body: Option<&Value>) {
        self.sending.set(self.sending.get() - 1);
        let certain = sending.alone && self.sent.get() == sending.number;
        *self.shown.borrow_mut() = body.filter(|_| certain).map(Value::to_string).unwrap_or_default();
    }

    fn view(&self) -> Value {
        let mut card = commands::board(&self.state.borrow(), &self.outlet);
        if self.banner.borrow().is_some()
            && let Some(parts) = card["components"][0]["components"].as_array_mut()
        {
            parts.insert(0, json!({ "type": 12, "items": [{ "media": { "url": "attachment://banner.gif" } }] }));
        }
        card["allowed_mentions"] = json!({ "parse": [] }); // never pings, even if a name looks like one
        card
    }

    fn banner(&self) -> Option<Rc<Vec<u8>>> {
        self.banner.borrow().clone()
    }

    fn board(&self) -> Option<BoardMessage> {
        self.state.borrow().board.clone()
    }

    fn expire(&self) {
        let cleared = commands::expire(&mut self.state.borrow_mut(), now());
        if cleared {
            self.save();
        }
    }

    /// With a `banner`, the body goes out as a form that carries the file too.
    async fn api(&self, method: Method, path: &str, body: Option<&Value>, banner: Option<&[u8]>) -> Result<Value> {
        // The rest of these paths holds a secret token, so it stays out of the log.
        let secret = ["interactions", "webhooks"].iter().find_map(|s| Some(path.find(&format!("{s}/"))? + s.len()));
        let what = format!("{method} {}", &path[..secret.unwrap_or(path.len())]);
        let no_answer = |err: reqwest::Error| ApiError::new(format!("{what}: {}", err.without_url()));

        let mut tries = 3;
        loop {
            tries -= 1;
            let request = self.http.request(method.clone(), format!("{}{path}", self.api));
            let request = request.header("Authorization", format!("Bot {}", self.token));
            let request = match (body, banner) {
                (Some(body), Some(banner)) => {
                    let file = Part::bytes(banner.to_vec()).file_name("banner.gif").mime_str("image/gif").map_err(no_answer)?;
                    request.multipart(Form::new().text("payload_json", body.to_string()).part("files[0]", file))
                }
                (Some(body), None) => request.json(body),
                (None, _) => request,
            };
            let res = request.send().await.map_err(no_answer)?;
            let status = res.status();
            let data: Value = res.json().await.unwrap_or_default(); // some replies are empty
            if status == StatusCode::TOO_MANY_REQUESTS && tries > 0 {
                let wait = Duration::try_from_secs_f64(data["retry_after"].as_f64().unwrap_or(1.0));
                sleep(wait.unwrap_or(Duration::from_secs(1))).await;
                continue;
            }
            if !status.is_success() {
                let message = format!("{what}: {} {}", status.as_u16(), text(&data, "message"));
                return Err(ApiError { status: Some(status), message });
            }
            return Ok(data);
        }
    }

    async fn answer(&self, i: &Value, reply: &Value, banner: Option<&[u8]>) -> Result<Value> {
        let path = format!("/interactions/{}/{}/callback?with_response=true", text(i, "id"), text(i, "token"));
        self.api(Method::POST, &path, Some(reply), banner).await
    }

    fn on_ready(self: &Rc<Self>, ready: &Value) {
        let app = text(&ready["application"], "id").to_string();
        println!("Online as {}. Type /queue in any channel to put the board there.", text(&ready["user"], "username"));
        println!("Invite link: https://discord.com/oauth2/authorize?client_id={app}&scope=bot+applications.commands&permissions={PERMISSIONS}");
        let bot = self.clone();
        spawn_local(async move {
            let path = format!("/applications/{app}/commands");
            log(bot.api(Method::PUT, &path, Some(&commands::slash_commands()), None).await.map(drop));
        });
        self.later(Job::CatchUp);
    }

    fn on_interaction(self: &Rc<Self>, i: Value) {
        if !i["member"].is_object() {
            return;
        }
        match i["type"].as_u64() {
            // /queue picks the channel the board lives in.
            Some(2) if text(&i["data"], "name") == "queue" => self.later(Job::Command(i)),
            Some(3 | 5) => self.on_press(i),
            _ => {}
        }
    }

    fn on_press(self: &Rc<Self>, i: Value) {
        self.expire();
        let Pressed { reply, changed, close } = commands::press(&mut self.state.borrow_mut(), &i, now());
        if changed {
            self.save();
        }
        let bot = self.clone();
        // Pressed on the board itself: the answer can carry the new board, which saves a trip.
        if changed && !close && reply["type"] == 6 && self.board().is_some_and(|b| b.message == text(&i["message"], "id")) {
            let body = self.view();
            let sending = self.begin();
            spawn_local(async move {
                let sent = bot.answer(&i, &json!({ "type": 7, "data": body }), None).await;
                bot.end(sending, sent.is_ok().then_some(&body));
                bot.later(Job::Refresh);
                if sent.as_ref().is_err_and(|err| err.status == Some(StatusCode::BAD_REQUEST)) {
                    log(bot.answer(&i, &reply, None).await.map(drop));
                }
                log(sent.map(drop));
            });
            return;
        }
        // Discord only waits 3 seconds, so this does not stand in line behind board updates.
        spawn_local(async move {
            let sent = async {
                bot.answer(&i, &reply, None).await?;
                if close {
                    let path = format!("/webhooks/{}/{}/messages/@original", text(&i, "application_id"), text(&i, "token"));
                    bot.api(Method::DELETE, &path, None, None).await?;
                }
                Ok(())
            };
            log(sent.await);
        });
        if changed {
            self.later(Job::Refresh);
        }
    }

    /// Chat pushes the board up, so bring it back down. Waits a little, so a busy chat moves it once.
    fn stick(self: &Rc<Self>) {
        if self.sticking.replace(true) {
            return;
        }
        let bot = self.clone();
        spawn_local(async move {
            sleep(STICK_AFTER).await;
            bot.sticking.set(false);
            bot.later(Job::Repost);
        });
    }
}

/// Does the jobs one at a time, so an older board never lands on top of a newer one.
struct Updater {
    bot: Rc<Bot>,
}

impl Updater {
    async fn run(self, mut jobs: UnboundedReceiver<Job>) {
        while let Some(job) = jobs.recv().await {
            log(match job {
                Job::Refresh => self.refresh().await,
                Job::Repost => self.repost().await,
                Job::CatchUp => self.catch_up().await,
                Job::Command(i) => self.command(&i).await,
            });
        }
    }

    async fn refresh(&self) -> Result {
        let Some(BoardMessage { channel, message }) = self.bot.board() else { return Ok(()) };
        let body = self.bot.view();
        if *self.bot.shown.borrow() == body.to_string().as_str() {
            return Ok(());
        }
        // An edit keeps the banner file the message already has.
        let sending = self.bot.begin();
        let sent = self.bot.api(Method::PATCH, &format!("/channels/{channel}/messages/{message}"), Some(&body), None).await;
        self.bot.end(sending, sent.is_ok().then_some(&body));
        match sent {
            Ok(_) => {}
            Err(err) if err.status == Some(StatusCode::NOT_FOUND) => self.repost().await?, // someone deleted it
            Err(err) => return Err(err),
        }
        Ok(())
    }

    /// Posts the board at the bottom of the channel and removes the old one.
    async fn repost(&self) -> Result {
        let Some(old) = self.bot.board() else { return Ok(()) };
        let path = format!("/channels/{}/messages", old.channel);
        loop {
            let body = self.bot.view();
            let banner = self.bot.banner();
            let mut post = body.clone();
            post["flags"] = json!(body["flags"].as_u64().unwrap_or(0) | SILENT);
            let sending = self.bot.begin();
            let sent = self.bot.api(Method::POST, &path, Some(&post), banner.as_ref().map(|b| b.as_slice())).await;
            let posted = sent.as_ref().ok().map(|sent| sent["id"].clone());
            let posted = self.posted(sending, &old.channel, posted.as_ref(), &body);
            match sent {
                Ok(_) => {
                    posted?;
                    self.remove(old).await;
                    return Ok(());
                }
                Err(err) if err.status == Some(StatusCode::FORBIDDEN) && banner.is_some() => {
                    eprintln!("Could not post the banner, so going on without it. Give the bot the Attach Files permission to get it back.");
                    *self.bot.banner.borrow_mut() = None;
                }
                Err(err) => {
                    // The whole channel is gone; /queue picks a new one.
                    if err.status == Some(StatusCode::NOT_FOUND) {
                        self.bot.state.borrow_mut().board = None;
                        self.bot.save();
                    }
                    return Err(err);
                }
            }
        }
    }

    /// `body` is what was really sent. The queue may have changed since.
    fn posted(&self, sending: Sending, channel: &str, message: Option<&Value>, body: &Value) -> Result {
        let message = message.and_then(Value::as_str);
        if let Some(message) = message {
            self.bot.state.borrow_mut().board = Some(BoardMessage { channel: channel.to_string(), message: message.to_string() });
            self.bot.save();
        }
        self.bot.end(sending, message.map(|_| body));
        message.map(drop).ok_or_else(|| ApiError::new("Discord did not say which message the board is."))
    }

    async fn remove(&self, old: BoardMessage) {
        // It may already be gone, which is fine.
        let path = format!("/channels/{}/messages/{}", old.channel, old.message);
        let _ = self.bot.api(Method::DELETE, &path, None, None).await;
    }

    async fn command(&self, i: &Value) -> Result {
        if let Some(cabinets) = commands::picked_cabinets(i) {
            commands::set_cabinets(&mut self.bot.state.borrow_mut(), cabinets, now());
            self.bot.save();
        }
        let old = self.bot.board();
        // This may be another channel, or the permission was fixed, so try the banner again.
        *self.bot.banner.borrow_mut() = self.bot.banner_file.clone();
        let body = self.bot.view();
        let banner = self.bot.banner();
        let sending = self.bot.begin();
        let sent = self.bot.answer(i, &json!({ "type": 4, "data": body }), banner.as_ref().map(|b| b.as_slice())).await;
        let posted = sent.as_ref().ok().map(|sent| sent["resource"]["message"]["id"].clone());
        let posted = self.posted(sending, text(i, "channel_id"), posted.as_ref(), &body);
        sent?;
        posted?;
        if let Some(old) = old {
            self.remove(old).await;
        }
        Ok(())
    }

    /// Catches up on chat and deletions that happened while the bot was offline.
    async fn catch_up(&self) -> Result {
        let Some(board) = self.bot.board() else { return Ok(()) };
        let channel = self.bot.api(Method::GET, &format!("/channels/{}", board.channel), None, None).await?;
        if text(&channel, "last_message_id") == board.message { self.refresh().await } else { self.repost().await }
    }
}

// --- Live connection. Reconnects by itself when Wi-Fi drops or Discord asks. ---
type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn stay_connected(bot: &Rc<Bot>, gateway: &str) {
    let mut wait = 1;
    loop {
        match connect(bot, gateway, &mut wait).await {
            Some(4004) => stop("Discord did not accept the token. Copy it again from the Bot page into .env."),
            Some(code @ 4010..=4014) => stop(format!("Discord refused the connection (code {code}).")),
            _ => {}
        }
        println!("Connection lost. Trying again in {wait}s.");
        sleep(Duration::from_secs(wait)).await;
        wait = (wait * 2).min(60);
    }
}

/// Returns when the connection is over, with Discord's close code if there was one.
async fn connect(bot: &Rc<Bot>, gateway: &str, wait: &mut u64) -> Option<u16> {
    let hello_by = Instant::now() + Duration::from_secs(30);
    let (mut ws, _) = timeout_at(hello_by, connect_async(gateway)).await.ok()?.ok()?;
    let code = listen(bot, &mut ws, hello_by, wait).await.unwrap_or(None);
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
    code
}

async fn listen(bot: &Rc<Bot>, ws: &mut Socket, hello_by: Instant, wait: &mut u64) -> tungstenite::Result<Option<u16>> {
    let mut beat_at = hello_by;
    let mut beat_every = None; // known after hello
    let mut answered = true;
    let mut seq = Value::Null;
    let mut me = String::new(); // the bot's own user id
    loop {
        let message = tokio::select! {
            message = ws.next() => message,
            () = sleep_until(beat_at) => {
                let Some(every) = beat_every else { return Ok(None) }; // no hello at all
                if !answered {
                    return Ok(None);
                }
                answered = false;
                beat_at = Instant::now() + every;
                ws.send(packet(1, &seq)).await?;
                continue;
            }
        };
        let event = match message {
            Some(Ok(Message::Text(event))) => event,
            Some(Ok(Message::Close(frame))) => return Ok(frame.map(|f| f.code.into())),
            Some(Ok(_)) => continue,
            Some(Err(err)) => return Err(err),
            None => return Ok(None),
        };
        let Ok(mut event) = serde_json::from_str::<Value>(&event) else { continue };
        if !event["s"].is_null() {
            seq = event["s"].clone();
        }
        let d = event["d"].take();
        match event["op"].as_u64() {
            Some(10) => {
                let every = Duration::from_millis(d["heartbeat_interval"].as_u64().unwrap_or(41_250));
                beat_every = Some(every);
                beat_at = Instant::now() + every;
                let about = json!({ "os": env::consts::OS, "browser": "maimai-queue", "device": "maimai-queue" });
                ws.send(packet(2, &json!({ "token": bot.token, "intents": INTENTS, "properties": about }))).await?;
            }
            Some(11) => answered = true,
            Some(1) => ws.send(packet(1, &seq)).await?,
            Some(7 | 9) => return Ok(None),
            _ => match text(&event, "t") {
                "READY" => {
                    *wait = 1;
                    me = text(&d["user"], "id").to_string();
                    bot.on_ready(&d);
                }
                "INTERACTION_CREATE" => bot.on_interaction(d),
                "MESSAGE_CREATE" => {
                    if text(&d["author"], "id") != me && bot.board().is_some_and(|b| b.channel == text(&d, "channel_id")) {
                        bot.stick();
                    }
                }
                "MESSAGE_DELETE" if bot.board().is_some_and(|b| b.message == text(&d, "id")) => bot.later(Job::Repost),
                _ => {}
            },
        }
    }
}

fn packet(op: u8, d: &Value) -> Message {
    Message::text(json!({ "op": op, "d": d }).to_string())
}

// --- Starting up. ---
/// The folder with config.json, above the program or else above the current folder.
fn project_folder() -> PathBuf {
    [env::current_exe(), env::current_dir()]
        .iter()
        .flatten()
        .flat_map(|start| start.ancestors())
        .find(|folder| folder.join("config.json").is_file())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| stop("Could not find config.json. Keep the bot inside the project folder."))
}

/// Tests may use a pretend Discord, but only on this PC, so the token cannot be sent elsewhere.
fn address(variable: &str, normal: &str) -> String {
    let Some(other) = env::var_os(variable) else { return normal.to_string() };
    match Url::parse(&other.to_string_lossy()) {
        Ok(url) if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) => url.as_str().trim_end_matches('/').to_string(),
        _ => stop(format!("{variable} is only for testing and must point to 127.0.0.1 or localhost.")),
    }
}

fn read_outlet(file: &Path) -> String {
    let config = fs::read_to_string(file).unwrap_or_else(|err| stop(format!("Could not read config.json: {err}")));
    let config: Value = serde_json::from_str(&config).unwrap_or_else(|err| stop(format!("Could not read config.json: {err}")));
    config["outlet"].as_str().unwrap_or_else(|| stop("config.json needs an \"outlet\" name.")).to_string()
}

/// A file that cannot be read stops the bot, because going on would overwrite the queue in it.
fn read_state(file: &Path) -> State {
    let saved = match fs::read_to_string(file) {
        Ok(json) => serde_json::from_str(&json),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(serde_json::Error::io(err)),
    };
    saved.and_then(commands::load_state).unwrap_or_else(|err| {
        stop(format!("Could not read the saved queue in {}: {err}\nFix or remove that file, then start again.", file.display()))
    })
}

async fn run() {
    let folder = project_folder();
    // The error itself can quote the token, so it is not shown.
    if dotenvy::from_path(folder.join(".env")).is_err_and(|err| !err.not_found()) {
        eprintln!("Could not read all of .env. Check it against README.md.");
    }
    let token = env::var("DISCORD_TOKEN").unwrap_or_default().trim().to_string();
    if token.is_empty() {
        stop("No bot token yet. Put it in a file named .env, as shown in README.md.");
    }
    let api = address("MAIMAI_API", API);
    let gateway = address("MAIMAI_GATEWAY", GATEWAY);

    let data_dir = env::var_os("DATA_DIR").filter(|dir| !dir.is_empty()).map_or_else(|| folder.join("data"), PathBuf::from);
    if let Err(err) = fs::create_dir_all(&data_dir) {
        stop(format!("Could not make the folder {}: {err}", data_dir.display()));
    }
    let state_file = data_dir.join("discord.json");
    let http = Client::builder()
        .user_agent("DiscordBot (https://discord.com, 1.0)")
        .timeout(Duration::from_secs(15))
        .no_proxy()
        // Keeps the connection open while it is quiet, so a press does not wait for a new one.
        .pool_idle_timeout(None)
        .http2_keep_alive_interval(Duration::from_secs(30))
        .http2_keep_alive_while_idle(true)
        .build()
        .unwrap_or_else(|err| stop(format!("Could not start: {err}")));

    let banner_file = fs::read(folder.join("banner.gif")).ok().map(Rc::new);
    let (jobs, line) = mpsc::unbounded_channel();
    let bot = Rc::new(Bot {
        http,
        api,
        token,
        outlet: read_outlet(&folder.join("config.json")),
        state: RefCell::new(read_state(&state_file)),
        state_file,
        sticking: Cell::new(false),
        jobs,
        banner: RefCell::new(banner_file.clone()),
        banner_file,
        shown: RefCell::default(),
        sent: Cell::new(0),
        sending: Cell::new(0),
    });
    let updater = Updater { bot: bot.clone() };
    let tidy = async {
        loop {
            sleep(Duration::from_secs(60)).await;
            bot.expire();
            bot.later(Job::Refresh);
        }
    };
    tokio::join!(updater.run(line), tidy, stay_connected(&bot, &gateway));
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    LocalSet::new().run_until(run()).await;
}
