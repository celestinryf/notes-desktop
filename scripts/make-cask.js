'use strict';
const fs = require('fs');
const crypto = require('crypto');

const SHA256 = /^[0-9a-f]{64}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function caskText({ version, arm, intel }) {
  if (!VERSION.test(version)) throw new Error('not a release version: ' + version);
  for (const [name, sum] of [['arm', arm], ['intel', intel]]) if (!SHA256.test(sum)) throw new Error('not a SHA-256 for ' + name + ': ' + sum);
  return [
    'cask "notes" do',
    '  arch arm: "arm64", intel: "x64"',
    '',
    '  version "' + version + '"',
    '  sha256 arm:   "' + arm + '",',
    '         intel: "' + intel + '"',
    '',
    '  url "https://github.com/celestinryf/notes-desktop/releases/download/v#{version}/Notes-#{version}-mac-#{arch}.zip"',
    '  name "Notes"',
    '  desc "Notes app that lives in the menu bar and opens with a global hotkey"',
    '  homepage "https://github.com/celestinryf/notes-desktop"',
    '',
    '  auto_updates true',
    '',
    '  app "Notes.app"',
    '',
    '  postflight do',
    '    system_command "/usr/bin/xattr", args: ["-dr", "com.apple.quarantine", "#{appdir}/Notes.app"]',
    '  end',
    '',
    '  zap trash: [',
    '    "~/Library/Application Support/Notes",',
    '    "~/Library/Application Support/notes-app",',
    '  ]',
    'end',
    '',
  ].join('\n');
}

function sha256Of(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

if (require.main === module) {
  const [version, armZip, intelZip] = process.argv.slice(2);
  if (!version || !armZip || !intelZip) { console.error('usage: make-cask.js <version> <arm64.zip> <x64.zip>'); process.exitCode = 2; }
  else process.stdout.write(caskText({ version, arm: sha256Of(armZip), intel: sha256Of(intelZip) }));
}

module.exports = { caskText, sha256Of };
