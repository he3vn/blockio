'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockio-test-'));
process.env.BLOCKIO_HOME = tmp;

const { parseDuration, formatDuration, todayKey } = require('../src/time');
const { normalizeDomain, defaultConfig } = require('../src/config');
const { renderHosts, blockedDomains, stripManaged } = require('../src/hosts');
const { HELP } = require('../src/cli');
const { computeTick } = require('../src/daemon');

assert.strictEqual(parseDuration('3m'), 180);
assert.strictEqual(parseDuration('1h30m'), 5400);
assert.strictEqual(parseDuration('10hrs'), 36000);
assert.strictEqual(parseDuration('90'), 5400);
assert.strictEqual(formatDuration(180), '3m 0s');
assert.match(todayKey(), /^\d{4}-\d{2}-\d{2}$/);

assert.strictEqual(normalizeDomain('https://www.X.com/path'), 'www.x.com');
assert.strictEqual(normalizeDomain('  Reddit.com  '), 'reddit.com');

const cfg = defaultConfig();
const domains = blockedDomains(cfg, true);
assert(domains.includes('x.com'));
assert(!domains.includes('slack.com'));

const rendered = renderHosts('127.0.0.1 localhost\n', ['x.com']);
assert(rendered.includes('0.0.0.0 x.com'));
assert(rendered.includes('0.0.0.0 www.x.com'));
assert.strictEqual(stripManaged(rendered).trim(), '127.0.0.1 localhost');

for (const cmd of ['budget', 'focus', 'add', 'status', 'list']) {
  assert(HELP.includes(cmd), `help missing ${cmd}`);
}

const now = Math.floor(Date.now() / 1000);
const budgetCfg = { ...cfg, mode: 'budget', budgetSeconds: 180, pausedUntil: 0 };
const state = { date: todayKey(), lastTick: now, budgetStartedAt: now };
const tick = computeTick(budgetCfg, state, now);
assert.strictEqual(tick.blocked, false);
const later = computeTick(budgetCfg, { ...tick.state }, now + 181);
assert.strictEqual(later.blocked, true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ blockio tests passed');
