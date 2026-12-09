'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { scripts } = require('../../package.json');
const { git } = require('../helpers/git-repos');

const ROOT = path.join(__dirname, '..', '..');
const ELECTRON_UTILITY_PROCESS = 'src/index-process.mts';

test('each unit test process ends on its own, because process.exit can hang Node 24 for good while V8 compiles in the background', () => {
  assert.match(scripts.test, /^node --test\b.* "test\/unit\/\*\*\/\*\.test\.js"$/);
  assert.doesNotMatch(scripts.test, /--test-force-exit/);
});

test('no code that plain Node can run calls process.exit, so none can hang Node 24 at exit; only the search index process, which runs inside Electron where that hang cannot happen, may', () => {
  const files = execFileSync(git.file, ['ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs', '*.ts', '*.cts', '*.mts'], { cwd: ROOT, env: git.env, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.includes('scripts/make-cask.js') && files.includes('src/store.mts') && files.includes(ELECTRON_UTILITY_PROCESS), files.length + ' files');
  const exiting = files.filter((f) => /\bprocess\.exit\s*\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepEqual(exiting, [ELECTRON_UTILITY_PROCESS]);
});
