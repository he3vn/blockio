'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfgStore = require('./config');

const SHORTS_URLS = [
  'https://www.youtube.com/shorts',
  'https://www.youtube.com/shorts/*',
  'https://youtube.com/shorts',
  'https://youtube.com/shorts/*',
  'https://m.youtube.com/shorts',
  'https://m.youtube.com/shorts/*',
  'http://www.youtube.com/shorts',
  'http://www.youtube.com/shorts/*',
  'http://youtube.com/shorts',
  'http://youtube.com/shorts/*',
  'http://m.youtube.com/shorts',
  'http://m.youtube.com/shorts/*',
];

const ALLOW_URLS = [
  'https://www.youtube.com/',
  'https://youtube.com/',
  'https://m.youtube.com/',
  'https://youtu.be/',
  'https://music.youtube.com/',
  'https://studio.youtube.com/',
];

const FIREFOX_POLICY = {
  policies: {
    WebsiteFilter: {
      Block: [
        '*://www.youtube.com/shorts/*',
        '*://youtube.com/shorts/*',
        '*://m.youtube.com/shorts/*',
      ],
      Exceptions: [
        '*://www.youtube.com/*',
        '*://youtube.com/*',
        '*://m.youtube.com/*',
        '*://youtu.be/*',
      ],
    },
    DNSOverHTTPS: { Enabled: false, Locked: true },
  },
};

function policyRoot() {
  return process.env.BLOCKIO_POLICY_ROOT ? path.resolve(process.env.BLOCKIO_POLICY_ROOT) : null;
}

// Used by tests and sandboxed installs to avoid writing real system paths.
function target(file) {
  const root = policyRoot();
  if (!root) return file;
  return path.join(root, String(file).replace(/^[A-Za-z]:[/\\]+/, '').replace(/^[/\\]+/, ''));
}

function backupFile() {
  return path.join(cfgStore.configDir(), 'policy-backup.json');
}

function loadBackup() {
  try { return JSON.parse(fs.readFileSync(backupFile(), 'utf8')); } catch (_) { return {}; }
}

function saveBackup(map) {
  const file = backupFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const keys = Object.keys(map);
  if (!keys.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.writeFileSync(file, JSON.stringify(map, null, 2) + '\n', 'utf8');
}

function backupPath(file) {
  const map = loadBackup();
  const key = `file:${file}`;
  if (map[key]) return;
  try {
    const buffer = fs.readFileSync(file);
    map[key] = { kind: 'file', content: buffer.toString('base64'), mode: fs.statSync(file).mode };
  } catch (err) {
    if (err.code !== 'ENOENT') return;
    map[key] = { kind: 'missing' };
  }
  saveBackup(map);
}

function restorePath(file, entry) {
  if (entry.kind === 'missing') {
    fs.rmSync(file, { force: true });
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(entry.content, 'base64'));
    try { fs.chmodSync(file, entry.mode); } catch (_) {}
  }
}

function mergeValue(previous, next) {
  if (Array.isArray(next)) {
    return [...new Set([...(Array.isArray(previous) ? previous : []), ...next])];
  }
  if (next && typeof next === 'object') {
    const base = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
    const out = { ...base };
    for (const key of Object.keys(next)) out[key] = mergeValue(out[key], next[key]);
    return out;
  }
  return next;
}

function writeJsonMerged(file, payload) {
  const dest = target(file);
  backupPath(dest);
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(dest, 'utf8')); } catch (_) {}
  existing.policies = { ...(existing.policies || {}) };
  for (const [name, value] of Object.entries(payload.policies || {})) {
    existing.policies[name] = mergeValue(existing.policies[name], value);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(existing, null, 2) + '\n', 'utf8');
}

function readPlist(file) {
  if (!fs.existsSync(file)) return {};
  const result = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  if (result.status !== 0) return {};
  try { return JSON.parse(result.stdout); } catch (_) { return {}; }
}

function writePlist(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const result = spawnSync('plutil', ['-convert', 'xml1', '-o', file, '-'], {
    input: JSON.stringify(data),
    encoding: 'utf8',
  });
  if (result.status === 0) return;
  // Fallback for systems without plutil: still valid XML, but cannot merge.
  fs.writeFileSync(file, chromePlist(), 'utf8');
}

function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function chromePlist() {
  const block = SHORTS_URLS.map((u) => `      <string>${esc(u)}</string>`).join('\n');
  const allow = ALLOW_URLS.map((u) => `      <string>${esc(u)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- blockio-managed: YouTube Shorts policy -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>URLBlocklist</key>
  <array>
${block}
  </array>
  <key>URLAllowlist</key>
  <array>
${allow}
  </array>
  <key>DnsOverHttpsMode</key><integer>1</integer>
</dict>
</plist>
`;
}

function macPaths() {
  const managed = '/Library/Managed Preferences';
  return {
    plists: [
      path.join(managed, 'com.google.Chrome.plist'),
      path.join(managed, 'com.brave.Browser.plist'),
      path.join(managed, 'com.microsoft.edgemac.plist'),
      path.join(managed, 'org.mozilla.firefox.plist'),
    ],
    firefox: [
      '/Library/Application Support/Mozilla/policies.json',
      '/Applications/Firefox.app/Contents/Resources/distribution/policies.json',
    ],
  };
}

function linuxPaths() {
  return {
    chromeJson: [
      '/etc/opt/chrome/policies/managed/blockio.json',
      '/etc/chromium/policies/managed/blockio.json',
      '/etc/opt/edge/policies/managed/blockio.json',
      '/etc/opt/brave.com/brave/policies/managed/blockio.json',
    ],
    firefox: ['/etc/firefox/policies/policies.json'],
  };
}

function winFirefoxPath() {
  const roots = [process.env.ProgramFiles, 'C:\\Program Files', process.env['ProgramFiles(x86)'], 'C:\\Program Files (x86)'];
  for (const root of roots) {
    if (!root) continue;
    const candidate = path.join(root, 'Mozilla Firefox', 'distribution', 'policies.json');
    if (fs.existsSync(path.dirname(candidate))) return candidate;
  }
  return path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Mozilla Firefox', 'distribution', 'policies.json');
}

function regQuery(key) {
  const result = spawnSync('reg', ['query', key], { encoding: 'utf8' });
  return result.status === 0 ? (result.stdout || '') : '';
}

function regAdd(key, name, value) {
  return spawnSync('reg', ['add', key, '/v', String(name), '/t', 'REG_SZ', '/d', value, '/f'], {
    encoding: 'utf8',
    timeout: 10000,
  }).status === 0;
}

function backupReg(key) {
  const map = loadBackup();
  const marker = `reg:${key}`;
  if (!map[marker]) {
    map[marker] = { kind: 'reg', output: regQuery(key) };
    saveBackup(map);
  }
}

function parseRegValues(output) {
  const values = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s+REG_SZ\s+(.*)$/);
    if (match) values.push({ name: match[1], data: match[2].trim() });
  }
  return values;
}

function restoreReg(key, entry) {
  spawnSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
  for (const value of parseRegValues(entry.output)) regAdd(key, value.name, value.data);
}

function installPolicies() {
  const notes = [];
  if (process.platform === 'darwin') {
    const paths = macPaths();
    for (const file of paths.plists) {
      const dest = target(file);
      backupPath(dest);
      const data = readPlist(dest);
      data.URLBlocklist = mergeValue(data.URLBlocklist, SHORTS_URLS);
      data.URLAllowlist = mergeValue(data.URLAllowlist, ALLOW_URLS);
      data.DnsOverHttpsMode = 1;
      writePlist(dest, data);
      notes.push(`policy written: ${path.basename(dest)}`);
    }
    for (const file of paths.firefox) {
      writeJsonMerged(file, FIREFOX_POLICY);
      notes.push(`policy written: ${target(file)}`);
    }
  } else if (process.platform === 'linux') {
    const paths = linuxPaths();
    const payload = { URLBlocklist: SHORTS_URLS, URLAllowlist: ALLOW_URLS };
    for (const file of paths.chromeJson) {
      const dest = target(file);
      backupPath(dest);
      let existing = {};
      try { existing = JSON.parse(fs.readFileSync(dest, 'utf8')); } catch (_) {}
      existing.URLBlocklist = mergeValue(existing.URLBlocklist, SHORTS_URLS);
      existing.URLAllowlist = mergeValue(existing.URLAllowlist, ALLOW_URLS);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, JSON.stringify(existing, null, 2) + '\n', 'utf8');
      notes.push(`policy written: ${dest}`);
    }
    for (const file of paths.firefox) {
      writeJsonMerged(file, FIREFOX_POLICY);
      notes.push(`policy written: ${target(file)}`);
    }
  } else if (process.platform === 'win32') {
    const keys = [
      'HKLM\\SOFTWARE\\Policies\\Google\\Chrome\\URLBlocklist',
      'HKLM\\SOFTWARE\\Policies\\BraveSoftware\\Brave\\URLBlocklist',
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\URLBlocklist',
    ];
    for (const key of keys) {
      backupReg(key);
      let good = true;
      SHORTS_URLS.forEach((url, i) => { if (!regAdd(key, i + 1, url)) good = false; });
      notes.push(good ? `policy written: ${key}` : `policy needs admin: ${key}`);
    }
    if (notes.some((note) => note.includes('needs admin'))) {
      notes.push('tip: run install.js from an elevated terminal on Windows');
    }
    writeJsonMerged(winFirefoxPath(), FIREFOX_POLICY);
    notes.push('policy written: Firefox');
  } else {
    notes.push('policy install not supported on this platform; hosts blocking still works');
  }
  return notes;
}

// Restore exactly what was there before blockio touched it. If we never
// touched a file, leave it alone — that protects an existing limi install.
function uninstallPolicies() {
  const map = loadBackup();
  const notes = [];
  for (const [key, entry] of Object.entries(map)) {
    try {
      if (key.startsWith('file:')) {
        restorePath(key.slice('file:'.length), entry);
        notes.push(`policy restored: ${path.basename(key)}`);
      } else if (key.startsWith('reg:')) {
        restoreReg(key.slice('reg:'.length), entry);
        notes.push(`policy restored: ${key.slice('reg:'.length)}`);
      }
    } catch (err) {
      notes.push(`policy restore failed: ${err.message}`);
    }
  }
  if (!notes.length) notes.push('no blockio policy changes to undo');
  fs.rmSync(backupFile(), { force: true });
  return notes;
}

module.exports = {
  SHORTS_URLS,
  ALLOW_URLS,
  FIREFOX_POLICY,
  target,
  chromePlist,
  installPolicies,
  uninstallPolicies,
};
