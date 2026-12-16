'use strict';
const { execFileSync } = require('child_process');

const UI_DIRS = [
  'src/renderer/',
  'src/editor/',
  'src/code/',
  'src/docx-edit/',
  'src/docx-view/',
  'src/pdf-view/',
  'assets/',
  'test/helpers/',
];

const UI_FILES = new Set([
  'src/preload.js',
  'src/main.mts',
  'src/app-menu.mts',
  'src/window-input.mts',
  'src/ghost-windows.mts',
  'src/page-host.mts',
  'src/craft-host.mts',
  'src/stickies.mts',
  'src/recycle-bin.mts',
  'src/shared/menu-commands.mts',
  'src/shared/primary-key.mts',
  'src/shared/themes.mts',
  'test/ui.test.js',
  'test/native-keys.test.js',
  'test/mac-dictation.test.js',
  'test/mac-trash.test.js',
  'scripts/build-renderer.js',
  'scripts/shots.js',
  'scripts/mac-menu-shots.js',
  'scripts/ui-changed.js',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.github/workflows/check.yml',
]);

const NO_BASE = /^0*$/;

function isUiPath(file) {
  return UI_FILES.has(file) || UI_DIRS.some((dir) => file.startsWith(dir)) || /\.(html|css)$/.test(file);
}

function uiFiles(files) {
  return files.filter(isUiPath);
}

function changedFiles(base, head) {
  return execFileSync('git', ['diff', '--name-only', base + '...' + head], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

function uiChanged(base, head, listFiles = changedFiles) {
  if (!base || NO_BASE.test(base)) return { ui: true, reason: 'no base commit to compare with' };
  let files;
  try {
    files = listFiles(base, head);
  } catch (err) {
    return { ui: true, reason: 'git diff failed: ' + (err instanceof Error ? err.message.split('\n')[0] : String(err)) };
  }
  const matched = uiFiles(files);
  return matched.length ? { ui: true, reason: 'UI files changed: ' + matched.join(', ') } : { ui: false, reason: 'no UI files among ' + files.length + ' changed' };
}

if (require.main === module) {
  const [base, head = 'HEAD'] = process.argv.slice(2);
  const result = uiChanged(base, head);
  console.error(result.reason);
  console.log('ui=' + result.ui);
}

module.exports = { isUiPath, uiFiles, uiChanged };
