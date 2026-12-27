#!/usr/bin/env node
// Syntax check every server module and browser script with Node itself. No dependencies.
//   npm run check
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [join(ROOT, 'vite.config.js')];

function collect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) files.push(full);
  }
}
collect(join(ROOT, 'server'));
collect(join(ROOT, 'js'));
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failed += 1;
    process.stderr.write(relative(ROOT, file) + '\n' + (result.stderr || result.stdout || '') + '\n');
  }
}
if (failed) {
  console.error('check failed: ' + failed + ' of ' + files.length + ' files');
  process.exit(1);
}
console.log('check passed: ' + files.length + ' files');
