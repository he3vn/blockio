'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeDomain, log } = require('./config');

const BEGIN = '# BEGIN blockio-managed — do not edit';
const END = '# END blockio-managed';

function hostsPath() {
  if (process.env.BLOCKIO_HOSTS_FILE) return path.resolve(process.env.BLOCKIO_HOSTS_FILE);
  if (process.platform === 'win32') {
    return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts');
  }
  return '/etc/hosts';
}

function variants(domain) {
  const d = normalizeDomain(domain);
  if (!d) return [];
  const out = d.startsWith('www.') ? [d] : [d, `www.${d}`];
  return [...new Set(out)];
}

function stripManaged(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === BEGIN);
  if (start < 0) return text;
  const end = lines.findIndex((line, i) => i > start && line.trim() === END);
  // A half-written block is left untouched rather than eating unrelated lines.
  if (end < 0) return text;
  lines.splice(start, end - start + 1);
  return lines.join('\n');
}

function buildManagedBlock(domains) {
  const list = [];
  for (const domain of domains) {
    for (const host of variants(domain)) {
      if (!list.includes(host)) list.push(host);
    }
  }
  return [BEGIN, ...list.map((host) => `0.0.0.0 ${host}`), END].join('\n');
}

function renderHosts(original, domains) {
  const body = stripManaged(original || '').replace(/\s+$/, '');
  const block = buildManagedBlock(domains);
  return body ? `${body}\n\n${block}\n` : `${block}\n`;
}

function directWrite(file, text) {
  fs.writeFileSync(file, text, 'utf8');
}

function privilegedWrite(file, text) {
  if (process.platform === 'win32') {
    return { ok: false, error: 'Windows needs an elevated terminal to edit the hosts file.' };
  }
  const cli = path.resolve(__dirname, '..', 'bin', 'blockio.js');
  const payload = JSON.stringify({ file, text });
  const attempts = [
    ['sudo', ['-n', process.execPath, cli, '--internal-write-hosts']],
  ];
  if (process.platform === 'linux') {
    attempts.push(['pkexec', [process.execPath, cli, '--internal-write-hosts']]);
  }
  for (const [cmd, args] of attempts) {
    const result = spawnSync(cmd, args, { input: payload, encoding: 'utf8', timeout: 15000 });
    if (result.status === 0) return { ok: true };
  }
  return { ok: false, error: `could not write ${file} (admin rights required)` };
}

function writeHosts(text) {
  const file = hostsPath();
  try {
    directWrite(file, text);
    return { ok: true };
  } catch (err) {
    if (err.code !== 'EACCES' && err.code !== 'EPERM') {
      return { ok: false, error: err.message };
    }
    return privilegedWrite(file, text);
  }
}

function blockedDomains(cfg, blocked) {
  const domains = [...(cfg.always || [])];
  if (blocked) domains.push(...(cfg.limited || []));
  return [...new Set(domains.map(normalizeDomain).filter(Boolean))];
}

function applyHosts(cfg, blocked) {
  const file = hostsPath();
  let original = '';
  try { original = fs.readFileSync(file, 'utf8'); } catch (_) {}
  const next = renderHosts(original, blockedDomains(cfg, blocked));
  if (next === original) return { ok: true, unchanged: true };
  const result = writeHosts(next);
  if (result.ok) {
    log(`hosts updated: ${blocked ? 'blocked' : 'open'} (${blockedDomains(cfg, blocked).length} domains)`);
    flushDNS();
  }
  return result;
}

function flushDNS() {
  if (process.env.BLOCKIO_HOSTS_FILE) return;
  const commands = process.platform === 'darwin'
    ? [['dscacheutil', ['-flushcache']], ['killall', ['-HUP', 'mDNSResponder']]]
    : process.platform === 'linux'
      ? [['resolvectl', ['flush-caches']], ['systemd-resolve', ['--flush-caches']]]
      : [['ipconfig', ['/flushdns']]];
  for (const [cmd, args] of commands) {
    spawnSync(cmd, args, { stdio: 'ignore', timeout: 8000 });
  }
}

function isCurrentlyManaged() {
  try {
    return fs.readFileSync(hostsPath(), 'utf8').includes(BEGIN);
  } catch (_) {
    return false;
  }
}

function removeManaged() {
  const file = hostsPath();
  let original = '';
  try { original = fs.readFileSync(file, 'utf8'); } catch (_) {}
  const next = `${stripManaged(original).replace(/\s+$/, '')}\n`;
  if (next === original) return { ok: true, unchanged: true };
  const result = writeHosts(next);
  if (result.ok) flushDNS();
  return result;
}

module.exports = {
  BEGIN,
  END,
  hostsPath,
  variants,
  stripManaged,
  buildManagedBlock,
  renderHosts,
  directWrite,
  applyHosts,
  removeManaged,
  blockedDomains,
  flushDNS,
  isCurrentlyManaged,
};
