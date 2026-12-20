'use strict';

const cfgStore = require('./config');
const hosts = require('./hosts');
const { todayKey, midnightTimestamp } = require('./time');

const TICK_MS = 2000;

function freshState(cfg, now, dateKey) {
  const midnight = midnightTimestamp(new Date(now * 1000));
  return {
    date: dateKey,
    lastTick: now,
    budgetStartedAt: cfg.mode === 'budget' ? now : midnight,
    focusEndsAt: 0,
    phase: 'open',
    usedSeconds: 0,
  };
}

function computeTick(cfg, state, now) {
  const dateKey = todayKey(new Date(now * 1000));
  if (state.date !== dateKey) {
    state = freshState(cfg, now, dateKey);
  }

  const lastTick = Number(state.lastTick || now);
  const delta = Math.max(0, Math.min(now - lastTick, 60));
  state.lastTick = now;

  const paused = Number(cfg.pausedUntil || 0) > now;
  let blocked = false;
  let usedSeconds = 0;
  let action = null;

  if (cfg.mode === 'focus') {
    if (!state.focusEndsAt) state.focusEndsAt = now + Number(cfg.focusSeconds || 3600);
    if (paused) state.focusEndsAt += delta;
    blocked = now < Number(state.focusEndsAt);
    if (!blocked) {
      cfg.mode = 'off';
      state.focusEndsAt = 0;
      action = 'focus ended';
      cfgStore.saveConfig(cfg);
    }
  } else if (cfg.mode === 'budget') {
    if (!state.budgetStartedAt) state.budgetStartedAt = midnightTimestamp(new Date(now * 1000));
    if (paused) {
      state.budgetStartedAt += delta;
    }
    usedSeconds = Math.max(0, now - Number(state.budgetStartedAt));
    blocked = usedSeconds >= Number(cfg.budgetSeconds || 0);
  } else {
    state.budgetStartedAt = 0;
    state.focusEndsAt = 0;
  }

  if (paused) blocked = false;
  state.usedSeconds = Math.floor(usedSeconds);
  state.phase = blocked ? 'blocked' : (paused ? 'paused' : 'open');

  return { cfg, state, blocked, paused, action };
}

function tick() {
  const now = Math.floor(Date.now() / 1000);
  let cfg = cfgStore.loadConfig();
  let state = cfgStore.loadState();
  const result = computeTick(cfg, state, now);
  cfg = result.cfg;
  state = result.state;

  const hostResult = hosts.applyHosts(cfg, result.blocked);
  if (!hostResult.ok && hostResult.error) {
    cfgStore.log(`hosts warning: ${hostResult.error}`);
  }

  if (result.action) cfgStore.log(result.action);
  cfgStore.saveState(state);
  return { ...result, hostResult };
}

function startDaemon() {
  cfgStore.log(`blockio daemon started (${process.platform})`);
  const run = () => {
    try { tick(); } catch (err) { cfgStore.log(`daemon tick error: ${err.message}`); }
  };
  run();
  setInterval(run, TICK_MS);
}

module.exports = { computeTick, tick, startDaemon, TICK_MS };
