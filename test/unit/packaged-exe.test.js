'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { packagedExecutable } = require('../helpers/packaged-exe');

const ROOT = path.join(path.sep, 'repo');
const only = (...parts) => (p) => p === path.join(ROOT, 'release', ...parts);

test('finds the Windows build', () => {
  delete process.env.NOTES_APP_PACKAGED_EXE;
  assert.equal(packagedExecutable(ROOT, 'win32', only('win-unpacked', 'Notes.exe')), path.join(ROOT, 'release', 'win-unpacked', 'Notes.exe'));
});

test('prefers the Apple silicon build on a Mac, then the Intel one', () => {
  delete process.env.NOTES_APP_PACKAGED_EXE;
  const arm = path.join(ROOT, 'release', 'mac-arm64', 'Notes.app', 'Contents', 'MacOS', 'Notes');
  const intel = path.join(ROOT, 'release', 'mac', 'Notes.app', 'Contents', 'MacOS', 'Notes');
  assert.equal(packagedExecutable(ROOT, 'darwin', (p) => p === arm || p === intel), arm);
  assert.equal(packagedExecutable(ROOT, 'darwin', (p) => p === intel), intel);
});

test('an explicit path wins', () => {
  process.env.NOTES_APP_PACKAGED_EXE = '/somewhere/Notes';
  try { assert.equal(packagedExecutable(ROOT, 'win32', () => false), '/somewhere/Notes'); }
  finally { delete process.env.NOTES_APP_PACKAGED_EXE; }
});

test('says what it looked for when there is no build', () => {
  delete process.env.NOTES_APP_PACKAGED_EXE;
  assert.throws(() => packagedExecutable(ROOT, 'win32', () => false), /Run pnpm dist:dir first\. Looked for: .*win-unpacked/);
  assert.throws(() => packagedExecutable(ROOT, 'aix', () => false), /Looked for: nothing on aix/);
});
