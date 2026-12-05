'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { caskText, sha256Of } = require('../../scripts/make-cask');
const { tmpDir } = require('../helpers/tmp');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

test('the cask pins the version and both chips\' checksums and points at the release zips', () => {
  const text = caskText({ version: '1.2.3', arm: A, intel: B });
  assert.match(text, /^cask "notes" do$/m);
  assert.match(text, /^ {2}version "1\.2\.3"$/m);
  assert.match(text, new RegExp('sha256 arm: {3}"' + A + '",\n {9}intel: "' + B + '"'));
  assert.match(text, /url "https:\/\/github\.com\/celestinryf\/notes-desktop\/releases\/download\/v#\{version\}\/Notes-#\{version\}-mac-#\{arch\}\.zip"/);
  assert.match(text, /arch arm: "arm64", intel: "x64"/);
});

test('the cask tells Homebrew that Notes updates itself, and clears quarantine after install', () => {
  const text = caskText({ version: '1.0.0', arm: A, intel: B });
  assert.match(text, /^ {2}auto_updates true$/m);
  assert.match(text, /system_command "\/usr\/bin\/xattr", args: \["-dr", "com\.apple\.quarantine", "#\{appdir\}\/Notes\.app"\]/);
  assert.match(text, /^ {2}app "Notes\.app"$/m);
});

test('the cask ends with end and a newline', () => {
  assert.ok(caskText({ version: '1.0.0', arm: A, intel: B }).endsWith('\nend\n'));
});

test('a pre-release version is accepted; anything else is refused', () => {
  assert.match(caskText({ version: '2.0.0-beta.1', arm: A, intel: B }), /version "2\.0\.0-beta\.1"/);
  for (const v of ['v1.0.0', '1.0', '', '1.0.0"; system "x']) assert.throws(() => caskText({ version: v, arm: A, intel: B }), /not a release version/);
});

test('a checksum that is not a SHA-256 is refused, naming the chip', () => {
  assert.throws(() => caskText({ version: '1.0.0', arm: 'xyz', intel: B }), /SHA-256 for arm/);
  assert.throws(() => caskText({ version: '1.0.0', arm: A, intel: B.toUpperCase() }), /SHA-256 for intel/);
});

test('the script hashes the two zips and prints the cask; too few arguments exit 2', () => {
  const dir = tmpDir('notes-cask-');
  const arm = path.join(dir, 'arm.zip');
  const intel = path.join(dir, 'intel.zip');
  fs.writeFileSync(arm, 'arm bytes');
  fs.writeFileSync(intel, 'intel bytes');
  assert.equal(sha256Of(arm), crypto.createHash('sha256').update('arm bytes').digest('hex'));
  const script = path.join(__dirname, '..', '..', 'scripts', 'make-cask.js');
  const out = execFileSync(process.execPath, [script, '1.0.0', arm, intel], { encoding: 'utf8' });
  assert.equal(out, caskText({ version: '1.0.0', arm: sha256Of(arm), intel: sha256Of(intel) }));
  assert.throws(() => execFileSync(process.execPath, [script, '1.0.0', arm], { stdio: 'pipe' }), (err) => err.status === 2);
});
