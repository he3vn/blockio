#!/usr/bin/env python3
"""
limi — a daily time budget for distracting websites on macOS.

How it works
------------
1. A root LaunchDaemon runs `limi.py daemon`. It:
   - runs a local DNS proxy on 127.0.0.1:5335 and points every active
     network service's DNS at 127.0.0.1 (so Chrome, Safari, Firefox, Edge
     and any native app all go through it),
   - counts *activity minutes* on the limited sites (one minute is counted
     once per wall-clock minute in which the site was actually contacted),
   - when the daily budget is exhausted it blocks those sites two ways:
     DNS answers NXDOMAIN *and* entries are written to /etc/hosts,
   - hard-blocked sites (slack.com, x.com, ...) are blocked around the clock,
   - DoH ("secure DNS") bootstrap domains are blocked so browsers cannot
     bypass the local resolver by encrypting their own DNS.
2. The budget resets automatically at local midnight.

Run `limi set 60` to change the daily budget (minutes). `limi status` shows
usage. `limi uninstall` removes everything.
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import json
import os
import plistlib
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

APP = "limi"
HOME = Path.home()
CONFIG_DIR = HOME / ".config" / APP
CONFIG_FILE = CONFIG_DIR / "config.json"
BLOCKED_FILE = CONFIG_DIR / "blocked.txt"

LIB_DIR = Path("/usr/local/lib/limi")
# The CLI (running as you) and the daemon (running as root) both write these,
# so they live in your own config folder, not in the root-owned library dir.
STATE_FILE = CONFIG_DIR / "state.json"
INSTALL_FILE = LIB_DIR / "install.json"
DNS_BACKUP_FILE = LIB_DIR / "dns-backup.json"
SUBS_FILE = CONFIG_DIR / "subdomains.json"
RESOLVERS_FILE = LIB_DIR / "resolvers.json"
RESOLVER_DIR = Path("/etc/resolver")
RESOLVER_CONTENT = "nameserver 127.0.0.1\nport 5335\n"
LOG_FILE = LIB_DIR / "limi.log"
LOCK_FILE = LIB_DIR / "agent.lock"

LABEL = "com.limi.agent"
PLIST_PATH = Path("/Library/LaunchDaemons") / f"{LABEL}.plist"
BIN_PATH = Path("/usr/local/bin/limi")

DNS_PORT = 5335
DNS_ADDR = "127.0.0.1"
PROXY_PORT = 5336
PAC_PORT = 5337

# Time tracking: count only while there was recent DNS activity for a
# limited/budgeted domain. This avoids charging for idle/background time while
# still accruing continuously during real use.
ACTIVE_WINDOW_SECONDS = 90      # count wall-clock for 90s after last limited-site DNS hit (strict)
TOUCH_PENALTY_SECONDS = 15      # small penalty on fresh touch (prevents undercount)
RESET_GRACE_SECONDS = 120     # after manual reset, pause counting briefly so reset sticks
TICK_SECONDS = 1                # daemon accounting resolution
MAX_TICK_DELTA = 5              # clamp sleep/wake or hang gaps

HOSTS = Path("/etc/hosts")
BEGIN_MARK = "# BEGIN limi-managed — do not edit"
END_MARK = "# END limi-managed"

UPSTREAMS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"]

# Domains that let a browser do its own encrypted DNS. Blocking their
# bootstrap names forces browsers back onto the system resolver.
DOH_DOMAINS = [
    "dns.google",
    "dns.quad9.net",
    "cloudflare-dns.com",
    "mozilla.cloudflare-dns.com",
    "doh.opera.com",
    "dns.adguard-dns.com",
    "doh.mullvad.net",
    "dns.nextdns.io",
    "dns.sb",
    "doh.dns.sb",
    "unfiltered.adguard-dns.com",
    "doh.privacywall.se",
]

MIN_FOCUS_MINUTES = 90          # focus sessions are at least 1h30

DEFAULT_ALWAYS_BLOCK = [
    # nothing is hard-blocked by default — every site below just uses your
    # daily budget. Put a domain here only if you want it blocked 24/7.
]

DEFAULT_LIMITED = [
    "slack.com",
    "x.com",
    "twitter.com",
    "reddit.com",
    "facebook.com",
    "instagram.com",
    "tiktok.com",
    "discord.com",
    "linkedin.com",
    "threads.net",
    "threads.com",
    "snapchat.com",
    "pinterest.com",
    "tumblr.com",
    "mastodon.social",
    "medium.com",
    "quora.com",
    "news.ycombinator.com",
    "steamcommunity.com",
]

# Never touched, even if a user adds them by mistake.
DEFAULT_ALLOW = [
    "youtube.com",
    "youtu.be",
    "patreon.com",
    "kick.com",
    "twitch.tv",
]

# URL path patterns blocked even when the base domain is allowed.
# Format: (host_suffix, path_prefix)
DEFAULT_BLOCKED_PATHS = [
    ("youtube.com", "/shorts"),
    ("www.youtube.com", "/shorts"),
    ("m.youtube.com", "/shorts"),
    ("youtube-nocookie.com", "/shorts"),
]


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------

def log(msg: str) -> None:
    line = f"{datetime.now().isoformat(timespec='seconds')} {msg}"
    try:
        LIB_DIR.mkdir(parents=True, exist_ok=True)
        with open(LOG_FILE, "a") as fh:
            fh.write(line + "\n")
    except Exception:
        pass


def load_blocked_paths() -> list:
    """Return list of (host_suffix, path_prefix) to block regardless of allow."""
    return list(DEFAULT_BLOCKED_PATHS)


def path_blocked(host: str, path: str, rules: list) -> bool:
    h = (host or "").lower().strip().rstrip(".")
    p = (path or "/")
    for hs, prefix in rules:
        hs = hs.lower().rstrip(".")
        if (h == hs or h.endswith("." + hs)) and p.startswith(prefix):
            return True
    return False


def default_config() -> dict:
    return {
        "budget_minutes": 60,
        "daily_enabled": True,
        "paused": False,
        "always_block": list(DEFAULT_ALWAYS_BLOCK),
        "limited": [d for d in DEFAULT_LIMITED if d not in DEFAULT_ALLOW],
        "allow": list(DEFAULT_ALLOW),
        "force_locked": False,
    }


BLOCKED_HEADER = """# limi - the sites you have blocked. Edit this file freely;
# the watchdog picks up changes within a few seconds.
#
#   [limited] allowed for your daily budget, then blocked until midnight
#   [allow]   never blocked, even if it appears in another section
#   [always]  blocked 24/7 with no budget at all (empty by default)
#
# One domain per line. Lines starting with # are comments.
"""

DEFAULT_BLOCKED_TEXT = """[always]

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
threads.com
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
"""


def load_blocked_lists() -> dict:
    """Read ~/.config/limi/blocked.txt -> {'always': [...], 'limited': [...], 'allow': [...]}"""
    lists = {"always": [], "limited": [], "allow": []}
    try:
        text = BLOCKED_FILE.read_text()
    except FileNotFoundError:
        return {"always": list(DEFAULT_ALWAYS_BLOCK),
                "limited": [d for d in DEFAULT_LIMITED if d not in DEFAULT_ALLOW],
                "allow": list(DEFAULT_ALLOW)}
    section = "limited"
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip().lower()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            name = line[1:-1].strip()
            section = name if name in lists else "limited"
            continue
        if line not in lists[section]:
            lists[section].append(line)
    return lists


def write_blocked_lists(lists: dict) -> None:
    """Write the file back in a clean, canonical format."""
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    parts = [BLOCKED_HEADER]
    for name in ("always", "limited", "allow"):
        parts.append(f"[{name}]")
        for d in lists.get(name, []):
            parts.append(d)
        parts.append("")
    BLOCKED_FILE.write_text("\n".join(parts).rstrip() + "\n")
    try:
        BLOCKED_FILE.chmod(0o644)
    except Exception:
        pass


def ensure_blocked_file() -> None:
    if not BLOCKED_FILE.exists():
        write_blocked_lists(load_blocked_lists())


def load_config() -> dict:
    cfg = default_config()
    try:
        raw = json.loads(CONFIG_FILE.read_text())
        if isinstance(raw, dict):
            for k in ("budget_minutes", "paused", "force_locked", "daily_enabled", "paused_until"):
                if k in raw:
                    cfg[k] = raw[k]
    except FileNotFoundError:
        pass
    except Exception as exc:
        log(f"config read error: {exc}")

    # The site lists live in blocked.txt (human-editable); fall back to the
    # built-in defaults when that file is not there yet.
    lists = load_blocked_lists()
    cfg["always_block"] = lists["always"]
    cfg["limited"] = lists["limited"]
    cfg["allow"] = lists["allow"]

    # the allow list always wins
    allow = set(cfg["allow"])
    cfg["limited"] = [d for d in cfg["limited"] if d not in allow]
    cfg["always_block"] = [d for d in cfg["always_block"] if d not in allow]
    return cfg


def save_config(cfg: dict) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    CONFIG_FILE.write_text(json.dumps(
        {k: cfg[k] for k in ("budget_minutes", "paused", "force_locked", "daily_enabled", "paused_until") if k in cfg},
        indent=2) + "\n")
    try:
        CONFIG_FILE.chmod(0o644)
    except Exception:
        pass


def resolver_targets(cfg: dict) -> list[str]:
    """Domains that get their own scoped resolver pointing at our proxy."""
    targets = set(cfg.get("always_block", [])) | set(cfg.get("limited", []))
    subs = load_subs()
    for target, children in subs.items():
        if target in targets:
            targets.update(children)
    return sorted(targets)


def sync_resolvers(cfg: dict) -> None:
    """Point macOS's resolver at 127.0.0.1:5335 for the domains we manage.

    macOS reads /etc/resolver/<domain> files as scoped resolvers, which apply
    to that domain *and* its subdomains. This leaves every other domain on
    the normal system DNS, so the machine keeps working if we ever stop.
    """
    try:
        RESOLVER_DIR.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        log(f"cannot create {RESOLVER_DIR}: {exc}")
        return
    wanted = resolver_targets(cfg)
    try:
        previous = json.loads(RESOLVERS_FILE.read_text())
    except Exception:
        previous = []
    for dom in previous:
        if dom in wanted:
            continue
        path = RESOLVER_DIR / dom
        try:
            if path.exists() and path.read_text() == RESOLVER_CONTENT:
                path.unlink()
        except Exception:
            pass
    for dom in wanted:
        path = RESOLVER_DIR / dom
        try:
            if not path.exists() or path.read_text() != RESOLVER_CONTENT:
                path.write_text(RESOLVER_CONTENT)
        except Exception as exc:
            log(f"cannot write resolver for {dom}: {exc}")
    try:
        RESOLVERS_FILE.write_text(json.dumps(wanted))
    except Exception:
        pass


def remove_resolvers() -> None:
    try:
        previous = json.loads(RESOLVERS_FILE.read_text())
    except Exception:
        previous = []
    for dom in previous:
        path = RESOLVER_DIR / dom
        try:
            if path.exists() and path.read_text() == RESOLVER_CONTENT:
                path.unlink()
        except Exception:
            pass
    try:
        RESOLVERS_FILE.unlink(missing_ok=True)
    except Exception:
        pass


def load_subs() -> dict:
    try:
        return json.loads(SUBS_FILE.read_text())
    except Exception:
        return {}


def save_subs(data: dict) -> None:
    try:
        LIB_DIR.mkdir(parents=True, exist_ok=True)
        tmp = SUBS_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        os.replace(tmp, SUBS_FILE)
        os.chmod(SUBS_FILE, 0o644)
    except Exception:
        pass


def matched_target(domain: str, targets: list[str]):
    """Return the target that domain matches (exact or subdomain), else None."""
    d = domain.strip().lower().rstrip(".")
    for t in targets:
        if d == t or d.endswith("." + t):
            return t
    return None


def record_subdomain(domain: str, target: str) -> None:
    """Remember a subdomain we saw, so /etc/hosts can block it too."""
    d = domain.strip().lower().rstrip(".")
    if d == target:
        return
    subs = load_subs()
    seen = subs.setdefault(target, [])
    if d not in seen:
        seen.append(d)
        if len(seen) > 300:
            del seen[:-300]
        save_subs(subs)


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except Exception:
        return {"date": today(), "minutes": [], "phase": "ok", "active_seconds_total": 0, "last_active_ts": 0}


def save_state(state: dict) -> None:
    try:
        LIB_DIR.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        os.replace(tmp, STATE_FILE)
        os.chmod(STATE_FILE, 0o644)
    except Exception as exc:
        log(f"state write error: {exc}")


def today() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def minute_bucket() -> str:
    return datetime.now().strftime("%H:%M")


def host_variants(domain: str) -> list[str]:
    d = domain.strip().lower().lstrip(".")
    if not d:
        return []
    out = [d]
    if not d.startswith("www."):
        out.append("www." + d)
    return out


def matches(domain: str, targets: list[str]) -> bool:
    d = domain.strip().lower().rstrip(".")
    for t in targets:
        if d == t or d.endswith("." + t):
            return True
    return False


# --------------------------------------------------------------------------
# DNS wire helpers
# --------------------------------------------------------------------------

def parse_question(msg: bytes):
    """Return (qname, qtype, qclass, qend_offset) or None."""
    if len(msg) < 12:
        return None
    labels = []
    i = 12
    while i < len(msg):
        length = msg[i]
        if length == 0:
            i += 1
            break
        if length & 0xC0:  # compression pointer in question -> invalid
            return None
        i += 1
        if i + length > len(msg):
            return None
        labels.append(msg[i:i + length].decode("latin-1"))
        i += length
    if i + 4 > len(msg):
        return None
    qtype, qclass = struct.unpack("!HH", msg[i:i + 4])
    qend = i + 4
    name = ".".join(labels).lower()
    return name, qtype, qclass, qend


def nxdomain_response(msg: bytes, qend: int) -> bytes:
    # the question section starts after the 12-byte header
    qname = msg[12:qend]
    # ID, flags(QR|RD|RA, rcode=3), QDCOUNT=1, AN/NS/AR = 0
    head = struct.pack("!HHHHHH", struct.unpack("!H", msg[0:2])[0], 0x8183, 1, 0, 0, 0)
    return head + qname


# --------------------------------------------------------------------------
# Path-based blocking (HTTP proxy + PAC) so we can block e.g. YouTube Shorts
# while keeping the rest of YouTube allowed. PAC sees the full URL (incl path)
# and routes matching URLs to our local blocker; everything else goes DIRECT.
# --------------------------------------------------------------------------

BLOCK_PAGE = b"""<!doctype html><html><head><meta charset='utf-8'><title>Blocked</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;background:#0b0b0b;color:#eee;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{max-width:520px;padding:28px;border:1px solid #333;border-radius:14px;background:#151515}
h1{margin:0 0 8px;font-size:22px}p{margin:0;color:#bbb;line-height:1.5}</style></head>
<body><div class="box"><h1>Blocked by limi</h1><p>This page is on your blocked list (e.g. YouTube Shorts). The rest of the site stays available.</p></div></body></html>"""

def _read_http_headers(conn: socket.socket) -> bytes:
    data = b""
    while b"\r\n\r\n" not in data and len(data) < 65536:
        chunk = conn.recv(4096)
        if not chunk:
            break
        data += chunk
    return data

def _parse_host_port(target: str, default_port: int):
    t = target.strip()
    if t.startswith("["):
        host, _, rest = t[1:].partition("]")
        if rest.startswith(":"):
            return host, int(rest[1:])
        return host, default_port
    if ":" in t:
        host, port = t.rsplit(":", 1)
        try:
            return host, int(port)
        except ValueError:
            return t, default_port
    return t, default_port

class PathBlockProxy:
    """Tiny HTTP/CONNECT proxy that blocks configured (host, path) rules."""
    def __init__(self, cfg_provider, port: int = PROXY_PORT):
        self.cfg_provider = cfg_provider
        self.port = port
        self.stop = False

    def _rules(self):
        # static for now; cheap to read
        return load_blocked_paths()

    def _should_block(self, host: str, path: str) -> bool:
        return path_blocked(host, path, self._rules())

    def serve(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((DNS_ADDR, self.port))
        srv.listen(128)
        srv.settimeout(1.0)
        while not self.stop:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()
        try:
            srv.close()
        except Exception:
            pass

    def _send_block_http(self, conn: socket.socket) -> None:
        resp = (b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=utf-8\r\n"
                b"Connection: close\r\nContent-Length: " + str(len(BLOCK_PAGE)).encode() + b"\r\n\r\n" + BLOCK_PAGE)
        try:
            conn.sendall(resp)
        except Exception:
            pass

    def _handle(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(15.0)
            data = _read_http_headers(conn)
            if not data:
                return
            head = data.split(b"\r\n\r\n", 1)[0]
            lines = head.split(b"\r\n")
            if not lines:
                return
            parts = lines[0].decode("latin-1", "ignore").split()
            if len(parts) < 2:
                return
            method = parts[0].upper()
            target = parts[1]

            if method == "CONNECT":
                host, port = _parse_host_port(target, 443)
                # PAC routes only YouTube Shorts URLs to this proxy. For those,
                # deny the tunnel so Shorts can't load. Normal YouTube goes DIRECT
                # via PAC and never reaches this code path.
                rules = self._rules()
                host_l = host.lower().rstrip('.')
                is_ruled_host = any((host_l == hs.lower().rstrip('.') or host_l.endswith('.' + hs.lower().rstrip('.'))) for hs, _ in rules)
                if is_ruled_host:
                    resp = b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\nX-Limi: blocked-shorts\r\n\r\nBlocked by limi (YouTube Shorts)\n"
                    try:
                        conn.sendall(resp)
                    except Exception:
                        pass
                    return
                self._tunnel(conn, host, port)
                return

            # Absolute-form HTTP request
            url = target
            if url.startswith("http://") or url.startswith("https://"):
                from urllib.parse import urlsplit
                u = urlsplit(url)
                host = u.hostname or ""
                path = u.path or "/"
                if u.query:
                    path = path + "?" + u.query
                port = u.port or (443 if u.scheme == "https" else 80)
            else:
                # origin-form; read Host header
                host = ""
                path = url
                for line in lines[1:]:
                    if line.lower().startswith(b"host:"):
                        host = line.split(b":", 1)[1].strip().decode("latin-1", "ignore")
                        break
                host, port = _parse_host_port(host, 80)

            if self._should_block(host, path):
                self._send_block_http(conn)
                return

            # Forward plain HTTP (rare). We don't need to support it well for youtube.
            self._forward_http(conn, data, host, port)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _tunnel(self, conn: socket.socket, host: str, port: int) -> None:
        try:
            upstream = socket.create_connection((host, port), timeout=10)
        except Exception:
            return
        try:
            conn.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            self._pipe(conn, upstream)
        finally:
            try: upstream.close()
            except Exception: pass

    def _forward_http(self, conn: socket.socket, data: bytes, host: str, port: int) -> None:
        try:
            upstream = socket.create_connection((host, port), timeout=10)
        except Exception:
            return
        try:
            upstream.sendall(data)
            self._pipe(conn, upstream)
        finally:
            try: upstream.close()
            except Exception: pass

    def _pipe(self, a: socket.socket, b: socket.socket) -> None:
        a.setblocking(False); b.setblocking(False)
        sockets = [a, b]
        import select
        while True:
            try:
                r, _, e = select.select(sockets, [], sockets, 30)
            except Exception:
                break
            if e or not r:
                break
            for s in r:
                other = b if s is a else a
                try:
                    chunk = s.recv(65536)
                except BlockingIOError:
                    continue
                except Exception:
                    return
                if not chunk:
                    return
                try:
                    other.sendall(chunk)
                except Exception:
                    return


class PacServer:
    """Serves a PAC file that routes YouTube Shorts URLs to the local blocker.

    PAC sees the full URL (including path). For matching Shorts URLs we return
    PROXY so the browser connects to our local blocker (which denies the
    CONNECT/tunnel). For all other URLs (including normal YouTube) we return
    DIRECT. This works across Safari/Chrome/Brave/Firefox when system PAC is set.
    """
    def __init__(self, port: int = PAC_PORT):
        self.port = port
        self.stop = False

    def _pac_body(self) -> bytes:
        js = r"""function FindProxyForURL(url, host) {
  var h = (host || "").toLowerCase();
  var u = (url || "");
  var path = "/";
  try {
    var m = u.match(/^[a-zA-Z]+:\/\/[^\/]+(\/[^?#]*)?/);
    if (m && m[1]) path = m[1].toLowerCase();
  } catch (e) {}
  var isYoutube = (h === "www.youtube.com" || h === "youtube.com" || h === "m.youtube.com" ||
                   h === "youtu.be" || dnsDomainIs(h, ".youtube.com"));
  if (isYoutube && (path === "/shorts" || path.indexOf("/shorts/") === 0)) {
    return "PROXY 127.0.0.1:__PROXY_PORT__";
  }
  return "DIRECT";
}
""".replace("__PROXY_PORT__", str(PROXY_PORT))
        return js.encode('utf-8')

    def serve(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((DNS_ADDR, self.port))
        srv.listen(32)
        srv.settimeout(1.0)
        while not self.stop:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()
        try:
            srv.close()
        except Exception:
            pass

    def _handle(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(5.0)
            _ = _read_http_headers(conn)
            body = self._pac_body()
            resp = (b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\n"
                    b"Cache-Control: no-store\r\nConnection: close\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
            conn.sendall(resp)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass


# --------------------------------------------------------------------------
# DNS proxy
# --------------------------------------------------------------------------

def used_minutes(state: dict) -> int:
    """Minutes used today from the precise active-seconds counter."""
    seconds = float(state.get("active_seconds_total") or 0)
    # Back-compat with older state that only had 'minutes' list.
    if seconds <= 0:
        minutes = state.get("minutes") or []
        if isinstance(minutes, list):
            seconds = float(len(minutes)) * 60.0
    return int(seconds // 60)


def pause_active(cfg: dict) -> bool:
    if cfg.get("paused"):
        until = cfg.get("paused_until")
        if until:
            try:
                if time.time() >= float(until):
                    return False
            except Exception:
                return True
        return True
    # paused_until can act as a timed pause even if paused flag is false-ish
    until = cfg.get("paused_until")
    if until:
        try:
            return time.time() < float(until)
        except Exception:
            return False
    return False


def is_locked(cfg: dict, state: dict) -> bool:
    """Are the limited sites blocked right now?

    A focus session blocks them until it runs out. Outside a focus session the
    daily budget applies (when daily mode is switched on).
    """
    if pause_active(cfg):
        return False
    if cfg.get("force_locked"):
        return True
    focus = state.get("focus") or {}
    ends = focus.get("ends")
    if ends and time.time() < float(ends):
        return True
    if not cfg.get("daily_enabled", True):
        return False
    budget = int(cfg.get("budget_minutes", 0) or 0)
    if budget > 0 and used_minutes(state) >= budget:
        return True
    return False


def focus_active(state: dict) -> bool:
    focus = state.get("focus") or {}
    ends = focus.get("ends")
    return bool(ends and time.time() < float(ends))


def focus_remaining(state: dict) -> int:
    focus = state.get("focus") or {}
    ends = focus.get("ends")
    if not ends:
        return 0
    return max(0, int((float(ends) - time.time()) // 60))


class DnsProxy:
    def __init__(self, cfg_provider, state_provider, port: int = DNS_PORT):
        self.cfg_provider = cfg_provider
        self.state_provider = state_provider
        self.port = port
        self.upstreams = self._discover_upstreams()
        self.lock = threading.Lock()
        self.stop = False

    @staticmethod
    def _discover_upstreams() -> list[str]:
        found: list[str] = []
        try:
            out = subprocess.run(
                ["scutil", "--dns"], capture_output=True, text=True, timeout=5
            ).stdout
            for m in re.finditer(r"nameserver\[0\]\s*:\s*([0-9.]+)", out):
                ip = m.group(1)
                if ip not in found and not ip.startswith("127."):
                    found.append(ip)
        except Exception:
            pass
        return found + [u for u in UPSTREAMS if u not in found]

    # -- upstream forwarding ----------------------------------------------
    def _forward_udp(self, query: bytes, _qid: int = 0) -> bytes | None:
        packed = query  # keep the client's original query ID intact
        for upstream in self.upstreams:
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                    sock.settimeout(4.0)
                    sock.sendto(packed, (upstream, 53))
                    data, _ = sock.recvfrom(65535)
                    if len(data) >= 3 and data[2] & 0x02:  # truncated -> tcp
                        return self._forward_tcp(packed, upstream)
                    return data
            except socket.timeout:
                continue
            except OSError:
                continue
        return None

    def _forward_tcp(self, packed: bytes, upstream: str) -> bytes | None:
        try:
            with socket.create_connection((upstream, 53), timeout=6.0) as sock:
                sock.sendall(struct.pack("!H", len(packed)) + packed)
                head = sock.recv(2)
                if len(head) < 2:
                    return None
                length = struct.unpack("!H", head)[0]
                buf = b""
                while len(buf) < length:
                    chunk = sock.recv(length - len(buf))
                    if not chunk:
                        break
                    buf += chunk
                return buf or None
        except OSError:
            return None

    # -- activity accounting ----------------------------------------------
    def _record_activity(self, domain: str) -> None:
        """Mark limited-site activity (strict).

        Any DNS hit for a limited domain marks activity now. The daemon accrues
        wall-clock seconds continuously while activity is recent.
        """
        with self.lock:
            state = self.state_provider()
            now = time.time()
            # honor reset grace window: don't count and don't arm the timer
            if now < float(state.get("grace_until") or 0):
                return
            state["last_active_ts"] = now
            state["last_active_domain"] = domain
            # Fresh touch gets a small penalty so quick checks don't slip under
            # the meter (but not the whole budget).
            last = float(state.get("last_touch_ts") or 0)
            if now - last > ACTIVE_WINDOW_SECONDS:
                state["active_seconds_total"] = float(state.get("active_seconds_total") or 0) + TOUCH_PENALTY_SECONDS
            state["last_touch_ts"] = now
            save_state(state)

    # -- request handling --------------------------------------------------
    def handle(self, msg: bytes) -> bytes:
        parsed = parse_question(msg)
        if not parsed:
            return msg
        qname, _qtype, _qclass, qend = parsed
        cfg = self.cfg_provider()
        always = cfg.get("always_block", [])
        limited = cfg.get("limited", [])
        allow = cfg.get("allow", [])

        # Always-blocked domains win over everything.
        target = matched_target(qname, always)
        if target:
            record_subdomain(qname, target)
            return nxdomain_response(msg, qend)

        # Limited (budgeted) domains: count activity and block when locked.
        target = matched_target(qname, limited)
        if target:
            record_subdomain(qname, target)
            state = self.state_provider()
            if is_locked(cfg, state):
                return nxdomain_response(msg, qend)
            self._record_activity(qname)
            return self._forward_udp(msg, os.getpid() & 0xFFFF) or msg

        # Harsh guard: if budget is already exhausted, also block common
        # subdomains/CDN hosts that contain a limited brand keyword. This
        # catches cases where a site moves to an unlisted subdomain.
        state = self.state_provider()
        if is_locked(cfg, state):
            for tdom in limited:
                brand = tdom.split('.')[0]
                if len(brand) >= 4 and (qname == brand or qname.startswith(brand + '.') or ('.' + brand + '.') in ('.' + qname)):
                    return nxdomain_response(msg, qend)

        # Allowed / everything else goes to upstream DNS.
        return self._forward_udp(msg, os.getpid() & 0xFFFF) or msg

    # -- servers -----------------------------------------------------------
    def serve_udp(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((DNS_ADDR, self.port))
        sock.settimeout(1.0)
        while not self.stop:
            try:
                data, addr = sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                reply = self.handle(data)
                sock.sendto(reply, addr)
            except Exception as exc:
                log(f"udp handler error: {exc}")
        try:
            sock.close()
        except Exception:
            pass

    def serve_tcp(self) -> None:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((DNS_ADDR, self.port))
        srv.listen(64)
        srv.settimeout(1.0)
        while not self.stop:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._tcp_client, args=(conn,), daemon=True).start()
        try:
            srv.close()
        except Exception:
            pass

    def _tcp_client(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(8.0)
            head = conn.recv(2)
            if len(head) < 2:
                return
            length = struct.unpack("!H", head)[0]
            buf = b""
            while len(buf) < length:
                chunk = conn.recv(length - len(buf))
                if not chunk:
                    break
                buf += chunk
            reply = self.handle(buf)
            conn.sendall(struct.pack("!H", len(reply)) + reply)
        except Exception:
            pass
        finally:
            try:
                conn.close()
            except Exception:
                pass


# --------------------------------------------------------------------------
# /etc/hosts enforcement
# --------------------------------------------------------------------------

def hosts_block_domains(cfg: dict, locked: bool) -> list[str]:
    domains: list[str] = []
    domains.extend(cfg.get("always_block", []))
    domains.extend(DOH_DOMAINS)
    if locked:
        domains.extend(cfg.get("limited", []))
    # subdomains we have actually seen get blocked at the hosts level too
    subs = load_subs()
    for target, children in subs.items():
        if target in cfg.get("always_block", []) or (
            locked and target in cfg.get("limited", [])
        ):
            domains.extend(children)
    seen, out = set(), []
    for d in domains:
        for v in host_variants(d):
            if v not in seen:
                seen.add(v)
                out.append(v)
    return out


def apply_hosts(cfg: dict, locked: bool) -> None:
    domains = hosts_block_domains(cfg, locked)
    try:
        original = HOSTS.read_text()
    except Exception:
        original = ""
    body = strip_managed_block(original)
    block = [BEGIN_MARK]
    for d in domains:
        block.append(f"0.0.0.0 {d}")
    block.append(END_MARK)
    new_text = body.rstrip("\n") + "\n\n" + "\n".join(block) + "\n"
    try:
        if new_text == original:
            return
        tmp = Path("/etc/hosts.limi.tmp")
        tmp.write_text(new_text)
        os.chmod(tmp, 0o644)
        shutil.copymode(HOSTS, tmp) if HOSTS.exists() else None
        shutil.copyfile(tmp, HOSTS)
        tmp.unlink(missing_ok=True)
        log(f"hosts updated (locked={locked}, {len(domains)} domains)")
    except Exception as exc:
        log(f"hosts update failed: {exc}")


def strip_managed_block(text: str) -> str:
    out, skip = [], False
    for line in text.splitlines():
        if line.strip() == BEGIN_MARK:
            skip = True
            continue
        if line.strip() == END_MARK:
            skip = False
            continue
        if not skip:
            out.append(line)
    return "\n".join(out)


def flush_dns_cache() -> None:
    for cmd in (["dscacheutil", "-flushcache"], ["killall", "-HUP", "mDNSResponder"]):
        try:
            subprocess.run(cmd, capture_output=True, timeout=5)
        except Exception:
            pass


# --------------------------------------------------------------------------
# network service DNS management
# --------------------------------------------------------------------------

def active_services() -> list[str]:
    try:
        out = subprocess.run(
            ["networksetup", "-listallnetworkservices"], capture_output=True, text=True, timeout=10
        ).stdout
    except Exception:
        return []
    services = []
    for line in out.splitlines()[1:]:
        line = line.strip()
        if not line or line.startswith("*"):
            continue
        services.append(line)
    return services


def set_service_dns(service: str, servers: list[str]) -> None:
    try:
        subprocess.run(
            ["networksetup", "-setdnsservers", service] + servers,
            capture_output=True, timeout=15,
        )
    except Exception as exc:
        log(f"networksetup failed for {service}: {exc}")


def get_service_dns(service: str) -> list[str]:
    try:
        out = subprocess.run(
            ["networksetup", "-getdnsservers", service], capture_output=True, text=True, timeout=10
        ).stdout
    except Exception:
        return []
    servers = []
    for line in out.splitlines():
        line = line.strip()
        if re.match(r"^[0-9.]+$", line):
            servers.append(line)
    return servers


PAC_URL = f"http://127.0.0.1:{PAC_PORT}/limi.pac"


def set_service_proxy_pac(service: str) -> None:
    try:
        subprocess.run(["networksetup", "-setautoproxyurl", service, PAC_URL], capture_output=True, timeout=15)
        subprocess.run(["networksetup", "-setautoproxystate", service, "on"], capture_output=True, timeout=15)
    except Exception as exc:
        log(f"proxy pac failed for {service}: {exc}")


def configure_pac() -> None:
    for svc in active_services():
        set_service_proxy_pac(svc)


def clear_service_proxy_pac(service: str) -> None:
    try:
        out = subprocess.run(["networksetup", "-getautoproxyurl", service], capture_output=True, text=True, timeout=10).stdout
        if PAC_URL in out or "127.0.0.1" in out and "limi.pac" in out:
            subprocess.run(["networksetup", "-setautoproxystate", service, "off"], capture_output=True, timeout=15)
            subprocess.run(["networksetup", "-setautoproxyurl", service, ""], capture_output=True, timeout=15)
    except Exception:
        pass



def backup_dns() -> None:
    """Remember the current DNS servers so uninstall can put them back."""
    backup_data = {}
    for svc in active_services():
        servers = get_service_dns(svc)
        if servers:
            backup_data[svc] = servers
    try:
        DNS_BACKUP_FILE.write_text(json.dumps(backup_data, indent=2))
    except Exception as exc:
        log(f"dns backup failed: {exc}")


def configure_dns(backup: bool = False) -> None:
    if backup:
        backup_data = {}
        for svc in active_services():
            servers = get_service_dns(svc)
            if servers:
                backup_data[svc] = servers
        try:
            DNS_BACKUP_FILE.write_text(json.dumps(backup_data, indent=2))
        except Exception as exc:
            log(f"dns backup failed: {exc}")
    for svc in active_services():
        set_service_dns(svc, [DNS_ADDR])
        set_service_proxy_pac(svc)


def restore_dns() -> None:
    try:
        backup_data = json.loads(DNS_BACKUP_FILE.read_text())
    except Exception:
        backup_data = {}
    for svc in active_services():
        servers = backup_data.get(svc) or []
        if servers:
            set_service_dns(svc, servers)
        else:
            subprocess.run(["networksetup", "-setdnsservers", svc, "empty"],
                           capture_output=True, timeout=10)


# --------------------------------------------------------------------------
# browser DoH policies (best effort lockdown)
# --------------------------------------------------------------------------

CHROME_POLICY = {
    "DnsOverHttpsMode": 1,
    # Block YouTube Shorts paths but keep YouTube itself available.
    "URLBlocklist": [
        "https://www.youtube.com/shorts",
        "https://www.youtube.com/shorts/*",
        "https://youtube.com/shorts",
        "https://youtube.com/shorts/*",
        "https://m.youtube.com/shorts",
        "https://m.youtube.com/shorts/*",
        "http://www.youtube.com/shorts/*",
        "http://youtube.com/shorts/*",
        "http://m.youtube.com/shorts/*",
    ],
    "URLAllowlist": [
        "https://www.youtube.com/",
        "https://youtube.com/",
        "https://m.youtube.com/",
        "https://youtu.be/",
        "https://music.youtube.com/",
        "https://studio.youtube.com/",
    ],
}
FIREFOX_POLICY = {
    "Preferences": {
        "network.trr.mode": 5,
        "network.trr.uri": "",
    }
}
# Firefox policies.json (Enterprise Policies) for URL blocking
FIREFOX_POLICIES = {
    "policies": {
        "WebsiteFilter": {
            "Block": [
                "*://www.youtube.com/shorts/*",
                "*://youtube.com/shorts/*",
                "*://m.youtube.com/shorts/*",
            ],
            "Exceptions": [
                "*://www.youtube.com/*",
                "*://youtube.com/*",
                "*://m.youtube.com/*",
                "*://youtu.be/*",
            ],
        },
        "DNSOverHTTPS": {"Enabled": False, "Locked": True},
    }
}


def install_browser_policies() -> list[str]:
    notes = []
    managed = Path("/Library/Managed Preferences")
    targets = {
        "com.google.Chrome.plist": CHROME_POLICY,
        "com.brave.Browser.plist": CHROME_POLICY,
        "com.microsoft.edgemac.plist": CHROME_POLICY,
        "org.mozilla.firefox.plist": FIREFOX_POLICY,
    }
    try:
        managed.mkdir(parents=True, exist_ok=True)
        for name, payload in targets.items():
            path = managed / name
            try:
                existing = {}
                if path.exists():
                    existing = plistlib.loads(path.read_bytes())
                # deep-merge Preferences for firefox
                if name == "org.mozilla.firefox.plist" and isinstance(payload.get("Preferences"), dict):
                    prefs = dict(existing.get("Preferences") or {})
                    prefs.update(payload["Preferences"])
                    existing["Preferences"] = prefs
                else:
                    existing.update(payload)
                path.write_bytes(plistlib.dumps(existing))
                notes.append(f"policy written: {name}")
            except Exception as exc:
                notes.append(f"policy failed {name}: {exc}")
    except Exception as exc:
        notes.append(f"managed prefs unavailable: {exc}")

    # Firefox distribution/policies.json (for WebsiteFilter path blocking)
    ff_paths = [
        Path("/Applications/Firefox.app/Contents/Resources/distribution/policies.json"),
        Path("/Library/Application Support/Mozilla/policies.json"),
    ]
    for p in ff_paths:
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            existing = {}
            if p.exists():
                existing = json.loads(p.read_text())
            # merge policies
            pol = existing.setdefault("policies", {})
            pol.update(FIREFOX_POLICIES.get("policies", {}))
            p.write_text(json.dumps(existing, indent=2) + "\n")
            notes.append(f"policy written: {p}")
        except Exception as exc:
            notes.append(f"policy skipped {p}: {exc}")
    return notes


# --------------------------------------------------------------------------
# daemon
# --------------------------------------------------------------------------

def acquire_lock():
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    fh = open(LOCK_FILE, "w")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        return None
    return fh


def daemon(_args=None) -> int:
    if os.geteuid() != 0:
        print("limi: the daemon must run as root (use install.sh)", file=sys.stderr)
        return 1
    lock = acquire_lock()
    if lock is None:
        return 0

    try:
        install_info = json.loads(INSTALL_FILE.read_text())
    except Exception:
        install_info = {}

    # The daemon runs as root but must use the *user's* config file.
    global CONFIG_FILE, CONFIG_DIR, BLOCKED_FILE, STATE_FILE, SUBS_FILE
    if install_info.get("config_path"):
        CONFIG_FILE = Path(install_info["config_path"])
        CONFIG_DIR = CONFIG_FILE.parent
        BLOCKED_FILE = CONFIG_DIR / "blocked.txt"
        STATE_FILE = CONFIG_DIR / "state.json"
        SUBS_FILE = CONFIG_DIR / "subdomains.json"
        ensure_blocked_file()

    proxy = DnsProxy(load_config, load_state)
    pac = PacServer()
    blocker = PathBlockProxy(load_config)

    threading.Thread(target=proxy.serve_tcp, daemon=True).start()
    threading.Thread(target=pac.serve, daemon=True).start()
    threading.Thread(target=blocker.serve, daemon=True).start()
    proxy_thread = threading.Thread(target=proxy.serve_udp, daemon=True)
    proxy_thread.start()
    time.sleep(0.5)

    def shutdown(_signum, _frame):
        proxy.stop = True
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    log("daemon started (dns + pac + path-blocker)")
    last_phase = None
    last_rules = None
    last_tick = time.time()
    while True:
        try:
            now = time.time()
            delta = max(0.0, min(now - last_tick, MAX_TICK_DELTA))
            last_tick = now

            cfg = load_config()
            state = load_state()
            # auto-clear expired timed pause
            pu = cfg.get("paused_until")
            if pu:
                try:
                    if time.time() >= float(pu):
                        cfg["paused"] = False
                        cfg["paused_until"] = None
                        save_config(cfg)
                        log("timed pause expired; limit re-activated")
                except Exception:
                    pass
            if state.get("date") != today():
                state = {"date": today(), "minutes": [], "phase": "ok", "active_seconds_total": 0, "last_active_ts": 0}
                save_state(state)
                last_phase = None
                flush_dns_cache()

            # Accrue active time only while limited-site activity is recent.
            last_active = float(state.get("last_active_ts") or 0)
            active_total = float(state.get("active_seconds_total") or 0)
            # migrate legacy minutes-only state
            if active_total <= 0 and state.get("minutes"):
                active_total = float(len(state.get("minutes") or [])) * 60.0

            grace_until = float(state.get("grace_until") or 0)
            in_grace = now < grace_until
            if (not in_grace) and last_active > 0 and (now - last_active) <= ACTIVE_WINDOW_SECONDS and not cfg.get("paused") and not cfg.get("force_locked"):
                # Harsh mode: count full wall-clock seconds while recently active on
                # any limited domain. No decay. This intentionally over-counts a bit
                # (better than under-counting) and locks fast.
                active_total += delta
            state["last_tick_ts"] = now
            # keep legacy minutes list in sync for compatibility/status
            mins = int(active_total // 60)
            legacy = state.setdefault("minutes", [])
            if len(legacy) < mins:
                # fill with synthetic markers (not used for counting anymore)
                for i in range(len(legacy), mins):
                    legacy.append(f"m{i}")
            elif len(legacy) > mins:
                state["minutes"] = legacy[:mins]
            state["active_seconds_total"] = active_total
            save_state(state)

            used = used_minutes(state)
            budget = int(cfg.get("budget_minutes", 0) or 0)

            # a finished focus session is moved out of the way
            focus = state.get("focus") or {}
            if focus.get("ends") and time.time() >= float(focus["ends"]):
                state["last_focus"] = focus
                state.pop("focus", None)
                save_state(state)
                log("focus session finished")

            locked = is_locked(cfg, state)

            phase = "locked" if locked else ("paused" if bool(cfg.get("paused")) else "ok")
            rules = hosts_block_domains(cfg, locked)
            rules_id = hashlib.sha1("\n".join(rules).encode()).hexdigest()

            try:
                hosts_now = HOSTS.read_text()
            except Exception:
                hosts_now = ""
            tampered = BEGIN_MARK not in hosts_now

            if rules_id != last_rules or tampered:
                apply_hosts(cfg, locked)
                flush_dns_cache()
                if tampered:
                    log("hosts rules were tampered with — restored")
                else:
                    log(f"hosts rules updated ({len(rules)} domains)")
                last_rules = rules_id

            if phase != last_phase:
                state["phase"] = phase
                save_state(state)
                log(f"phase -> {phase} (used {used}/{budget} min)")
                last_phase = phase

            # keep the scoped resolvers in sync with the list file
            sync_resolvers(cfg)
            # keep PAC proxy configured on network services (for Shorts blocking)
            try:
                if int(time.time()) % 30 < 2:
                    configure_pac()
            except Exception:
                pass
        except Exception as exc:
            log(f"daemon tick error: {exc}")
        time.sleep(TICK_SECONDS)
    return 0


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def parse_duration(value: str) -> int:
    v = value.strip().lower()
    if re.fullmatch(r"\d+", v):
        return int(v)
    m = re.fullmatch(r"(\d+)\s*([hm])", v)
    if m:
        n = int(m.group(1))
        return n * 60 if m.group(2) == "h" else n
    raise ValueError("use minutes (e.g. 45) or hours (e.g. 1h)")


def cmd_focus(args) -> int:
    """Start a focus session: the limited sites are blocked for that long."""
    try:
        minutes = parse_duration(args.minutes) if args.minutes else MIN_FOCUS_MINUTES
    except ValueError as exc:
        print(f"limi: {exc}")
        return 2
    if minutes < MIN_FOCUS_MINUTES:
        print(f"limi: focus sessions are at least {MIN_FOCUS_MINUTES} minutes (1h30).")
        print(f"limi: for a daily budget instead use:  limit daily {minutes}")
        return 2
    state = load_state()
    now = time.time()
    state["focus"] = {
        "minutes": minutes,
        "started": now,
        "ends": now + minutes * 60,
    }
    save_state(state)
    end = datetime.fromtimestamp(now + minutes * 60).strftime("%H:%M")
    print(f"limi: focus session started - blocked for {minutes} min (until {end})")
    print("limi: the sites open again automatically when it ends. Stop early with: limit stop")
    return 0


def cmd_daily(args) -> int:
    """Set (or show) the daily budget: N minutes a day, then blocked to midnight."""
    cfg = load_config()
    if not args.minutes:
        state = load_state()
        used = len(state.get("minutes", []))
        print(f"  daily budget : {cfg.get('budget_minutes', 0)} min")
        print(f"  used today   : {used} min")
        print(f"  daily mode   : {'on' if cfg.get('daily_enabled', True) else 'off'}")
        return 0
    try:
        minutes = parse_duration(args.minutes)
    except ValueError as exc:
        print(f"limi: {exc}")
        return 2
    cfg["budget_minutes"] = minutes
    cfg["daily_enabled"] = True
    save_config(cfg)
    print(f"limi: daily budget set to {minutes} minutes ({minutes/60:.1f} h)")
    print("limi: once used up, the sites stay blocked until midnight.")
    return 0


def cmd_stop(_args) -> int:
    """Cancel a running focus session."""
    state = load_state()
    if state.get("focus"):
        state["last_focus"] = state["focus"]
        state.pop("focus", None)
        save_state(state)
        print("limi: focus session cancelled - the sites are available again")
    else:
        print("limi: no focus session running")
    return 0


def cmd_dailyoff(args) -> int:
    cfg = load_config()
    if args.on:
        cfg["daily_enabled"] = True
        print("limi: daily mode on")
    else:
        cfg["daily_enabled"] = False
        print("limi: daily mode off (focus sessions still work)")
    save_config(cfg)
    return 0


def cmd_status(_args) -> int:
    cfg = load_config()
    state = load_state()
    if state.get("date") != today():
        state = {"date": today(), "minutes": [], "active_seconds_total": 0}
    total_seconds = int(float(state.get("active_seconds_total") or (len(state.get("minutes") or []) * 60)))
    used = total_seconds // 60
    rem_sec = total_seconds % 60
    budget = int(cfg.get("budget_minutes", 0) or 0)
    locked = is_locked(cfg, state)
    last_active = float(state.get("last_active_ts") or 0)
    active_now = last_active > 0 and (time.time() - last_active) <= ACTIVE_WINDOW_SECONDS

    if focus_active(state):
        left = focus_remaining(state)
        total = (state.get("focus") or {}).get("minutes", 0)
        ends = datetime.fromtimestamp((state.get("focus") or {})["ends"]).strftime("%H:%M")
        print("  mode         : FOCUS SESSION")
        print(f"  session      : {total} min, {left} min left (ends {ends})")
        print("  state        : sites BLOCKED until the session ends")
    else:
        print("  mode         : daily budget")
        print(f"  daily budget : {budget} min ({'on' if cfg.get('daily_enabled', True) else 'off'})")
        print(f"  used today   : {used}m {rem_sec:02d}s ({total_seconds}s)")
        if budget > 0 and cfg.get("daily_enabled", True):
            left_total = max(0, budget * 60 - total_seconds)
            print(f"  remaining    : {left_total // 60}m {left_total % 60:02d}s")
        print(f"  state        : {'LOCKED' if locked else 'open'}")
        print(f"  tracking     : {'active now' if active_now else 'idle (not counting)'}")

    if pause_active(cfg):
        until = cfg.get("paused_until")
        if until:
            try:
                when = datetime.fromtimestamp(float(until)).strftime("%Y-%m-%d %H:%M:%S")
                print(f"  paused       : yes (until {when})")
            except Exception:
                print("  paused       : yes")
        else:
            print("  paused       : yes")
    if cfg.get("force_locked"):
        print("  forced lock  : yes")
    print(f"  always block : {', '.join(cfg['always_block']) or '-'}")
    print(f"  limited      : {len(cfg['limited'])} sites")
    print(f"  never blocked: {', '.join(cfg['allow']) or '-'}")
    return 0


def _edit_lists(section: str, domains: list[str], remove: bool = False) -> int:
    lists = load_blocked_lists()
    for raw in domains:
        d = raw.strip().lower().lstrip(".")
        if not d:
            continue
        if remove:
            for name in lists:
                lists[name] = [x for x in lists[name] if x != d]
            print(f"limi: removed {d}")
        else:
            for name in lists:
                if name != section:
                    lists[name] = [x for x in lists[name] if x != d]
            if d not in lists[section]:
                lists[section].append(d)
            print(f"limi: {d} -> {section}")
    write_blocked_lists(lists)
    return 0


def cmd_block(args) -> int:
    return _edit_lists("limited", args.domain)


def cmd_unblock(args) -> int:
    return _edit_lists("limited", args.domain, remove=True)


def cmd_allow(args) -> int:
    return _edit_lists("allow", args.domain)


def cmd_always(args) -> int:
    return _edit_lists("always", args.domain)


def cmd_pause(_args) -> int:
    cfg = load_config()
    cfg["paused"] = True
    cfg["paused_until"] = None
    save_config(cfg)
    print("limi: paused")
    return 0


def cmd_resume(_args) -> int:
    cfg = load_config()
    cfg["paused"] = False
    cfg["paused_until"] = None
    save_config(cfg)
    print("limi: resumed")
    return 0


def cmd_lock(_args) -> int:
    cfg = load_config()
    cfg["force_locked"] = True
    save_config(cfg)
    print("limi: locked now (until 'limi unlock' or midnight)")
    return 0


def cmd_unlock(_args) -> int:
    cfg = load_config()
    cfg["force_locked"] = False
    save_config(cfg)
    print("limi: unlocked")
    return 0


NO_RESET_LOCK = LIB_DIR / "no-reset.lock"


def cmd_reset(_args) -> int:
    # Hard lock: user requested no resets.
    try:
        lock = json.loads(NO_RESET_LOCK.read_text()) if NO_RESET_LOCK.exists() else None
    except Exception:
        lock = {"locked": True} if NO_RESET_LOCK.exists() else None
    if lock:
        until = lock.get("until")
        msg = "limi: reset is locked by owner request."
        if until:
            msg += f" (locked until {until})"
        print(msg)
        return 1
    state = load_state()
    # grace period prevents an immediate re-touch from instantly re-locking
    state = {
        "date": today(),
        "minutes": [],
        "phase": "ok",
        "active_seconds_total": 0,
        "last_active_ts": 0,
        "last_touch_ts": 0,
        "grace_until": time.time() + RESET_GRACE_SECONDS,
    }
    save_state(state)
    flush_dns_cache()
    print("limi: today's usage counter reset")
    return 0


def cmd_list(_args) -> int:
    lists = load_blocked_lists()
    print(f"list file: {BLOCKED_FILE}")
    for name, title in (
        ("always", "blocked 24/7"),
        ("limited", "uses your daily budget, then blocked"),
        ("allow", "never blocked"),
    ):
        print(f"\n{title}:")
        for d in lists[name]:
            print(f"  - {d}")
    return 0


def cmd_edit(_args) -> int:
    ensure_blocked_file()
    editor = os.environ.get("EDITOR") or os.environ.get("VISUAL")
    if editor:
        subprocess.run([editor, str(BLOCKED_FILE)])
    else:
        subprocess.run(["open", "-e", str(BLOCKED_FILE)])
    print("limi: saved — the watchdog applies changes within a few seconds")
    return 0


def cmd_uninstall(_args) -> int:
    if os.geteuid() != 0:
        print("limi: uninstall needs root — run: sudo limi uninstall", file=sys.stderr)
        return 1
    subprocess.run(["launchctl", "bootout", f"system/{LABEL}"], capture_output=True)
    try:
        PLIST_PATH.unlink(missing_ok=True)
    except Exception:
        pass
    remove_resolvers()
    restore_dns()
    try:
        original = HOSTS.read_text()
        HOSTS.write_text(strip_managed_block(original).rstrip("\n") + "\n")
    except Exception:
        pass
    flush_dns_cache()
    shutil.rmtree(LIB_DIR, ignore_errors=True)
    BIN_PATH.unlink(missing_ok=True)
    for name, keys in (
        ("com.google.Chrome.plist", ("DnsOverHttpsMode",)),
        ("com.microsoft.edgemac.plist", ("DnsOverHttpsMode",)),
        ("org.mozilla.firefox.plist", ("Preferences",)),
    ):
        p = Path("/Library/Managed Preferences") / name
        try:
            if not p.exists():
                continue
            data = plistlib.loads(p.read_bytes())
            for k in keys:
                if k == "Preferences" and isinstance(data.get("Preferences"), dict):
                    data["Preferences"].pop("network.trr.mode", None)
                    data["Preferences"].pop("network.trr.uri", None)
                    if not data["Preferences"]:
                        data.pop("Preferences")
                else:
                    data.pop(k, None)
            if data:
                p.write_bytes(plistlib.dumps(data))
            else:
                p.unlink()
        except Exception:
            pass
    print("limi: uninstalled. DNS and hosts restored.")
    print("limi: your config remains in " + str(CONFIG_FILE) + " (delete it to fully wipe).")
    return 0


def cmd_install(_args) -> int:
    print("limi: use ./install.sh (it needs sudo for launchd, /etc/hosts and DNS).")
    return 2


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="limi", description="Daily website limit for macOS")
    sub = p.add_subparsers(dest="cmd")

    s = sub.add_parser("focus", help="start a focus session (sites blocked for N minutes, min 90)")
    s.add_argument("minutes", nargs="?")
    s.set_defaults(func=cmd_focus)

    s = sub.add_parser("daily", help="set or show the daily budget (minutes a day)")
    s.add_argument("minutes", nargs="?")
    s.set_defaults(func=cmd_daily)

    s = sub.add_parser("stop", help="cancel the running focus session")
    s.set_defaults(func=cmd_stop)

    s = sub.add_parser("dailyoff", help="turn the daily budget mode on or off")
    s.add_argument("--on", action="store_true")
    s.set_defaults(func=cmd_dailyoff)

    s = sub.add_parser("set", help="alias for 'daily' (set the daily budget)")
    s.add_argument("value")
    s.set_defaults(func=lambda a: cmd_daily(argparse.Namespace(minutes=a.value)))

    s = sub.add_parser("status", help="show today's usage")
    s.set_defaults(func=cmd_status)

    s = sub.add_parser("block", help="add a site to the time-limited list")
    s.add_argument("domain", nargs="+")
    s.set_defaults(func=cmd_block)

    s = sub.add_parser("unblock", help="remove a site from the time-limited list")
    s.add_argument("domain", nargs="+")
    s.set_defaults(func=cmd_unblock)

    s = sub.add_parser("allow", help="never block these sites")
    s.add_argument("domain", nargs="+")
    s.set_defaults(func=cmd_allow)

    s = sub.add_parser("always", help="block a site 24/7")
    s.add_argument("domain", nargs="+")
    s.set_defaults(func=cmd_always)

    s = sub.add_parser("edit", help="open the blocked-sites file in an editor")
    s.set_defaults(func=cmd_edit)

    s = sub.add_parser("list", help="show the lists")
    s.set_defaults(func=cmd_list)

    s = sub.add_parser("pause", help="pause the limit")
    s.set_defaults(func=cmd_pause)

    s = sub.add_parser("resume", help="resume the limit")
    s.set_defaults(func=cmd_resume)

    s = sub.add_parser("lock", help="block the limited sites right now")
    s.set_defaults(func=cmd_lock)

    s = sub.add_parser("unlock", help="release the locked state early")
    s.set_defaults(func=cmd_unlock)

    s = sub.add_parser("reset", help="reset today's usage counter")
    s.set_defaults(func=cmd_reset)

    s = sub.add_parser("install", help="install the agent (use ./install.sh)")
    s.set_defaults(func=cmd_install)

    s = sub.add_parser("uninstall", help="remove everything")
    s.set_defaults(func=cmd_uninstall)

    s = sub.add_parser("daemon", help=argparse.SUPPRESS)
    s.set_defaults(func=daemon)

    return p


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    # "limit 90" == "limi focus 90" (a focus session, min 90 minutes)
    if argv and re.fullmatch(r"\d+(\.\d+)?\s*[hm]?", argv[0].strip().lower()):
        argv = ["focus"] + argv
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        args = parser.parse_args(["status"])
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
