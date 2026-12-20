#!/usr/bin/env python3
"""Local test harness for limi (no root, no system changes)."""
import argparse, json, os, socket, struct, sys, tempfile, threading, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import limi

tmp = Path(tempfile.mkdtemp())
limi.CONFIG_DIR = tmp / "cfg"
limi.CONFIG_FILE = limi.CONFIG_DIR / "config.json"
limi.BLOCKED_FILE = limi.CONFIG_DIR / "blocked.txt"
limi.LIB_DIR = tmp / "lib"
limi.STATE_FILE = limi.LIB_DIR / "state.json"
limi.SUBS_FILE = limi.LIB_DIR / "subdomains.json"
limi.LOG_FILE = limi.LIB_DIR / "limi.log"

limi.write_blocked_lists({
    "always": ["slack.com", "x.com"],
    "limited": ["reddit.com", "news.example.com"],
    "allow": ["youtube.com", "patreon.com", "kick.com", "twitch.tv"],
})
limi.save_config({"budget_minutes": 2, "paused": False, "force_locked": False})

PORT = 15353


def query(name, port=PORT):
    qname = b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\x00"
    msg = struct.pack("!HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0) + qname + struct.pack("!HH", 1, 1)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(6)
    s.sendto(msg, ("127.0.0.1", port))
    data, _ = s.recvfrom(65535)
    s.close()
    return data, data[3] & 0x0F


proxy = limi.DnsProxy(limi.load_config, limi.load_state, port=PORT)
threading.Thread(target=proxy.serve_udp, daemon=True).start()
time.sleep(0.4)

fails = []


def check(label, cond, extra=""):
    print(("PASS  " if cond else "FAIL  ") + label + (f"  {extra}" if extra else ""))
    if not cond:
        fails.append(label)


# 1. blocked.txt is the source of truth
lists = limi.load_blocked_lists()
check("blocked.txt parsed", lists["always"] == ["slack.com", "x.com"]
      and lists["limited"] == ["reddit.com", "news.example.com"]
      and "youtube.com" in lists["allow"], str(lists))

# 2. always-blocked site -> NXDOMAIN
data, rcode = query("slack.com")
check("always-blocked slack.com returns NXDOMAIN", rcode == 3, f"rcode={rcode}")

# 3. allowed site forwards
data, rcode = query("youtube.com")
check("allowed youtube.com is forwarded", rcode != 3, f"rcode={rcode}")

# 4. limited site under budget -> forwarded + counted
data, rcode = query("reddit.com")
check("limited reddit.com allowed under budget", rcode != 3, f"rcode={rcode}")
# Accrual happens on daemon ticks (90s active window), so seed one full minute.
s = limi.load_state()
s["active_seconds_total"] = 60
s["last_active_ts"] = time.time()
limi.save_state(s)
check("activity minute recorded", limi.used_minutes(limi.load_state()) >= 1)

# 5. SUBDOMAIN of a limited site counts as usage
data, rcode = query("old.reddit.com")
check("subdomain of limited site behaves like the site", rcode != 3, f"rcode={rcode}")
time.sleep(0.2)
subs = limi.load_subs()
check("subdomain learned for hosts blocking", "old.reddit.com" in subs.get("reddit.com", []),
      str(subs))

# 6. subdomain of an always-blocked site -> NXDOMAIN
data, rcode = query("api.slack.com")
check("subdomain of always-blocked site is NXDOMAIN", rcode == 3, f"rcode={rcode}")

# 7. over budget -> blocked
limi.save_config({**limi.load_config(), "budget_minutes": 1})
s = limi.load_state()
s["active_seconds_total"] = 60
s["last_active_ts"] = time.time()
limi.save_state(s)
data, rcode = query("reddit.com")
check("limited site blocked once budget exhausted", rcode == 3, f"rcode={rcode}")

# 8. hosts rules include the learned subdomain
cfg = limi.load_config()
domains = limi.hosts_block_domains(cfg, locked=True)
check("hosts rules include learned subdomain", "old.reddit.com" in domains)
check("hosts rules include always-blocked domain", "slack.com" in domains)
check("hosts rules include DoH bootstrap hosts", "dns.google" in domains)
check("hosts rules exclude allowed sites", "youtube.com" not in domains)

# 9. paused -> allowed again
limi.save_config({**limi.load_config(), "paused": True})
time.sleep(0.3)
data, rcode = query("reddit.com")
check("paused state allows the limited site", rcode != 3, f"rcode={rcode}")
limi.save_config({**limi.load_config(), "paused": False})

# 10. bare number = start a focus session
out = limi.main(["45"])
check("bare number starts a focus session (min 90 enforced)", out == 2)
out = limi.main(["90"])
check("bare number >= 90 starts a focus session", out == 0)
state = limi.load_state()
check("focus session recorded", bool(state.get("focus")) and state["focus"]["minutes"] == 90)
check("focus session blocks the sites", limi.is_locked(limi.load_config(), state))

# 11. focus session actually blocks at the resolver
data, rcode = query("reddit.com")
check("focus session blocks a limited site", rcode == 3, f"rcode={rcode}")
data, rcode = query("old.reddit.com")
check("focus session blocks subdomains too", rcode == 3, f"rcode={rcode}")

# 12. cancelling the focus session frees the sites
limi.save_config({**limi.load_config(), "budget_minutes": 600, "daily_enabled": False})
limi.cmd_stop(argparse.Namespace())
state = limi.load_state()
check("stop clears the focus session", not state.get("focus"))
check("sites free after stop", not limi.is_locked(limi.load_config(), state))

# 13. daily budget mode still works
limi.cmd_daily(argparse.Namespace(minutes="30"))
cfg = limi.load_config()
check("daily budget set to 30", cfg["budget_minutes"] == 30 and cfg["daily_enabled"] is True)
limi.main(["daily", "30"])
check("daily mode explicit command works", limi.load_config()["budget_minutes"] == 30)

# 14. daily budget exhaustion locks the sites
limi.save_config({**limi.load_config(), "budget_minutes": 1})
s = limi.load_state()
s["active_seconds_total"] = 60
s["last_active_ts"] = time.time()
limi.save_state(s)
data, rcode = query("reddit.com")
check("daily budget exhaustion blocks the site", rcode == 3, f"rcode={rcode}")
limi.save_config({**limi.load_config(), "daily_enabled": False})
time.sleep(0.3)
data, rcode = query("reddit.com")
check("daily mode off frees the site", rcode != 3, f"rcode={rcode}")

# 11. hosts block stripping
text = limi.strip_managed_block("127.0.0.1 localhost\n# BEGIN limi-managed — do not edit\n0.0.0.0 x.com\n# END limi-managed\n")
check("managed block stripped from hosts", "0.0.0.0 x.com" not in text and "localhost" in text)

# 11b. the NXDOMAIN packet must be a well-formed DNS reply
data, rcode = query("slack.com")
parsed = limi.parse_question(data)
check("NXDOMAIN reply is well formed (question echoed cleanly)",
      parsed is not None and parsed[0] == "slack.com" and rcode == 3,
      f"parsed={parsed}")

# 12. parser + duration
p = limi.parse_question(struct.pack("!HHHHHH", 1, 0x0100, 1, 0, 0, 0) +
                        b"\x04test\x03com\x00" + struct.pack("!HH", 1, 1))
check("DNS question parser", p is not None and p[0] == "test.com", str(p))
check("duration parsing", limi.parse_duration("45") == 45 and limi.parse_duration("1h") == 60)

print("\n" + ("ALL TESTS PASSED" if not fails else f"{len(fails)} FAILURES: {fails}"))
sys.exit(1 if fails else 0)
