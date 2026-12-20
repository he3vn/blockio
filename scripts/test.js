'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockio-test-'));
const cfgDir = path.join(tmp, 'config');
const policyRoot = path.join(tmp, 'policies');
const hostsFile = path.join(tmp, 'hosts');
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(policyRoot, { recursive: true });

process.env.BLOCKIO_HOME = cfgDir;
process.env.BLOCKIO_POLICY_ROOT = policyRoot;
process.env.BLOCKIO_HOSTS_FILE = hostsFile;

const { parseDuration, formatDuration, todayKey } = require('../src/time');
const cfgStore = require('../src/config');
const hosts = require('../src/hosts');
const policies = require('../src/policies');
const { HELP, run } = require('../src/cli');
const { computeTick } = require('../src/daemon');

// --- time parsing --------------------------------------------------------
assert.strictEqual(parseDuration('3m'), 180);
assert.strictEqual(parseDuration('1h30m'), 5400);
assert.strictEqual(parseDuration('10hrs'), 36000);
assert.strictEqual(parseDuration('90'), 5400);
assert.strictEqual(formatDuration(180), '3m 0s');
assert.match(todayKey(), /^\d{4}-\d{2}-\d{2}$/);
assert.throws(() => parseDuration('3days'), /unknown time unit/);

// --- config + carried-over rules ----------------------------------------
assert.strictEqual(cfgStore.normalizeDomain('https://www.X.com/path'), 'www.x.com');
assert.strictEqual(cfgStore.normalizeDomain('  Reddit.com  '), 'reddit.com');

const loaded = cfgStore.loadConfig();
assert.strictEqual(loaded.budgetSeconds, 180);
for (const site of ['x.com', 'reddit.com', 'discord.com', 'tiktok.com']) {
  assert(loaded.limited.includes(site), `missing limited site: ${site}`);
}
for (const site of ['kick.com', 'twitch.tv', 'slack.com', 'youtube.com', 'patreon.com']) {
  assert(loaded.allow.includes(site), `missing allowed site: ${site}`);
  assert(!loaded.limited.includes(site), `allowed site leaked into limited: ${site}`);
}

// --- hosts file preserves another tool's block ---------------------------
const limiBegin = '# BEGIN limi-managed — do not edit';
const limiEnd = '# END limi-managed';
const originalHosts = `${limiBegin}\n0.0.0.0 old.example\n${limiEnd}\n127.0.0.1 localhost\n`;
fs.writeFileSync(hostsFile, originalHosts, 'utf8');
assert(hosts.applyHosts(loaded, true).ok);
let hostsText = fs.readFileSync(hostsFile, 'utf8');
assert(hostsText.includes(limiBegin));
assert(hostsText.includes(hosts.BEGIN));
assert(hostsText.includes('0.0.0.0 x.com'));
assert(hostsText.includes('0.0.0.0 www.x.com'));
assert(hosts.removeManaged().ok);
hostsText = fs.readFileSync(hostsFile, 'utf8');
assert(hostsText.includes(limiBegin));
assert(!hostsText.includes(hosts.BEGIN));

// --- browser policies merge and restore exactly --------------------------
const firefoxRel = process.platform === 'win32'
  ? 'C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json'
  : process.platform === 'darwin'
    ? '/Library/Application Support/Mozilla/policies.json'
    : '/etc/firefox/policies/policies.json';
const firefoxFile = policies.target(firefoxRel);
fs.mkdirSync(path.dirname(firefoxFile), { recursive: true });
const firefoxOriginal = `${JSON.stringify({
  policies: {
    WebsiteFilter: { Block: ['*://old.example/*'] },
    SomeExistingPolicy: { Keep: true },
  },
}, null, 2)}\n`;
fs.writeFileSync(firefoxFile, firefoxOriginal, 'utf8');

let chromeFile = null;
let chromeOriginal = null;
if (process.platform === 'darwin') {
  chromeFile = policies.target('/Library/Managed Preferences/com.google.Chrome.plist');
  fs.mkdirSync(path.dirname(chromeFile), { recursive: true });
  const plistSource = path.join(tmp, 'chrome-source.json');
  fs.writeFileSync(plistSource, JSON.stringify({ ExistingKey: 'keep-me', DnsOverHttpsMode: 2 }), 'utf8');
  const converted = spawnSync('plutil', ['-convert', 'xml1', '-o', chromeFile, plistSource], { stdio: 'ignore' });
  if (converted.status === 0) chromeOriginal = fs.readFileSync(chromeFile);
}

for (const note of policies.installPolicies()) assert(typeof note === 'string');

const firefoxAfter = JSON.parse(fs.readFileSync(firefoxFile, 'utf8'));
assert(firefoxAfter.policies.WebsiteFilter.Block.includes('*://old.example/*'));
assert(firefoxAfter.policies.WebsiteFilter.Block.includes('*://www.youtube.com/shorts/*'));
assert.strictEqual(firefoxAfter.policies.SomeExistingPolicy.Keep, true);

if (chromeFile && chromeOriginal) {
  const readBack = spawnSync('plutil', ['-convert', 'json', '-o', '-', chromeFile], { encoding: 'utf8' });
  const chromeAfter = JSON.parse(readBack.stdout);
  assert.strictEqual(chromeAfter.ExistingKey, 'keep-me');
  assert(chromeAfter.URLBlocklist.includes('https://www.youtube.com/shorts/*'));
  assert(chromeAfter.URLAllowlist.includes('https://youtube.com/'));
}

policies.uninstallPolicies();
assert.strictEqual(fs.readFileSync(firefoxFile, 'utf8'), firefoxOriginal);
if (chromeFile && chromeOriginal) {
  assert.deepStrictEqual(fs.readFileSync(chromeFile), chromeOriginal);
}

// --- help + CLI mutations ------------------------------------------------
for (const cmd of ['budget', 'focus', 'add', 'status', 'list']) {
  assert(HELP.includes(cmd), `help missing ${cmd}`);
}
assert.strictEqual(run(['add', 'example.com']), 0);
assert(cfgStore.loadConfig().limited.includes('example.com'));
assert.strictEqual(run(['allow', 'example.com']), 0);
assert(!cfgStore.loadConfig().limited.includes('example.com'));
assert.strictEqual(run(['budget', '5m']), 0);
assert.strictEqual(cfgStore.loadConfig().budgetSeconds, 300);
assert.strictEqual(run(['focus', '1h']), 0);
assert.strictEqual(cfgStore.loadConfig().mode, 'focus');
assert.strictEqual(run(['off']), 0);
assert.strictEqual(cfgStore.loadConfig().mode, 'off');

// --- mode transitions -----------------------------------------------------
const now = Math.floor(Date.now() / 1000);
const budgetCfg = { ...loaded, mode: 'budget', budgetSeconds: 180, pausedUntil: 0 };
const state = { date: todayKey(), lastTick: now, budgetStartedAt: now };
const tick = computeTick(budgetCfg, state, now);
assert.strictEqual(tick.blocked, false);
assert.strictEqual(computeTick(budgetCfg, { ...tick.state }, now + 181).blocked, true);

const pausedCfg = { ...budgetCfg, pausedUntil: now + 600 };
const paused = computeTick(pausedCfg, { ...state }, now + 181);
assert.strictEqual(paused.paused, true);
assert.strictEqual(paused.blocked, false);

const focusCfg = { ...loaded, mode: 'focus', focusSeconds: 60, pausedUntil: 0 };
const focusState = { date: todayKey(), lastTick: now, focusEndsAt: now + 60 };
assert.strictEqual(computeTick(focusCfg, { ...focusState }, now).blocked, true);
const ended = computeTick(focusCfg, { ...focusState }, now + 61);
assert.strictEqual(ended.blocked, false);
assert.strictEqual(ended.cfg.mode, 'off');

// A half-written managed block must not swallow unrelated hosts lines.
const brokenHosts = `127.0.0.1 localhost\n${hosts.BEGIN}\n0.0.0.0 x.com\n`;
assert.strictEqual(hosts.stripManaged(brokenHosts), brokenHosts);

// status is read-only, even when a focus deadline has passed.
run(['focus', '1s']);
cfgStore.saveState({ date: todayKey(), lastTick: now, focusEndsAt: now - 1 });
run(['status']);
assert.strictEqual(cfgStore.loadConfig().mode, 'focus');

// budget on must start a fresh window, not inherit a stale one.
cfgStore.saveState({ date: todayKey(), lastTick: now, budgetStartedAt: 0, focusEndsAt: 0 });
run(['budget', 'on']);
const freshBudgetStart = cfgStore.loadState().budgetStartedAt;
assert(freshBudgetStart > 0);
assert.strictEqual(computeTick(cfgStore.loadConfig(), cfgStore.loadState(), Math.floor(Date.now() / 1000)).blocked, false);

// A focus session that spans midnight keeps its deadline.
const crossingCfg = { ...loaded, mode: 'focus', focusSeconds: 3600, pausedUntil: 0 };
const deadline = now + 3600;
const crossing = computeTick(crossingCfg, { date: '2000-01-01', lastTick: now, focusEndsAt: deadline }, now);
assert.strictEqual(crossing.state.focusEndsAt, deadline);

// Paused budget crossing midnight must not push budgetStartedAt into the future.
const pausedCrossing = computeTick(
  { ...loaded, mode: 'budget', budgetSeconds: 180, pausedUntil: now + 600 },
  { date: '2000-01-01', lastTick: now - 10, budgetStartedAt: now - 100 },
  now
);
assert(pausedCrossing.state.budgetStartedAt <= now);

// renderHosts on empty original file must not prepend leading blank lines.
assert(!hosts.renderHosts('', ['x.com']).startsWith('\n'));

// normalizeDomain rejects invalid hostnames with spaces or special chars.
assert.strictEqual(cfgStore.normalizeDomain('https://X.COM/home?a=1'), 'x.com');
assert.strictEqual(cfgStore.normalizeDomain('bad domain'), '');

// status --json returns 0 cleanly.
assert.strictEqual(run(['status', '--json']), 0);

// Runtime code is installed root-owned, not in the user's data dir.
const installer = require('../install');
if (process.platform !== 'win32') {
  assert.strictEqual(installer.appDir(), '/usr/local/lib/blockio');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ blockio unit tests passed');
