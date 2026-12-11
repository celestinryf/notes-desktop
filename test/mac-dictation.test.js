'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const { launchNotes, focusMainWindow, ensureNote, waitUntil } = require('./helpers/native-keys');

const MAC = process.platform === 'darwin';
const SHOTS = process.env.DICTATION_SHOTS || '';

const dictationRunning = () => spawnSync('pgrep', ['-x', 'DictationIM']).status === 0;
const screenshot = (name) => { if (SHOTS) spawnSync('screencapture', ['-x', path.join(SHOTS, name)]); };

test('Dictate in the More menu starts the dictation built into macOS', { skip: !MAC && 'runs on darwin only', timeout: 60000 }, async (t) => {
  spawnSync('pkill', ['-x', 'DictationIM']);
  await waitUntil('macOS dictation is not running yet', async () => !dictationRunning(), 10000);
  const ctx = await launchNotes({ NOTES_APP_DRY_DICTATE: '' });
  t.after(async () => {
    const stuck = await ctx.close();
    assert.equal(stuck, false, 'Notes quits by itself; it had to be killed');
  });
  await ensureNote(ctx.page);
  await focusMainWindow(ctx.app);
  await ctx.page.click('#moreBtn');
  screenshot('dictate-before.png');
  await ctx.page.click('#dictateBtn');
  await waitUntil('macOS dictation started', async () => dictationRunning(), 10000);
  await ctx.page.waitForSelector('#toast:not(.hidden)');
  assert.match(await ctx.page.textContent('#toast'), /^Mac dictation: speak once the microphone shows/);
  screenshot('dictate-after.png');
});
