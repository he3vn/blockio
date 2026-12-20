# limi — a daily limit for distracting websites (macOS)

One command:

```bash
limit 90          # focus session: those sites are blocked for 90 minutes
limit daily 60    # daily budget: 60 minutes a day, then blocked till midnight
limit             # what is going on right now
```

Every blocked site — Slack, X, Reddit and the rest — uses your daily budget and
is locked until midnight once it runs out. Nothing is hard-blocked by default.
YouTube, Patreon, Kick and Twitch are never blocked.

## Install (once)

```bash
bash ~/Downloads/limit/install.sh      # asks for your macOS password
```

That puts a `limit` command in your PATH and starts a root watchdog
(`com.limi.agent`) that:

- runs a local DNS proxy on `127.0.0.1:5335` and gives macOS a scoped
  resolver for each limited domain (`/etc/resolver/<domain>`), so **all**
  browsers and native apps are covered while every other site keeps using your
  normal DNS (nothing is hijacked, so the machine never breaks if limi stops);
- counts the minutes you actually spend on the limited sites (idle tabs don't
  burn budget);
- blocks the limited sites twice over once the budget is gone — DNS answers
  NXDOMAIN **and** the rules are written into `/etc/hosts`;
- blocks subdomains too (`old.reddit.com`, `api.slack.com`, `www.x.com`, …) —
  the resolver matches on the domain suffix, and any subdomain it sees is
  remembered and added to the `/etc/hosts` rules as well;
- turns off Chrome/Edge/Firefox "secure DNS" and blocks the DoH bootstrap
  domains, so a browser can't encrypt its own DNS and slip past the limit;
- restores the `/etc/hosts` rules and the DNS settings if someone edits them.

The budget resets automatically at midnight.

## The blocked-site file

Everything lives in one plain-text file you can read and edit:

```
~/.config/limi/blocked.txt
```

```
[always]

[limited]
slack.com
x.com
twitter.com
reddit.com
facebook.com
instagram.com
tiktok.com
discord.com
linkedin.com
threads.net
snapchat.com
pinterest.com
tumblr.com
mastodon.social
medium.com
quora.com
news.ycombinator.com
steamcommunity.com

[allow]
youtube.com
youtu.be
patreon.com
kick.com
twitch.tv
```

- `[limited]` — allowed for your daily budget, then blocked until midnight.
  This is where every site you want to limit belongs.
- `[allow]` — never blocked, even if it appears in another section.
- `[always]` — blocked 24/7 with no budget at all. Empty by default; only use
  it for something you never want to open.

Save the file and the watchdog picks it up within a few seconds. To edit it in
a GUI: `limit edit`.

## Two modes

**Focus session** — `limit 90` (or `limit 1h30`). The limited sites are blocked
straight away and open up again by themselves when the session runs out.
Minimum 90 minutes.

**Daily budget** — `limit daily 60`. You get 60 minutes a day on the limited
sites; once used up they stay blocked until midnight.

Both can be switched on at the same time: a focus session blocks everything
while it runs, and the daily budget takes over again afterwards.

## All commands

| command | what it does |
| --- | --- |
| `limit 90` | start a focus session (min 90 min) — sites blocked, then free |
| `limit daily 60` | set the daily budget (minutes; `1h`, `30m` also work) |
| `limit stop` | cancel the running focus session right now |
| `limit dailyoff` | turn the daily budget mode off / on |
| `limit focus 90` | same as `limit 90` |
| `limit` | today's usage, budget left, lock state |
| `limit list` | show the blocked-site file and where it lives |
| `limit edit` | open the blocked-site file in an editor |
| `limit block site.com` | add a site to the time-limited list |
| `limit always site.com` | block a site 24/7 |
| `limit unblock site.com` | remove it from the list |
| `limit allow site.com` | never block it |
| `limit pause` / `limit resume` | suspend / restore the limit |
| `limit lock` / `limit unlock` | block (or release) the limited sites now |
| `limit reset` | zero today's counter |
| `sudo limi uninstall` | remove everything, restore DNS and hosts |

## How the time is counted

Counting happens at the DNS layer, so it works no matter which browser or app
you use. A minute is counted once per wall-clock minute in which a limited site
is actually contacted. An open but untouched tab doesn't burn budget, and
background apps talking to CDNs don't either.

## Files

| path | purpose |
| --- | --- |
| `~/.config/limi/blocked.txt` | **your** list of blocked sites |
| `~/.config/limi/config.json` | budget and pause flag |
| `/usr/local/lib/limi/limi.py` | the daemon + CLI |
| `/usr/local/lib/limi/state.json` | today's usage counter |
| `/usr/local/lib/limi/subdomains.json` | subdomains the watchdog has learned |
| `/usr/local/lib/limi/limi.log` | watchdog log |
| `/etc/resolver/<domain>` | scoped resolver that routes a domain to limi |
| `/usr/local/lib/limi/dns-backup.json` | your original DNS servers |
| `/usr/local/lib/limi/resolvers.json` | the domains limi manages |
| `/Library/LaunchDaemons/com.limi.agent.plist` | launchd job that keeps it alive |

## Limits

- Covers browsers and apps that use the system DNS resolver. It can't stop a VPN
  client, a hand-made DoH profile in Chrome, or someone who disables the
  launchd job (the watchdog restores the `/etc/hosts` rules within seconds, but
  it can't fight a determined user).
- `sudo limi uninstall` restores your original DNS servers and strips the limi
  block from `/etc/hosts`. Your `~/.config/limi` files stay; delete them by
  hand to wipe everything.
