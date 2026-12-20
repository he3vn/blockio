#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const NODE = process.execPath;
const ARGS = process.argv.slice(2);
const REPO_URL = 'https://github.com/he3vn/blockio.git';
const TARBALL = 'https://github.com/he3vn/blockio/archive/refs/heads/main.tar.gz';
const IS_WIN = process.platform === 'win32';
const VERSION = '0.1.0';

function say(msg) { console.log(`▸ ${msg}`); }
function ok(msg) { console.log(`✓ ${msg}`); }
function warn(msg) { console.log(`! ${msg}`); }

function usage() {
  console.log(`blockio installer

  node install.js              install blockio + watchdog
  node install.js --no-policy  skip browser Shorts policies
  node install.js --uninstall  remove blockio (keeps config)
  node install.js --help       show this message

One-line install:
  curl -fsSL https://raw.githubusercontent.com/he3vn/blockio/main/install.js | sudo node -
`);
}

function homeForUser(user) {
  if (!user) return null;
  if (process.platform === 'darwin') {
    const result = spawnSync('dscl', ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory'], { encoding: 'utf8' });
    const match = result.stdout && result.stdout.match(/NFSHomeDirectory:\s*(.+)/);
    if (match) return match[1].trim();
  }
  const passwd = spawnSync('getent', ['passwd', user], { encoding: 'utf8' });
  if (passwd.status === 0) return passwd.stdout.trim().split(':')[5];
  return process.platform === 'darwin' ? `/Users/${user}` : `/home/${user}`;
}

function realHome() {
  const sudoUser = process.env.SUDO_USER;
  if (sudoUser === 'root') return process.platform === 'darwin' ? '/var/root' : '/root';
  if (sudoUser) return homeForUser(sudoUser) || os.homedir();
  return os.homedir();
}

function dataDir() {
  if (IS_WIN) return process.env.LOCALAPPDATA || path.join(realHome(), 'AppData', 'Local');
  if (process.platform === 'darwin') return path.join(realHome(), 'Library', 'Application Support');
  return process.env.XDG_DATA_HOME || path.join(realHome(), '.local', 'share');
}

function configDir() {
  if (process.env.BLOCKIO_HOME) return path.resolve(process.env.BLOCKIO_HOME);
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(realHome(), 'AppData', 'Roaming'), 'blockio');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(realHome(), '.config'), 'blockio');
}

function appDir() {
  return path.join(dataDir(), 'blockio');
}

function hasSource(dir) {
  return fs.existsSync(path.join(dir, 'src', 'config.js')) &&
    fs.existsSync(path.join(dir, 'bin', 'blockio.js')) &&
    fs.existsSync(path.join(dir, 'install.js'));
}

const localSource = hasSource(__dirname) ? __dirname : (hasSource(process.cwd()) ? process.cwd() : null);

function skipCopy(name) {
  return name === '.git' || name === 'node_modules' || name === '__pycache__' ||
    name === 'config.json' || name === 'state.json' || name === 'blockio.log' ||
    name === '.DS_Store' || name.endsWith('.pyc') || name.endsWith('.tmp');
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skipCopy(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dest);
    else if (entry.isFile()) {
      fs.copyFileSync(src, dest);
      try { fs.chmodSync(dest, fs.statSync(src).mode); } catch (_) {}
    }
  }
}

function downloadSource(dest) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockio-src-'));
  say('downloading blockio source');
  const clone = spawnSync('git', ['clone', '--depth', '1', REPO_URL, tmp], { stdio: 'inherit' });
  if (clone.status !== 0 || !hasSource(tmp)) {
    const archive = path.join(tmp, 'blockio.tar.gz');
    const curl = spawnSync('curl', ['-fsSL', TARBALL, '-o', archive], { stdio: 'inherit' });
    if (curl.status !== 0) throw new Error('could not download blockio (need git or curl)');
    const untar = spawnSync('tar', ['-xzf', archive, '-C', tmp, '--strip-components', '1'], { stdio: 'inherit' });
    if (untar.status !== 0 || !hasSource(tmp)) throw new Error('could not unpack blockio source');
  }
  copyDir(tmp, dest);
  fs.rmSync(tmp, { recursive: true, force: true });
}

function ensureSource() {
  const dest = appDir();
  const marker = path.join(dest, '.blockio-installed');
  let installedVersion = '';
  try { installedVersion = fs.readFileSync(marker, 'utf8').trim(); } catch (_) {}
  const isSameSource = localSource && path.resolve(localSource) === path.resolve(dest);

  if (hasSource(dest) && (installedVersion === VERSION || isSameSource)) return dest;

  fs.mkdirSync(dest, { recursive: true });
  if (localSource && !isSameSource) copyDir(localSource, dest);
  else if (!isSameSource) downloadSource(dest);
  if (!hasSource(dest)) throw new Error('blockio source is incomplete');
  return dest;
}

function isElevated() {
  if (IS_WIN) return spawnSync('net', ['session'], { stdio: 'ignore' }).status === 0;
  return Boolean(process.getuid && process.getuid() === 0);
}

function elevate(script) {
  if (isElevated()) return;

  if (IS_WIN) {
    const list = [script, ...ARGS].map((value) => `"${String(value).replace(/"/g, '\\"')}"`).join(',');
    const ps = `Start-Process -FilePath "${NODE}" -ArgumentList ${list} -Verb RunAs -Wait`;
    say('Windows needs an elevated terminal for the watchdog');
    const result = spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
    process.exit(result.status === 0 ? 0 : 1);
  }

  let tty = null;
  try { tty = fs.openSync('/dev/tty', 'r+'); } catch (_) {}
  const opts = { stdio: [tty || 'ignore', 'inherit', 'inherit'] };
  let result = spawnSync('sudo', [
    '-p', 'blockio needs admin once to install the watchdog: ',
    NODE, script, ...ARGS,
  ], opts);
  if (tty) { try { fs.closeSync(tty); } catch (_) {} }

  if (!result || result.status !== 0) {
    result = spawnSync('pkexec', [NODE, script, ...ARGS], { stdio: 'inherit' });
  }
  if (!result || result.status !== 0) {
    warn('admin access needed — re-run with: sudo node install.js');
    process.exit(1);
  }
  process.exit(0);
}

function loadModules(root) {
  return {
    cfgStore: require(path.join(root, 'src', 'config')),
    policies: require(path.join(root, 'src', 'policies')),
    hosts: require(path.join(root, 'src', 'hosts')),
  };
}

function fixOwnership(root) {
  const sudoUser = process.env.SUDO_USER;
  if (!sudoUser || IS_WIN) return;
  const group = process.platform === 'darwin' ? 'staff' : sudoUser;
  spawnSync('chown', ['-R', `${sudoUser}:${group}`, root, configDir()], { stdio: 'ignore' });
}

function installShim(cli) {
  if (IS_WIN) {
    const dir = path.join(dataDir(), 'bin');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'blockio.cmd');
    fs.writeFileSync(target, `@echo off\r\n"${NODE}" "${cli}" %*\r\n`, 'utf8');
    ok(`installed ${target}`);
    const current = process.env.PATH || '';
    if (!current.toLowerCase().includes(dir.toLowerCase())) {
      spawnSync('setx', ['PATH', `${current};${dir}`], { stdio: 'ignore' });
      warn('PATH updated — open a new terminal');
    }
    return;
  }

  for (const dir of ['/usr/local/bin', path.join(realHome(), '.local', 'bin')]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      const target = path.join(dir, 'blockio');
      fs.writeFileSync(target, `#!/bin/sh\n# blockio launcher\nexec "${NODE}" "${cli}" "$@"\n`, 'utf8');
      fs.chmodSync(target, 0o755);
      ok(`installed ${target}`);
      if (dir.includes('.local')) warn(`ensure ${dir} is in your PATH`);
      return;
    } catch (_) {}
  }
  warn(`no writable bin directory; run: ${NODE} ${cli}`);
}

function xml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function installDaemon(cli, cfg) {
  if (process.platform === 'darwin') {
    const file = '/Library/LaunchDaemons/io.blockio.agent.plist';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.blockio.agent</string>
  <key>ProgramArguments</key>
  <array><string>${xml(NODE)}</string><string>${xml(cli)}</string><string>daemon</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>BLOCKIO_HOME</key><string>${xml(cfg)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
</dict>
</plist>
`, 'utf8');
    spawnSync('launchctl', ['bootout', 'system/io.blockio.agent'], { stdio: 'ignore' });
    const result = spawnSync('launchctl', ['bootstrap', 'system', file], { stdio: 'ignore' });
    ok(result.status === 0 ? 'installed macOS watchdog' : 'wrote macOS watchdog (start pending)');
  } else if (process.platform === 'linux') {
    const file = '/etc/systemd/system/blockio.service';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Unit]\nDescription=blockio watchdog\n\n[Service]\nExecStart="${NODE}" "${cli}" daemon\nEnvironment="BLOCKIO_HOME=${cfg}"\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=multi-user.target\n`, 'utf8');
    spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore' });
    spawnSync('systemctl', ['enable', '--now', 'blockio.service'], { stdio: 'ignore' });
    ok('installed systemd watchdog');
  } else if (IS_WIN) {
    const command = `"${NODE}" "${cli}" daemon`;
    spawnSync('schtasks', ['/Create', '/TN', 'blockio', '/TR', command, '/SC', 'ONLOGON', '/RL', 'HIGHEST', '/F'], { stdio: 'ignore' });
    spawnSync('schtasks', ['/Run', '/TN', 'blockio'], { stdio: 'ignore' });
    ok('installed Windows watchdog');
  }
}

function removeDaemon() {
  if (process.platform === 'darwin') {
    const file = '/Library/LaunchDaemons/io.blockio.agent.plist';
    spawnSync('launchctl', ['bootout', 'system/io.blockio.agent'], { stdio: 'ignore' });
    try { fs.rmSync(file, { force: true }); ok('removed macOS watchdog'); } catch (_) {}
  } else if (process.platform === 'linux') {
    spawnSync('systemctl', ['disable', '--now', 'blockio.service'], { stdio: 'ignore' });
    try { fs.rmSync('/etc/systemd/system/blockio.service', { force: true }); ok('removed systemd watchdog'); } catch (_) {}
    spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore' });
  } else if (IS_WIN) {
    spawnSync('schtasks', ['/Delete', '/TN', 'blockio', '/F'], { stdio: 'ignore' });
    ok('removed Windows watchdog');
  }
}

function startNow(cli, cfg) {
  const child = spawn(NODE, [cli, 'daemon'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, BLOCKIO_HOME: cfg },
  });
  child.unref();
  ok('watchdog running');
}

function removeShims() {
  if (IS_WIN) {
    fs.rmSync(path.join(dataDir(), 'bin', 'blockio.cmd'), { force: true });
  } else {
    for (const target of ['/usr/local/bin/blockio', path.join(realHome(), '.local', 'bin', 'blockio')]) {
      try { fs.rmSync(target, { force: true }); ok(`removed ${target}`); } catch (_) {}
    }
  }
}

function install() {
  const root = ensureSource();
  process.env.BLOCKIO_HOME = configDir();
  elevate(path.join(root, 'install.js'));

  const cli = path.join(root, 'bin', 'blockio.js');
  const cfg = configDir();
  const { cfgStore, policies } = loadModules(root);
  cfgStore.loadConfig();
  fixOwnership(root);
  fs.writeFileSync(path.join(root, '.blockio-installed'), `${VERSION}\n`, 'utf8');

  ok(`config ready: ${cfgStore.configPath()}`);
  installShim(cli);
  installDaemon(cli, cfg);

  if (ARGS.includes('--no-policy')) {
    warn('skipped browser Shorts policies (--no-policy)');
  } else {
    for (const note of policies.installPolicies()) console.log(`  ${note}`);
  }

  startNow(cli, cfg);
  ok('blockio is ready');
  console.log('\nFirst-run help:\n');
  spawnSync(NODE, [cli], { stdio: 'inherit' });
}

function uninstall() {
  const root = ensureSource();
  process.env.BLOCKIO_HOME = configDir();
  elevate(path.join(root, 'install.js'));

  const { cfgStore, policies, hosts } = loadModules(root);
  removeDaemon();
  removeShims();

  const hostsResult = hosts.removeManaged();
  if (hostsResult.ok) ok('removed hosts block');
  else warn(hostsResult.error || 'could not clean hosts');

  for (const note of policies.uninstallPolicies()) console.log(`  ${note}`);

  const marker = path.join(root, '.blockio-installed');
  if (fs.existsSync(marker) && path.resolve(root) !== path.resolve(__dirname)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(`blockio: uninstalled. Config kept at ${cfgStore.configDir()}`);
}

if (ARGS.includes('--help') || ARGS.includes('-h')) usage();
else if (ARGS.includes('--uninstall')) uninstall();
else install();
