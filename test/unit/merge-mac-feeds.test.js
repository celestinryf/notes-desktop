'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { mergeMacFeeds } = require('../../scripts/merge-mac-feeds');
const { tmpDir } = require('../helpers/tmp');

const feed = (version, arch, date = '2026-12-05T10:39:37.684Z') => [
  'version: ' + version,
  'files:',
  '  - url: Notes-' + version + '-mac-' + arch + '.zip',
  '    sha512: ' + arch + 'zip==',
  '    size: 10',
  '  - url: Notes-' + version + '-mac-' + arch + '.dmg',
  '    sha512: ' + arch + 'dmg==',
  '    size: 11',
  'path: Notes-' + version + '-mac-' + arch + '.zip',
  'sha512: ' + arch + 'zip==',
  "releaseDate: '" + date + "'",
  '',
].join('\n');

test('the merged feed lists both chips, keeping the first feed\'s path and date', () => {
  const merged = mergeMacFeeds(feed('1.2.0', 'arm64'), feed('1.2.0', 'x64', '2026-12-06T00:00:00.000Z'));
  assert.equal(merged, [
    'version: 1.2.0',
    'files:',
    '  - url: Notes-1.2.0-mac-arm64.zip', '    sha512: arm64zip==', '    size: 10',
    '  - url: Notes-1.2.0-mac-arm64.dmg', '    sha512: arm64dmg==', '    size: 11',
    '  - url: Notes-1.2.0-mac-x64.zip', '    sha512: x64zip==', '    size: 10',
    '  - url: Notes-1.2.0-mac-x64.dmg', '    sha512: x64dmg==', '    size: 11',
    'path: Notes-1.2.0-mac-arm64.zip',
    'sha512: arm64zip==',
    "releaseDate: '2026-12-05T10:39:37.684Z'",
    '',
  ].join('\n'));
});

test('Windows line endings are read the same', () => {
  const merged = mergeMacFeeds(feed('1.0.0', 'arm64').replace(/\n/g, '\r\n'), feed('1.0.0', 'x64'));
  assert.match(merged, /Notes-1\.0\.0-mac-x64\.zip/);
  assert.doesNotMatch(merged, /\r/);
});

test('feeds of different versions are refused', () => {
  assert.throws(() => mergeMacFeeds(feed('1.0.0', 'arm64'), feed('1.0.1', 'x64')), /different versions: 1\.0\.0 and 1\.0\.1/);
});

test('a feed without a version or a files list is refused', () => {
  assert.throws(() => mergeMacFeeds('files:\n  - url: a\n', feed('1.0.0', 'x64')), /no version/);
  assert.throws(() => mergeMacFeeds('version: 1.0.0\npath: a\n', feed('1.0.0', 'x64')), /no files: list/);
});

test('the script writes the merged feed and refuses too few arguments', () => {
  const dir = tmpDir('notes-feeds-');
  const a = path.join(dir, 'a.yml');
  const b = path.join(dir, 'b.yml');
  const out = path.join(dir, 'latest-mac.yml');
  fs.writeFileSync(a, feed('2.0.0', 'arm64'));
  fs.writeFileSync(b, feed('2.0.0', 'x64'));
  const script = path.join(__dirname, '..', '..', 'scripts', 'merge-mac-feeds.js');
  execFileSync(process.execPath, [script, out, a, b]);
  assert.equal(fs.readFileSync(out, 'utf8'), mergeMacFeeds(feed('2.0.0', 'arm64'), feed('2.0.0', 'x64')));
  assert.throws(() => execFileSync(process.execPath, [script, out, a], { stdio: 'pipe' }), (err) => err.status === 2);
});
