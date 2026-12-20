'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blockio-install-test-'));
const appDir = path.join(tmp, 'app');
const cfgDir = path.join(tmp, 'config');
const hostsFile = path.join(tmp, 'hosts');
const policyRoot = path.join(tmp, 'policies');
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(policyRoot, { recursive: true });
fs.writeFileSync(hostsFile, '# BEGIN limi-managed — do not edit\n0.0.0.0 old.example\n# END limi-managed\n127.0.0.1 localhost\n', 'utf8');

process.env.BLOCKIO_APP_DIR = appDir;
process.env.BLOCKIO_HOME = cfgDir;
process.env.BLOCKIO_HOSTS_FILE = hostsFile;
process.env.BLOCKIO_POLICY_ROOT = policyRoot;
process.env.BLOCKIO_SKIP_ELEVATE = '1';
process.env.BLOCKIO_SKIP_DAEMON = '1';
process.env.BLOCKIO_SKIP_SHIM = '1';
process.env.BLOCKIO_SKIP_HELP = '1';

const installer = require('../install');

assert.strictEqual(installer.appDir(), appDir);
installer.install();

assert(installer.hasSource(appDir), 'installer did not place source in app dir');
assert(fs.existsSync(path.join(appDir, '.blockio-installed')), 'missing install marker');
assert(fs.existsSync(path.join(cfgDir, 'config.json')), 'missing config');
assert(fs.existsSync(path.join(cfgDir, 'policy-backup.json')), 'policies were not backed up');

// The installer must not disturb an existing limi hosts block.
assert(fs.readFileSync(hostsFile, 'utf8').includes('# BEGIN limi-managed'));

installer.uninstall();

assert(!fs.existsSync(appDir), 'uninstall did not remove the app dir');
assert(fs.existsSync(path.join(cfgDir, 'config.json')), 'uninstall removed the config');
assert(!fs.existsSync(path.join(cfgDir, 'policy-backup.json')), 'policy backup was not consumed');
assert(fs.readFileSync(hostsFile, 'utf8').includes('# BEGIN limi-managed'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ blockio installer sandbox test passed');
