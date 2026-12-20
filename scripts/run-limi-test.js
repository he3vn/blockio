'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const test = path.join(__dirname, '..', 'vendor', 'limi', 'test_limi.py');
for (const python of ['python3', 'python']) {
  const result = spawnSync(python, [test], { stdio: 'inherit' });
  if (result.status === 0) process.exit(0);
  if (result.error && result.error.code !== 'ENOENT') continue;
}
console.error('blockio: python3 (or python) is required for the bundled limi tests');
process.exit(1);
