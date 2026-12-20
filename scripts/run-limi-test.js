'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const test = path.join(__dirname, '..', 'vendor', 'limi', 'test_limi.py');

// limi is the bundled macOS tool; fcntl and its DNS paths do not exist on Windows.
if (process.platform === 'win32') {
  console.log('• skipping macOS-only limi tests on Windows');
  process.exit(0);
}

for (const python of ['python3', 'python']) {
  const result = spawnSync(python, [test], { stdio: 'inherit' });
  if (result.status === 0) process.exit(0);
  if (result.error && result.error.code !== 'ENOENT') continue;
}
console.error('blockio: python3 (or python) is required for the bundled limi tests');
process.exit(1);
