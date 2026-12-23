'use strict';

const fs = require('fs');
const cfgStore = require('./config');
const hosts = require('./hosts');
const policies = require('./policies');
const { parseDuration, formatDuration, todayKey } = require('./time');
const { computeTick, startDaemon } = require('./daemon');

const HELP = `
blockio — tiny cross-platform website blocker

Usage
  blockio                       show this help
  blockio budget <time>          daily budget, then block until midnight
  blockio focus <time>           block everything now for <time>
  blockio add <site...>          add sites to the block list
  blockio status                 show mode, state and time left
  blockio list                   show blocked / always / allowed sites

Manage
  blockio allow <site...>        never block these sites
  blockio always <site...>       block these 24/7
  blockio remove <site...>       remove from every list
  blockio pause <time>           pause blocking for <time>
  blockio resume                 resume now
  blockio off                    turn blocking off
  blockio policy                 install browser Shorts policies

Time: 30s, 3m, 1h, 1h30m, 10hrs. Numbers alone = minutes.
`;

function printHelp() {
  process.stdout.write(HELP.trim() + '\n');
}

function fail(message) {
  console.error(`blockio: ${message}`);
  return 1;
}

function toggleList(command, domains) {
  const cfg = cfgStore.loadConfig();
  if (!cfg[command]) return fail(`unknown list: ${command}`);
  const normalized = domains.map(cfgStore.normalizeDomain).filter(Boolean);
  if (!normalized.length) return fail('give at least one site');
  for (const domain of normalized) {
    for (const key of ['limited', 'always', 'allow']) {
      cfg[key] = cfg[key].filter((d) => d !== domain);
    }
    cfg[command].push(domain);
    console.log(`blockio: ${domain} -> ${command}`);
  }
  cfgStore.saveConfig(cfg);
  return 0;
}

function removeDomains(domains) {
  const cfg = cfgStore.loadConfig();
  const normalized = domains.map(cfgStore.normalizeDomain).filter(Boolean);
  if (!normalized.length) return fail('give at least one site');
  for (const domain of normalized) {
    for (const key of ['limited', 'always', 'allow']) {
      cfg[key] = cfg[key].filter((d) => d !== domain);
    }
    console.log(`blockio: removed ${domain}`);
  }
  cfgStore.saveConfig(cfg);
  return 0;
}

function setMode(mode, seconds, stateOverride) {
  const cfg = cfgStore.loadConfig();
  const now = Math.floor(Date.now() / 1000);
  const state = Object.assign(cfgStore.loadState(), {
    date: todayKey(),
    lastTick: now,
    budgetStartedAt: 0,
    focusEndsAt: 0,
  }, stateOverride || {});
  cfg.mode = mode;
  if (seconds !== undefined) {
    if (mode === 'budget') cfg.budgetSeconds = seconds;
    if (mode === 'focus') cfg.focusSeconds = seconds;
  }
  cfgStore.saveConfig(cfg);
  cfgStore.saveState(state);
  return { cfg, state };
}

function cmdBudget(args) {
  if (!args.length || args[0] === 'status') return cmdStatus();
  if (args[0] === 'off') return cmdOff();
  if (args[0] === 'on') {
    setMode('budget', undefined, { budgetStartedAt: Math.floor(Date.now() / 1000) });
    const cfg = cfgStore.loadConfig();
    console.log(`blockio: daily budget on (${formatDuration(cfg.budgetSeconds)}/day)`);
    return 0;
  }
  let seconds;
  try { seconds = parseDuration(args[0]); } catch (err) { return fail(err.message); }
  setMode('budget', seconds, { budgetStartedAt: Math.floor(Date.now() / 1000) });
  console.log(`blockio: daily budget ${formatDuration(seconds)} — starts now, then blocks until midnight`);
  return 0;
}

function cmdFocus(args) {
  if (!args.length || args[0] === 'status') return cmdStatus();
  if (args[0] === 'stop') return cmdOff();
  let seconds;
  try { seconds = parseDuration(args[0]); } catch (err) { return fail(err.message); }
  setMode('focus', seconds, { focusEndsAt: Math.floor(Date.now() / 1000) + seconds });
  console.log(`blockio: focus mode — blocked for ${formatDuration(seconds)}`);
  return 0;
}

function cmdPause(args) {
  let seconds;
  try { seconds = parseDuration(args[0] || '10m'); } catch (err) { return fail(err.message); }
  const cfg = cfgStore.loadConfig();
  cfg.pausedUntil = Math.floor(Date.now() / 1000) + seconds;
  cfgStore.saveConfig(cfg);
  console.log(`blockio: paused for ${formatDuration(seconds)}`);
  return 0;
}

function cmdResume() {
  const cfg = cfgStore.loadConfig();
  cfg.pausedUntil = 0;
  cfgStore.saveConfig(cfg);
  console.log('blockio: resumed');
  return 0;
}

function cmdOff() {
  const cfg = cfgStore.loadConfig();
  cfg.mode = 'off';
  cfg.pausedUntil = 0;
  cfgStore.saveConfig(cfg);
  const state = cfgStore.loadState();
  state.focusEndsAt = 0;
  state.budgetStartedAt = 0;
  cfgStore.saveState(state);
  console.log('blockio: blocking off');
  return 0;
}

function cmdStatus(args = []) {
  const cfg = cfgStore.loadConfig();
  const state = cfgStore.loadState();
  const now = Math.floor(Date.now() / 1000);
  const result = computeTick(cfg, state, now);
  const pausedUntil = Number(cfg.pausedUntil || 0);
  const budget = Number(cfg.budgetSeconds || 0);
  const used = cfg.mode === 'budget' ? Math.min(budget, Math.max(0, now - Number(result.state.budgetStartedAt || now))) : 0;
  const remaining = cfg.mode === 'budget' ? Math.max(0, budget - used) : 0;
  const focusLeft = cfg.mode === 'focus' ? Math.max(0, Number(result.state.focusEndsAt || 0) - now) : 0;

  if (args.includes('--json')) {
    console.log(JSON.stringify({
      mode: cfg.mode,
      state: result.blocked ? 'blocked' : (result.paused ? 'paused' : 'open'),
      blocked: result.blocked,
      paused: result.paused,
      budgetSeconds: budget,
      usedSeconds: used,
      remainingSeconds: remaining,
      focusLeftSeconds: focusLeft,
      limitedCount: cfg.limited.length,
      alwaysCount: cfg.always.length || 0,
    }));
    return 0;
  }

  console.log('blockio status');
  console.log(`  mode         : ${cfg.mode}`);
  console.log(`  state        : ${result.blocked ? 'BLOCKED' : (result.paused ? 'paused' : 'open')}`);
  if (cfg.mode === 'budget') {
    const budget = Number(cfg.budgetSeconds || 0);
    const used = Math.min(budget, Math.max(0, now - Number(result.state.budgetStartedAt || now)));
    const left = Math.max(0, budget - used);
    console.log(`  daily budget : ${formatDuration(budget)}`);
    console.log(`  used         : ${formatDuration(used)}`);
    console.log(`  remaining    : ${formatDuration(left)}`);
  } else if (cfg.mode === 'focus') {
    const ends = Number(result.state.focusEndsAt || 0);
    console.log(`  focus left   : ${formatDuration(Math.max(0, ends - now))}`);
  }
  if (pausedUntil > now) {
    console.log(`  paused until : ${new Date(pausedUntil * 1000).toLocaleString()}`);
  }
  console.log(`  blocked list : ${cfg.limited.length} sites`);
  console.log(`  always block : ${cfg.always.length || 0}`);
  console.log(`  never blocked: ${cfg.allow.length} sites`);
  return 0;
}

function cmdList() {
  const cfg = cfgStore.loadConfig();
  for (const [name, title] of [
    ['always', 'blocked 24/7'],
    ['limited', 'daily/focus block list'],
    ['allow', 'never blocked'],
  ]) {
    console.log(`\n${title}:`);
    if (!cfg[name].length) console.log('  - (none)');
    else for (const d of cfg[name]) console.log(`  - ${d}`);
  }
  return 0;
}

function cmdPolicy(args) {
  const action = args[0] || 'install';
  if (action === 'install' || action === 'on') {
    for (const note of policies.installPolicies()) console.log(`blockio: ${note}`);
    return 0;
  }
  if (action === 'remove' || action === 'uninstall' || action === 'off') {
    for (const note of policies.uninstallPolicies()) console.log(`blockio: ${note}`);
    return 0;
  }
  return fail('use: blockio policy [install|remove]');
}

function internalWriteHosts() {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (payload.file !== hosts.hostsPath()) return fail('refusing to write a non-hosts file');
  hosts.directWrite(payload.file, payload.text);
  return 0;
}

function run(argv) {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return 0;
  }
  switch (command) {
    case 'budget': return cmdBudget(args);
    case 'focus': return cmdFocus(args);
    case 'add': return toggleList('limited', args);
    case 'allow': return toggleList('allow', args);
    case 'always': return toggleList('always', args);
    case 'remove': return removeDomains(args);
    case 'status': return cmdStatus(args);
    case 'list': return cmdList();
    case 'pause': return cmdPause(args);
    case 'resume': return cmdResume();
    case 'off': return cmdOff();
    case 'policy': return cmdPolicy(args);
    case 'daemon': startDaemon(); return 0;
    case '--internal-write-hosts': return internalWriteHosts();
    default:
      printHelp();
      return fail(`unknown command: ${command}`);
  }
}

module.exports = { run, HELP, printHelp };
