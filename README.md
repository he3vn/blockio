<div align="center">

[![version](https://img.shields.io/github/v/release/he3vn/blockio?style=for-the-badge&color=7c3aed)](https://github.com/he3vn/blockio/releases)
[![downloads](https://img.shields.io/badge/downloads-205-blue?style=for-the-badge)](https://github.com/he3vn/blockio/releases)
[![stars](https://img.shields.io/badge/stars-1-yellow?style=for-the-badge&logo=github)](https://github.com/he3vn/blockio)
[![platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-2563eb?style=for-the-badge)](install.js)
[![license](https://img.shields.io/badge/license-MIT-16a34a?style=for-the-badge)](LICENSE)
[![CI](https://github.com/he3vn/blockio/actions/workflows/ci.yml/badge.svg)](https://github.com/he3vn/blockio/actions/workflows/ci.yml)

# blockio

**A tiny terminal blocker for doomscrollers.**

You open X “for a second” and lose 40 minutes. blockio puts those sites on a leash: a daily budget, a focus sprint, or one-off blocks — all from the terminal.

[Install](#install) · [Commands](#commands) · [macOS limit](#macos-limit)

</div>

---

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -o blockio-install.js && sudo node blockio-install.js
```

Windows, from an elevated terminal:

```powershell
irm https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -OutFile blockio-install.js; node .\blockio-install.js
```

It installs the command, starts one watchdog, and prints a short help screen. Runtime code stays root-owned; your config stays yours.

## INSPIRATION
The site was heavily copied/designed from https://booleansequence.niceunderground.xyz/ and I attribute full credit for their works even though not the main problem.


## Commands

| Command | Use |
| --- | --- |
| `blockio` | Short help |
| `blockio budget 3m` | 3 minutes a day, then blocked till midnight |
| `blockio focus 1h30m` | Lock the list for a focus sprint |
| `blockio add reddit.com` | Add a site to the list |

Small extras: `status` (`--json` for scripts), `list`, `allow`, `always`, `remove`, `pause`, `resume`, `off`.

Durations: `30s`, `3m`, `1h`, `1h30m`, `10hrs`. Bare numbers mean minutes.

## Screenshots

![blockio screenshot 1](screenshots/SCR-20261222-mfks.png)
![blockio screenshot 2](screenshots/SCR-20261222-mflj.png)
![blockio screenshot 3](screenshots/SCR-20261222-mjnx.png)

## What gets blocked

Kick, Twitch, Rumble, Slack, YouTube and Patreon stay open. YouTube Shorts gets blocked. X, Meta, TikTok, Reddit, Discord and the rest of your old `limit` list stay on the budget.

Tweak any of it with `add`, `allow`, `always` or `remove`.

## How it works

- One marked section in your hosts file. Your existing `limi` rules are left alone.
- One service-managed watchdog handles budget, focus and pause timers.
- Browser policies handle Shorts on Chrome, Brave, Edge and Firefox.

Config: `~/.config/blockio/` on macOS/Linux, `%APPDATA%\blockio\` on Windows.

Uninstall:

```sh
curl -fsSL https://raw.githubusercontent.com/he3vn/blockio/v0.1.1/install.js -o blockio-install.js && sudo node blockio-install.js --uninstall
```

It stops the watchdog, restores browser policies and removes the runtime. Config is kept.

## macOS limit

The original macOS-only `limi` tool is still bundled in [`vendor/limi`](vendor/limi). It has the root daemon, DNS proxy, learned subdomains and stricter per-site tracking. Nothing from that work was lost.

```sh
cd vendor/limi
sudo ./install.sh
```

It uses `~/.config/limi/`, separate from blockio.

## Dev

```sh
npm test
```

Node 18+ and Python 3 for the bundled `limi` tests.

## AI Usage

i searched the site and operated the design but it was fully used for developpment of the app i hope it still usable

## License

MIT. Made for Hack Club.
