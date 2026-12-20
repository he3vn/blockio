'use strict';

const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

// When install.js is re-executed with sudo, keep using the invoking user's paths.
function realHome() {
  if (process.env.BLOCKIO_USER_HOME) return path.resolve(process.env.BLOCKIO_USER_HOME);
  const sudoUser = process.env.SUDO_USER;
  if (sudoUser === 'root') return process.platform === 'darwin' ? '/var/root' : '/root';
  if (sudoUser) return homeForUser(sudoUser) || os.homedir();
  return os.homedir();
}

function configHome() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(realHome(), 'AppData', 'Roaming');
  }
  return process.env.XDG_CONFIG_HOME || path.join(realHome(), '.config');
}

function dataHome() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA || path.join(realHome(), 'AppData', 'Local');
  }
  if (process.platform === 'darwin') {
    return path.join(realHome(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(realHome(), '.local', 'share');
}

module.exports = { realHome, configHome, dataHome, homeForUser };
