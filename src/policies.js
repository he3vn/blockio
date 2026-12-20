'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SHORTS_URLS = [
  'https://www.youtube.com/shorts',
  'https://www.youtube.com/shorts/*',
  'https://youtube.com/shorts',
  'https://youtube.com/shorts/*',
  'https://m.youtube.com/shorts',
  'https://m.youtube.com/shorts/*',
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
</dict>
</plist>
`;
}

function writeJsonMerged(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  existing.policies = Object.assign({}, existing.policies || {}, payload.policies || {});
  fs.writeFileSync(file, JSON.stringify(existing, null, 2) + '\n', 'utf8');
}

function removeJsonKeys(file, keys) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.policies) return false;
    for (const key of keys) delete data.policies[key];
    if (!Object.keys(data.policies).length) delete data.policies;
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function macPaths() {
  const managed = '/Library/Managed Preferences';
  return {
    plists: [
      path.join(managed, 'com.google.Chrome.plist'),
      path.join(managed, 'com.brave.Browser.plist'),
      path.join(managed, 'com.microsoft.edgemac.plist'),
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

function regAdd(key, index, value) {
  const result = spawnSync('reg', ['add', key, '/v', String(index), '/t', 'REG_SZ', '/d', value, '/f'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  return result.status === 0;
}

function installWindowsPolicies(notes) {
  const keys = [
    'HKLM\\SOFTWARE\\Policies\\Google\\Chrome\\URLBlocklist',
    'HKLM\\SOFTWARE\\Policies\\BraveSoftware\\Brave\\URLBlocklist',
    'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\URLBlocklist',
  ];
  let ok = false;
  for (const key of keys) {
    let good = true;
    SHORTS_URLS.forEach((url, i) => { if (!regAdd(key, i + 1, url)) good = false; });
    if (good) { ok = true; notes.push(`policy written: ${key}`); }
    else notes.push(`policy needs admin: ${key}`);
  }
  if (!ok) notes.push('tip: run install.js from an elevated terminal on Windows');
  try {
    writeJsonMerged(winFirefoxPath(), FIREFOX_POLICY);
    notes.push('policy written: Firefox');
  } catch (err) {
    notes.push(`policy skipped: Firefox (${err.message})`);
  }
}

function installPolicies() {
  const notes = [];
  if (process.platform === 'darwin') {
    const paths = macPaths();
    for (const file of paths.plists) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, chromePlist(), 'utf8');
        notes.push(`policy written: ${path.basename(file)}`);
      } catch (err) {
        notes.push(`policy needs admin: ${file}`);
      }
    }
    for (const file of paths.firefox) {
      try { writeJsonMerged(file, FIREFOX_POLICY); notes.push(`policy written: ${file}`); }
      catch (err) { notes.push(`policy skipped: ${file}`); }
    }
  } else if (process.platform === 'linux') {
    const paths = linuxPaths();
    const payload = { URLBlocklist: SHORTS_URLS, URLAllowlist: ALLOW_URLS };
    for (const file of paths.chromeJson) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        notes.push(`policy written: ${file}`);
      } catch (err) {
        notes.push(`policy needs admin: ${file}`);
      }
    }
    for (const file of paths.firefox) {
      try { writeJsonMerged(file, FIREFOX_POLICY); notes.push(`policy written: ${file}`); }
      catch (err) { notes.push(`policy skipped: ${file}`); }
    }
  } else if (process.platform === 'win32') {
    installWindowsPolicies(notes);
  } else {
    notes.push('policy install not supported on this platform; hosts blocking still works');
  }
  return notes;
}

function uninstallPolicies() {
  const notes = [];
  if (process.platform === 'darwin') {
    const paths = macPaths();
    for (const file of paths.plists) {
      try {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('blockio-managed')) {
          fs.unlinkSync(file);
          notes.push(`policy removed: ${path.basename(file)}`);
        }
      } catch (_) {}
    }
    for (const file of paths.firefox) {
      if (removeJsonKeys(file, ['WebsiteFilter', 'DNSOverHTTPS'])) notes.push(`policy removed: ${file}`);
    }
  } else if (process.platform === 'linux') {
    const paths = linuxPaths();
    for (const file of paths.chromeJson) {
      try { fs.unlinkSync(file); notes.push(`policy removed: ${file}`); } catch (_) {}
    }
    for (const file of paths.firefox) {
      if (removeJsonKeys(file, ['WebsiteFilter', 'DNSOverHTTPS'])) notes.push(`policy removed: ${file}`);
    }
  } else if (process.platform === 'win32') {
    const keys = [
      'HKLM\\SOFTWARE\\Policies\\Google\\Chrome\\URLBlocklist',
      'HKLM\\SOFTWARE\\Policies\\BraveSoftware\\Brave\\URLBlocklist',
      'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\URLBlocklist',
    ];
    for (const key of keys) {
      const result = spawnSync('reg', ['delete', key, '/f'], { encoding: 'utf8', timeout: 10000 });
      if (result.status === 0) notes.push(`policy removed: ${key}`);
    }
    if (removeJsonKeys(winFirefoxPath(), ['WebsiteFilter', 'DNSOverHTTPS'])) notes.push('policy removed: Firefox');
  }
  return notes;
}

module.exports = {
  SHORTS_URLS,
  ALLOW_URLS,
  FIREFOX_POLICY,
  chromePlist,
  installPolicies,
  uninstallPolicies,
};
