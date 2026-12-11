'use strict';
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { launchNotes, focusMainWindow, ensureNote, waitUntil } = require('../test/helpers/native-keys');

const MENUS = ['File', 'Edit', 'View'];
const OPEN_MS = 1500;
const OPENER_WAIT_MS = 5000;
const AFTER_CLOSE_MS = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inNotesProcess(pid, lines) {
  return ['tell application "System Events"', 'tell (first process whose unix id is ' + Number(pid) + ')', ...lines, 'end tell', 'end tell'].flatMap((line) => ['-e', line]);
}

function exited(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    const timer = setTimeout(() => { child.kill(); resolve(); }, OPENER_WAIT_MS);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function shootMenu(pid, menu, file) {
  const opener = spawn('osascript', inNotesProcess(pid, ['set frontmost to true', 'click menu bar item "' + menu + '" of menu bar 1']), { stdio: 'ignore' });
  await sleep(OPEN_MS);
  execFileSync('screencapture', ['-x', file]);
  execFileSync('osascript', ['-e', 'tell application "System Events" to key code 53']);
  await exited(opener);
  await sleep(AFTER_CLOSE_MS);
}

async function showNotes(app) {
  await focusMainWindow(app);
  await waitUntil('Notes is on screen', () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()));
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('The menu bar shots need macOS.');
  const out = path.resolve(process.argv[2] || 'menu-shots');
  fs.mkdirSync(out, { recursive: true });
  const ctx = await launchNotes();
  try {
    await ensureNote(ctx.page);
    for (const menu of MENUS) {
      const name = 'menu-' + menu.toLowerCase() + '.png';
      const present = await ctx.app.evaluate(({ Menu }, label) => { const bar = Menu.getApplicationMenu(); return !!bar && bar.items.some((m) => m.label === label); }, menu);
      if (!present) { console.log('This build has no ' + menu + ' menu, so there is no ' + name); continue; }
      await showNotes(ctx.app);
      await shootMenu(ctx.pid, menu, path.join(out, name));
      console.log('Saved ' + name);
    }
  } finally {
    await ctx.close();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
