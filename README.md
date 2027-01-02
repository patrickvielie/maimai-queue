# maimai queue

A Discord bot that runs a live queue for one or two maimai cabinets. Needs Node.js 22 or newer, nothing to install.

The website version, for one cabinet, is in [maimai-queue-website](https://github.com/patrickvielie/maimai-queue-website).

- `npm run bot` starts the bot
- `npm test` checks the queue rules

`/queue` has a choice called `queues`: one queue, or one for each of two cabinets. With two, players stay in the one they
joined unless someone moves them. Going back to one puts the players of Cabinet 2 at the bottom of the queue.
Rename the cabinets at the top of `commands.js`. Set the outlet name in `config.json`, then restart.
The queue is saved in `data/discord.json`, and clears itself after 6 hours without activity.

## Rules

- Done sends the players to the bottom of the list. They stay in rotation until they are removed.
- A solo pairs with the next solo in line. A duo takes both sides.
- When a turn is called, anyone can start it, or skip a player who has not shown up.
- A skipped player drops back one turn. The third skip removes them.

## Setup

1. Open https://discord.com/developers/applications, press New Application and name it.
2. On the Bot page, press Reset Token and copy the token. It works like a password: never share it.
3. Copy `.env.example` to `.env` and paste the token after `DISCORD_TOKEN=`.
4. Run `npm run bot`, open the invite link it prints and add the bot to your server.
5. Type `/queue` in the channel where the board should live. Do the same in another channel to move it there.

The bot is online only while `npm run bot` is running.

After that, everything is a button on the board:

| Button | What it does |
| --- | --- |
| Add | Under each cabinet. Opens a popup for a player name, and a partner name for a duo. A single player can choose to play alone while fewer than 3 pairs are waiting. |
| Remove | Lists everyone in the queue. Tick one or more, then press the red Remove button, or Cancel. A duo partner stays in. |
| Start, Done | Starts or ends the turn. Done sends the players to the bottom of the list. |
| Fill spot | Shown when one player is up with an empty side and only pairs are waiting. Pick who joins them, or let the next turn go first. |
| Move | Only with two cabinets. Moves one waiting player to the bottom of the other cabinet's queue. A duo partner stays. |
| Skip | Skips the player who is up in that cabinet. With two players up, it asks which one, or both. A duo partner who is not skipped stays up. Skipped players drop back one turn and come up again by themselves. The third skip removes them. |
| Go solo | Gives a single player their next turn alone. Only while fewer than 3 pairs are waiting. Pick them again to undo it. |

Buttons are not tied to a Discord account: one person can add any number of players, and anyone in
the channel can press every button. The board moves back to the bottom of the channel after chat.

The moving strip on top is `banner.gif`, drawn by `node make-banner.js` (size and number of notes are at the top of that file).
Swap the file for another GIF, or delete it for no banner, then restart the
bot and type `/queue` to post a new board.

## Rust version of the bot

`rust/` holds the same bot written in Rust. It reads the same `.env`, `config.json`, `banner.gif` and saved queue, so
you can switch between the two. Only ever run one of them at a time.

```
cd rust
cargo build --release
target\release\maimai-queue.exe
```

After a change, stop the bot and build again. `cargo test` checks the rules. To compare it with the JavaScript version:

```
cargo build --example replay --bin maimai-queue
node tests/parity.mjs        # the same random presses in both
node tests/fake-discord.mjs  # the whole bot against a pretend Discord
```

`.cargo/config.toml` lets it build without Visual Studio. That also needs `dlltool.exe` on the PATH: run
`rustup component add llvm-tools` and copy its `llvm-ar.exe` to `%USERPROFILE%\.cargo\bin\dlltool.exe`.

### Running it on an online server

GitHub builds and tests a Linux version after every push that changes the bot, and puts `maimai-queue-server.zip` under
Releases. Unpack it on the server, set `DISCORD_TOKEN` as a secret environment variable, and start it with:

```
chmod +x maimai-queue && exec ./maimai-queue
```
