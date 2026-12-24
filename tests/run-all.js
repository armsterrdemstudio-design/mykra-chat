// Runs every *test.js (and qr-roundtrip.js, if present) file in this directory as its own child process,
// one at a time, and reports a pass/fail summary. Each test file is expected to pick its own port and spawn
// its own server instance, so they never collide with each other.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const files = fs.readdirSync(__dirname)
  .filter(f => f.endsWith('test.js') || f === 'qr-roundtrip.js')
  .filter(f => f !== 'run-all.js')
  .sort();

console.log('Running ' + files.length + ' test file(s)...\n');
const results = [];
for (const f of files) {
  process.stdout.write('  ' + f + ' ... ');
  const r = spawnSync('node', [path.join(__dirname, f)], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  if (r.status === 0) { console.log('PASS'); results.push({ f, ok: true }); }
  else { console.log('FAIL (exit ' + r.status + ')\n' + (r.stdout || '') + (r.stderr || '')); results.push({ f, ok: false }); }
}
const passed = results.filter(r => r.ok).length;
console.log('\n' + passed + '/' + results.length + ' test files passed.');
process.exit(passed === results.length ? 0 : 1);
