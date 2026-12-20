<div align="center">

[![version](https://img.shields.io/github/v/release/he3vn/blockio?style=for-the-badge&color=7c3aed)](https://github.com/he3vn/blockio/releases)
[![platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-2563eb?style=for-the-badge)](install.js)
[![license](https://img.shields.io/badge/license-MIT-16a34a?style=for-the-badge)](LICENSE)
[![CI](https://github.com/he3vn/blockio/actions/workflows/ci.yml/badge.svg)](https://github.com/he3vn/blockio/actions/workflows/ci.yml)
[![stars](https://img.shields.io/github/stars/he3vn/blockio?style=for-the-badge&logo=github)](https://github.com/he3vn/blockio)

# blockio

**A tiny cross-platform website blocker that lives in your terminal.**

Set a daily budget. Lock in a focus session. Add a site in one line.
No dashboard, no account, no AI-generated assets — just a small tool that keeps its promises.

[Quick start](#quick-start) · [Commands](#commands) · [How it works](#how-it-works) · [macOS `limit` bundle](#macos-limit-bundle)

</div>

---

## Quick start

### One line

```sh
curl -fsSL https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -o blockio-install.js && sudo node blockio-install.js
```

The pinned installer installs the `blockio` command, starts one service-managed watchdog, and prints a short help screen.
Admin rights are used once to set up the watchdog and browser policies. Runtime code is installed root-owned; your config stays user-owned. On Windows, open an elevated terminal and run:

```powershell
irm https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -OutFile blockio-install.js; node .\blockio-install.js
```

### From a clone

```sh
git clone https://github.com/he3vn/blockio.git
cd blockio
node install.js
```

That's it. Run `blockio` with no arguments any time to see the compact help.

## Commands

The everyday set is deliberately small:

| Command | What it does | Example |
| --- | --- | --- |
| `blockio` | Show concise help | `blockio` |
| `blockio budget <time>` | Allow your list for a daily window, then block until midnight | `blockio budget 3m` |
| `blockio focus <time>` | Block the whole list right now for a duration | `blockio focus 1h30m` |
| `blockio add <site...>` | Add sites to the block list | `blockio add reddit.com x.com` |

A few extras are there when you need them:

| Command | What it does |
| --- | --- |
| `blockio status` | Show mode, state and time left |
| `blockio list` | Show blocked / always / allowed sites |
| `blockio allow <site...>` | Never block these sites |
| `blockio always <site...>` | Block these 24/7 |
| `blockio remove <site...>` | Remove a site from every list |
| `blockio pause [time]` | Pause blocking (default `10m`) |
| `blockio resume` | Resume immediately |
| `blockio off` | Turn blocking off |
| `blockio policy` | Reinstall browser Shorts policies |

Durations look like `30s`, `3m`, `1h`, `1h30m`, or `10hrs`. A bare number means minutes.

## Your rules, carried over

The default lists come straight from the existing `limit` setup:

- **Allowed:** Kick, Twitch, Rumble, Slack, YouTube, Patreon.
- **Budgeted / focus-blocked:** X, Meta, TikTok, Snapchat, Reddit and forums, Discord, dating sites, Roblox/Steam Community, Telegram, WhatsApp, and the rest of the familiar list.
- **YouTube Shorts:** blocked by browser policy on Chrome, Brave, Edge and Firefox, while normal YouTube stays available.

Edit them from the terminal with `add`, `allow`, `always` and `remove`, or edit the config file directly. Changes are picked up on the next watchdog tick.

## How it works

`blockio` writes one clearly marked section into your hosts file and keeps a watchdog running on every login:

```text
# BEGIN blockio-managed — do not edit
0.0.0.0 x.com
0.0.0.0 www.x.com
# END blockio-managed
```

- **budget** is a simple daily window: your list stays open for the time you set, then closes until midnight.
- **focus** closes the list immediately and reopens it when the timer ends.
- **pause** and **resume** are escape hatches for the real world.
- Browser policies handle URL-path blocking (like `/shorts`) that a hosts file can't see.

Config lives at:

- macOS/Linux: `~/.config/blockio/`
- Windows: `%APPDATA%\blockio\`

No telemetry. No remote service. No generated art — the badges are plain shields.io images and the interface is terminal text.

To remove it:

```sh
curl -fsSL https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -o blockio-install.js && sudo node blockio-install.js --uninstall
```

Uninstall stops the single watchdog, restores browser policies to exactly what was there before, cleans the hosts block and removes the root-owned runtime. Config is kept.

## macOS `limit` bundle

The original macOS-only tool is kept intact in [`vendor/limi`](vendor/limi). It is the stricter sibling: a root LaunchDaemon, DNS proxy, scoped resolvers, learned subdomains, PAC proxy and the same browser policies. Nothing from the `limi` work was dropped.

If you want that deeper per-site active-time accounting on macOS, install it separately:

```sh
cd vendor/limi
sudo ./install.sh
```

It uses its own config under `~/.config/limi/` and does not touch `blockio` settings.

## Development

```sh
npm test
```

The suite covers duration parsing, domain normalization, hosts rendering, policy backup/restore, mode transitions and a sandboxed full installer run that never touches your real system. Node 18+ is required.

## License

MIT — see [LICENSE](LICENSE). Made for Hack Club.
