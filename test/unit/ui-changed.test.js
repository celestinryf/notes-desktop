'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isUiPath, uiFiles, uiChanged } = require('../../scripts/ui-changed');
const { tmpDir } = require('../helpers/tmp');

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'ui-changed.js');
const BASE = 'a'.repeat(40);

test('renderer, editors, window code, styles, the UI tests and the dependencies count as UI', () => {
  for (const file of ['src/renderer/app.ts', 'src/editor/index.ts', 'src/docx-edit/ooxml.mts', 'src/pdf-view/index.ts', 'src/preload.js', 'src/main.mts', 'src/app-menu.mts', 'src/recycle-bin.mts', 'src/shared/themes.mts', 'assets/fonts/fonts.css', 'test/ui.test.js', 'test/helpers/native-keys.js', 'package.json', 'pnpm-lock.yaml', '.github/workflows/check.yml', 'scripts/ui-changed.js', 'anywhere/page.html', 'anywhere/look.css']) {
    assert.equal(isUiPath(file), true, file);
  }
});

test('docs, unit tests, converters, sync and the other workflows do not count as UI', () => {
  for (const file of ['README.md', 'docs/notes.md', 'test/unit/store.test.js', 'src/pdf-markdown.mts', 'src/gitSync.mts', 'src/store.mts', 'src/shared/helpers.mts', 'src/tex-compile.mts', '.github/workflows/release.yml', 'scripts/make-cask.js', 'src/renderer-notes.md']) {
    assert.equal(isUiPath(file), false, file);
  }
});

test('a folder name has to match from the start of the path', () => {
  assert.equal(isUiPath('docs/src/renderer/app.ts'), false);
  assert.equal(isUiPath('src/rendererx/app.ts'), false);
});

test('uiFiles keeps only the UI files, in order', () => {
  assert.deepEqual(uiFiles(['README.md', 'src/renderer/a.ts', 'src/store.mts', 'src/main.mts']), ['src/renderer/a.ts', 'src/main.mts']);
  assert.deepEqual(uiFiles([]), []);
});

test('a change with only non-UI files skips the UI checks and says how many files it looked at', () => {
  assert.deepEqual(uiChanged(BASE, 'HEAD', () => ['README.md', 'src/store.mts']), { ui: false, reason: 'no UI files among 2 changed' });
});

test('a change with no files at all skips the UI checks', () => {
  assert.deepEqual(uiChanged(BASE, 'HEAD', () => []), { ui: false, reason: 'no UI files among 0 changed' });
});

test('one UI file among many runs the UI checks and names it', () => {
  assert.deepEqual(uiChanged(BASE, 'HEAD', () => ['README.md', 'src/renderer/styles.css']), { ui: true, reason: 'UI files changed: src/renderer/styles.css' });
});

test('with no base commit (a new branch pushed, or a missing value) the UI checks run', () => {
  const never = () => { throw new Error('should not list files'); };
  assert.equal(uiChanged('0'.repeat(40), 'HEAD', never).ui, true);
  assert.equal(uiChanged('', 'HEAD', never).ui, true);
  assert.equal(uiChanged(undefined, 'HEAD', never).ui, true);
});

test('when git cannot compare the commits the UI checks run, and the reason says why', () => {
  const result = uiChanged(BASE, 'HEAD', () => { throw new Error('fatal: bad revision\nmore'); });
  assert.deepEqual(result, { ui: true, reason: 'git diff failed: fatal: bad revision' });
});

function repoWith(files) {
  const dir = tmpDir('notes-ui-changed-');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'README.md'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), 'changed\n');
  }
  git('add', '.');
  git('commit', '-qm', 'change');
  return { dir, base };
}

const run = (dir, ...args) => execFileSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('run from the command line in a real repo, it prints ui=false for a docs-only change', () => {
  const { dir, base } = repoWith(['README.md', 'docs/a.md']);
  assert.equal(run(dir, base, 'HEAD'), 'ui=false');
});

test('run from the command line in a real repo, it prints ui=true for a renderer change', () => {
  const { dir, base } = repoWith(['src/renderer/app.ts']);
  assert.equal(run(dir, base, 'HEAD'), 'ui=true');
});

test('run from the command line with a base git does not know, it prints ui=true', () => {
  const { dir } = repoWith(['README.md']);
  assert.equal(run(dir, BASE, 'HEAD'), 'ui=true');
});
