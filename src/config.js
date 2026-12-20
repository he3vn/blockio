'use strict';

const fs = require('fs');
const path = require('path');
const { configHome } = require('./home');

const APP = 'blockio';

function configDir() {
  if (process.env.BLOCKIO_HOME) return path.resolve(process.env.BLOCKIO_HOME);
  return path.join(configHome(), APP);
}

function configPath() {
  return path.join(configDir(), 'config.json');
}

function statePath() {
  return path.join(configDir(), 'state.json');
}

function logPath() {
  return path.join(configDir(), 'blockio.log');
}

function defaultConfig() {
  return {
    version: 1,
    mode: 'off', // off | budget | focus
    budgetSeconds: 180,
    focusSeconds: 3600,
    pausedUntil: 0,
    limited: [
      'x.com', 'twitter.com', 'twimg.com', 't.co',
      'facebook.com', 'fb.com', 'messenger.com', 'instagram.com',
      'threads.net', 'threads.com', 'tiktok.com', 'snapchat.com',
      'reddit.com', 'old.reddit.com', 'redd.it', '9gag.com', '4chan.org',
      '4channel.org', 'imgur.com', 'ifunny.co', 'quora.com', 'medium.com',
      'news.ycombinator.com', 'producthunt.com', 'discord.com', 'discord.gg',
      'discordapp.com', 'linkedin.com', 'pinterest.com', 'tumblr.com',
      'mastodon.social', 'bsky.app', 'bereal.com', 'tinder.com', 'bumble.com',
      'hinge.co', 'okcupid.com', 'match.com', 'roblox.com', 'steamcommunity.com',
      'vk.com', 'myspace.com', 'weibo.com', 'telegram.org', 't.me', 'whatsapp.com',
    ],
    always: [],
    allow: [
      'kick.com', 'twitch.tv', 'rumble.com',
      'slack.com', 'slackb.com', 'slack-edge.com', 'slack-imgs.com',
      'slack-core.com', 'slack-files.com', 'slack-redir.net',
      'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be',
      'youtube-nocookie.com', 'patreon.com',
    ],
  };
}

function ensureDir() {
  fs.mkdirSync(configDir(), { recursive: true });
}

function loadConfig() {
  ensureDir();
  const cfg = defaultConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    for (const key of Object.keys(cfg)) {
      if (raw[key] !== undefined) cfg[key] = raw[key];
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    saveConfig(cfg);
  }
  // allow list always wins
  const allow = new Set(cfg.allow.map(normalizeDomain));
  cfg.limited = cfg.limited.map(normalizeDomain).filter((d) => !allow.has(d));
  cfg.always = cfg.always.map(normalizeDomain).filter((d) => !allow.has(d));
  return cfg;
}

function saveConfig(cfg) {
  ensureDir();
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  try { fs.chmodSync(configPath(), 0o644); } catch (_) {}
}

function loadState() {
  ensureDir();
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch (_) {
    return {};
  }
}

function saveState(state) {
  ensureDir();
  fs.writeFileSync(statePath(), JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function log(message) {
  ensureDir();
  const line = `${new Date().toISOString()} ${message}\n`;
  try { fs.appendFileSync(logPath(), line, 'utf8'); } catch (_) {}
}

function normalizeDomain(value) {
  const host = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^.*@/, '')
    .split(/[/:?#]/)[0]
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
  return /^[a-z0-9.-]+$/.test(host) ? host : '';
}

module.exports = {
  APP,
  configDir,
  configPath,
  statePath,
  logPath,
  defaultConfig,
  loadConfig,
  saveConfig,
  loadState,
  saveState,
  log,
  normalizeDomain,
};
