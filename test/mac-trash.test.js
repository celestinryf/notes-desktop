'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { launchNotes, waitUntil } = require('./helpers/native-keys');
const { waitForToast } = require('./helpers/toast');
const { readLibrary } = require('../src/store.mts');

const MAC = process.platform === 'darwin';
const TITLE = 'Trash test ' + Date.now();

function removeFromTrash() {
  const trash = path.join(os.homedir(), '.Trash');
  let names;
  try { names = fs.readdirSync(trash); } catch (_) { return; }
  for (const name of names) if (name.startsWith(TITLE)) fs.rmSync(path.join(trash, name), { force: true });
}

test('a file note trashed on a Mac goes to the macOS Trash, and Notes either brings it back or says where it went', { skip: !MAC && 'runs on darwin only', timeout: 60000 }, async (t) => {
  const ctx = await launchNotes({ NOTES_APP_NO_RECYCLE_BIN: '' });
  t.after(async () => {
    removeFromTrash();
    const stuck = await ctx.close();
    assert.equal(stuck, false, 'Notes quits by itself; it had to be killed');
  });
  const noteNow = () => (readLibrary(ctx.dataDir) || { notes: [] }).notes.find((n) => n.title === TITLE);

  await ctx.page.keyboard.press('Meta+n');
  await ctx.page.waitForSelector('#titleInput');
  await ctx.page.fill('#titleInput', TITLE);
  await waitUntil('the note is saved as a file', () => { const n = noteNow(); return !!n && !!n.filePath && fs.existsSync(n.filePath); }, 10000);
  const file = noteNow().filePath;

  await ctx.page.keyboard.press('Meta+Shift+Backspace');
  const toast = await waitForToast(ctx.page, /^Moved "Trash test \d+" to the Trash|^Sent "Trash test \d+" to the Trash\. Restore it from there if you need it back\./);
  await waitUntil('the file left the notes folder', () => !fs.existsSync(file), 10000);
  const trashed = noteNow();
  const trashReadable = (() => { try { fs.readdirSync(path.join(os.homedir(), '.Trash')); return true; } catch (_) { return false; } })();
  assert.equal(!!trashed, trashReadable, trashReadable ? 'the Trash can be read, so Notes must find the file there' : 'the Trash cannot be read, so Notes must say where the file went');

  if (trashed) {
    assert.match(toast, /^Moved "Trash test \d+" to the Trash/);
    assert.match(trashed.filePath, /\/\.Trash\/[^/]+$/);
    assert.ok(fs.existsSync(trashed.filePath), 'the file is in the Trash where Notes says');
    await ctx.page.evaluate((id) => window.notesApi.notes.restore(id), trashed.id);
    await waitUntil('the file is back in the notes folder', () => fs.existsSync(file), 10000);
    assert.ok(!fs.existsSync(trashed.filePath), 'nothing is left in the Trash');
    t.diagnostic('Notes found the file in the Trash and brought it back');
  } else {
    assert.match(toast, /^Sent "Trash test \d+" to the Trash\. Restore it from there if you need it back\./);
    t.diagnostic('Notes could not read the Trash, so it said where the file went');
  }
});
