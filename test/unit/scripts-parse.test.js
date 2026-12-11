'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIRS = ['test', path.join('test', 'helpers'), 'scripts'];
const scripts = DIRS.flatMap((dir) => fs.readdirSync(path.join(ROOT, dir)).filter((name) => name.endsWith('.js')).map((name) => path.join(dir, name)));

test('there are scripts outside the unit tests to check', () => {
  assert.ok(scripts.includes(path.join('test', 'helpers', 'native-keys.js')));
  assert.ok(scripts.includes(path.join('scripts', 'shots.js')));
});

test('every test, test helper and script outside the unit tests parses, so a suite CI runs later cannot fail on a syntax error', () => {
  const broken = scripts.map((file) => ({ file, run: spawnSync(process.execPath, ['--check', path.join(ROOT, file)], { encoding: 'utf8' }) }))
    .filter(({ run }) => run.status !== 0)
    .map(({ file, run }) => file + ': ' + run.stderr.split('\n').map((line) => line.trim()).find((line) => /Error/.test(line)));
  assert.deepEqual(broken, []);
});
