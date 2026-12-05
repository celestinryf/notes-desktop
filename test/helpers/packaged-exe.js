'use strict';
const fs = require('fs');
const path = require('path');

const CANDIDATES = {
  win32: [['win-unpacked', 'Notes.exe']],
  darwin: [['mac-arm64', 'Notes.app', 'Contents', 'MacOS', 'Notes'], ['mac', 'Notes.app', 'Contents', 'MacOS', 'Notes']],
  linux: [['linux-unpacked', 'notes-app']],
};

function packagedExecutable(root, platform = process.platform, exists = fs.existsSync) {
  const fromEnv = process.env.NOTES_APP_PACKAGED_EXE;
  if (fromEnv) return fromEnv;
  const tried = (CANDIDATES[platform] || []).map((parts) => path.join(root, 'release', ...parts));
  const found = tried.find((p) => exists(p));
  if (!found) throw new Error('No packaged Notes found. Run pnpm dist:dir first. Looked for: ' + (tried.join(', ') || 'nothing on ' + platform));
  return found;
}

module.exports = { packagedExecutable };
