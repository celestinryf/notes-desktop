'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { _electron: electron } = require('playwright-core');
const { tmpDir } = require('./tmp');
const { quitApp } = require('./quit-app');

const ROOT = path.resolve(__dirname, '..', '..');
const ELECTRON_PATH = require('electron');
const MAC = process.platform === 'darwin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SETTLE_MS = 1500;

async function waitUntil(label, check, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}

const BACKSPACE = 'backspace';
const MAC_BACKSPACE_CODE = 51;

function sendKeysText(key, mods) {
  return (mods.shift ? '+' : '') + (mods.alt ? '%' : '') + '^' + (key === BACKSPACE ? '{BACKSPACE}' : key);
}

function appleScriptLines(pid, key, mods) {
  const using = (mods.macKeys || ['command']).concat(mods.shift ? ['shift'] : [], mods.alt ? ['option'] : []).map((k) => k + ' down');
  return [
    'tell application "System Events"',
    'set frontmost of (first process whose unix id is ' + Number(pid) + ') to true',
    'delay 0.3',
    (key === BACKSPACE ? 'key code ' + MAC_BACKSPACE_CODE : 'keystroke "' + key + '"') + ' using {' + using.join(', ') + '}',
    'end tell',
  ];
}

function pressNative(pid, key, mods = {}) {
  if (!/^[a-z,]$/.test(key) && key !== BACKSPACE) throw new Error('pressNative takes one lowercase letter, a comma or backspace, got ' + JSON.stringify(key));
  if (MAC) {
    execFileSync('osascript', appleScriptLines(pid, key, mods).flatMap((line) => ['-e', line]), { stdio: ['ignore', 'pipe', 'pipe'] });
    return;
  }
  const script = 'Add-Type -AssemblyName Microsoft.VisualBasic; Add-Type -AssemblyName System.Windows.Forms; '
    + '[Microsoft.VisualBasic.Interaction]::AppActivate(' + Number(pid) + '); Start-Sleep -Milliseconds 300; '
    + "[System.Windows.Forms.SendKeys]::SendWait('" + sendKeysText(key, mods) + "')";
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'] });
}

async function launchNotes(envOverrides = {}) {
  const { ALL_HINTS } = await import('../../src/renderer/hints.ts');
  const dataDir = tmpDir('notes-keys-');
  fs.writeFileSync(path.join(dataDir, 'notes.json'), JSON.stringify({ settings: { hotkey: 'Control+Alt+Shift+F7', openAtLogin: false, theme: 'light', gitEnabled: false, hintsShown: ALL_HINTS }, notes: [] }));
  const app = await electron.launch({
    executablePath: ELECTRON_PATH,
    args: [ROOT],
    env: Object.assign({}, process.env, {
      NOTES_APP_DATA_DIR: dataDir, NOTES_APP_NO_LOGIN_ITEM: '1', NOTES_APP_DRY_SPEECH: '1', NOTES_APP_DRY_PRINT: '1', NOTES_APP_DRY_NOTIFY: '1',
      NOTES_APP_DRY_DICTATE: '1', NOTES_APP_DRY_TERMINAL: '1', NOTES_APP_NO_CRAFTS: '1', NOTES_APP_NO_RECYCLE_BIN: '1',
    }, envOverrides),
  });
  const page = await app.firstWindow();
  await page.waitForSelector('#app');
  const pid = app.process().pid;
  return { app, page, pid, dataDir, close: () => quitApp(app) };
}

async function focusMainWindow(app) {
  await app.evaluate(({ app: a, BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w.isMinimized()) w.restore();
    w.show();
    if (process.platform === 'darwin') a.focus({ steal: true });
    w.focus();
  });
}

async function markPage(page) {
  await page.evaluate(() => {
    window.__notesKeysMarker = true;
    window.__notesKeysSeen = [];
    if (window.__notesKeysListening) return;
    window.__notesKeysListening = true;
    window.addEventListener('keydown', (e) => { if (e.metaKey || e.ctrlKey || e.altKey) window.__notesKeysSeen.push(/^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key.toLowerCase()); }, true);
  });
}

async function observe(app, page) {
  await sleep(SETTLE_MS);
  await page.waitForSelector('#app');
  const win = await app.evaluate(async ({ BrowserWindow, clipboard }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return { visible: w.isVisible(), minimized: w.isMinimized(), clipboard: await clipboard.readText() };
  });
  const dom = await page.evaluate(() => ({
    reloaded: window.__notesKeysMarker !== true,
    seen: Array.isArray(window.__notesKeysSeen) ? window.__notesKeysSeen.slice() : [],
    tabs: document.querySelectorAll('#tabList .tab').length,
    replaceOpen: !document.getElementById('replaceRow').classList.contains('hidden'),
    settingsOpen: document.getElementById('settingsDialog').open,
    findOpen: !document.getElementById('findBar').classList.contains('hidden'),
    matchCase: document.getElementById('findCaseBtn').getAttribute('aria-pressed') === 'true',
    searchText: document.getElementById('searchInput').value,
<<<<<<< HEAD
    bodyText: (document.querySelector('#richEditor .ProseMirror') || {}).textContent || '',
    sourceShown: !document.getElementById('bodyInput').classList.contains('hidden'),
=======
    trashCount: Number(document.getElementById('countTrash').textContent) || 0,
>>>>>>> 70c56bf (feat(mac): send trashed file notes to the macOS Trash, and Cmd+Backspace trashes)
  }));
  return Object.assign(win, dom);
}

async function newNoteWithText(page, text) {
  await page.keyboard.press('ControlOrMeta+n');
  await page.waitForSelector('#titleInput');
  await page.fill('#titleInput', text);
}

async function ensureNote(page) {
  if (!(await page.isVisible('#titleInput'))) await newNoteWithText(page, 'Keys note');
}

<<<<<<< HEAD
async function typeTwoStepsInBody(page) {
  await newNoteWithText(page, 'Undo note');
  await page.click('#richEditor .ProseMirror');
  await page.keyboard.type('first');
  await sleep(1200);
  await page.keyboard.type(' second');
  await waitUntil('both steps are in the body', async () => (await page.textContent('#richEditor .ProseMirror')) === 'first second');
=======
async function noteOutsideTextBoxes(ctx) {
  await newNoteWithText(ctx.page, 'Trash by key');
  await ctx.page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
>>>>>>> 70c56bf (feat(mac): send trashed file notes to the macOS Trash, and Cmd+Backspace trashes)
}

async function openSettings(page) {
  await page.keyboard.press('ControlOrMeta+,');
  await page.waitForSelector('#settingsDialog[open]');
}

async function closeDialogs(page) {
  await page.evaluate(() => { document.querySelectorAll('dialog[open]').forEach((d) => d.close()); });
}

async function typeInSearchBox(ctx, text, clipboardText) {
  await ctx.page.fill('#searchInput', text);
  await ctx.page.focus('#searchInput');
  await ctx.app.evaluate(({ clipboard }, t) => clipboard.writeText(t), clipboardText);
}

async function pasteIntoSearchBox(ctx, text) {
  await typeInSearchBox(ctx, '', text);
  await focusMainWindow(ctx.app);
  pressNative(ctx.pid, 'v');
  await waitUntil('the paste landed', async () => (await ctx.page.inputValue('#searchInput')) === text);
}

async function clearSearchBox(ctx) {
  await ctx.page.fill('#searchInput', '');
}

async function closeFindBar(page) {
  await page.evaluate(() => { if (!document.getElementById('findBar').classList.contains('hidden')) document.getElementById('titleInput').focus(); });
  await page.keyboard.press('Escape').catch(() => {});
}

async function leaveFullScreen(app) {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(false));
  await waitUntil('the window left full screen', () => app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isFullScreen()), 10000);
  await sleep(SETTLE_MS);
}

const stays = (obs) => [
  obs.reloaded && 'the app reloaded',
  !obs.visible && 'the window was hidden or closed',
].filter(Boolean);

const CASES = [
  {
    name: 'Cmd+Backspace outside a text box on a Mac moves the open note to the trash',
    platform: 'darwin',
    setup: noteOutsideTextBoxes,
    key: BACKSPACE,
    check: (obs, before) => stays(obs).concat(obs.trashCount === before.trashCount + 1 ? [] : ['the trash went from ' + before.trashCount + ' to ' + obs.trashCount + ' notes']),
  },
  {
    name: 'R with no web page open reloads nothing',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'r',
    check: (obs) => stays(obs),
  },
  {
    name: 'Shift+R (read aloud) reloads nothing',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'r',
    mods: { shift: true },
    check: (obs) => stays(obs),
  },
  {
    name: 'R in the settings dialog reloads nothing',
    setup: (ctx) => openSettings(ctx.page),
    key: 'r',
    check: (obs) => stays(obs),
    cleanup: (ctx) => closeDialogs(ctx.page),
  },
  {
    name: 'W in the settings dialog keeps the window open',
    setup: (ctx) => openSettings(ctx.page),
    key: 'w',
    check: (obs) => stays(obs),
    cleanup: (ctx) => closeDialogs(ctx.page),
  },
  {
    name: 'H opens find and replace and keeps the window open',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'h',
    check: (obs) => stays(obs).concat(obs.replaceOpen ? [] : ['the replace row did not open']),
    cleanup: (ctx) => closeFindBar(ctx.page),
  },
  {
    name: 'Control+H on a Mac leaves find and replace closed',
    platform: 'darwin',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'h',
    mods: { macKeys: ['control'] },
    check: (obs) => stays(obs).concat(obs.replaceOpen ? ['Control+H opened the replace row'] : []),
    cleanup: (ctx) => closeFindBar(ctx.page),
  },
  {
    name: 'Control+Cmd+F on a Mac leaves find closed',
    platform: 'darwin',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'f',
    mods: { macKeys: ['control', 'command'] },
    check: (obs) => stays(obs).concat(obs.findOpen ? ['Control+Cmd+F opened find'] : []),
    cleanup: async (ctx) => { await leaveFullScreen(ctx.app); await closeFindBar(ctx.page); },
  },
  {
    name: 'Option+C on a Mac turns on match case in the find bar',
    platform: 'darwin',
    setup: async (ctx) => {
      await ensureNote(ctx.page);
      await ctx.page.keyboard.press('Meta+f');
      await ctx.page.waitForSelector('#findBar:not(.hidden)');
    },
    key: 'c',
    mods: { macKeys: ['option'] },
    check: (obs, before) => stays(obs).concat(!before.matchCase && obs.matchCase ? [] : ['match case went from ' + before.matchCase + ' to ' + obs.matchCase]),
    cleanup: async (ctx) => { await ctx.page.click('#findCaseBtn'); await closeFindBar(ctx.page); },
  },
  {
    name: 'W closes the tab and keeps the window open',
    setup: async (ctx) => {
      await ensureNote(ctx.page);
      await ctx.page.keyboard.press('ControlOrMeta+t');
      await waitUntil('a second tab', async () => (await ctx.page.locator('#tabList .tab').count()) >= 2);
    },
    key: 'w',
    check: (obs, before) => stays(obs).concat(obs.tabs === before.tabs - 1 ? [] : ['one tab should close (' + before.tabs + ' -> ' + obs.tabs + ')']),
  },
  {
    name: 'T opens exactly one tab, so the page and the menu never both run it',
    setup: (ctx) => ensureNote(ctx.page),
    key: 't',
    check: (obs, before) => stays(obs).concat(obs.tabs === before.tabs + 1 ? [] : ['one tab should open (' + before.tabs + ' -> ' + obs.tabs + ')']),
    cleanup: (ctx) => ctx.page.keyboard.press('ControlOrMeta+w'),
  },
  {
    name: 'T in the settings dialog opens no tab, from the page or the menu',
    setup: (ctx) => openSettings(ctx.page),
    key: 't',
    check: (obs, before) => stays(obs).concat(obs.tabs === before.tabs ? [] : ['a tab opened behind the dialog (' + before.tabs + ' -> ' + obs.tabs + ')']),
    cleanup: (ctx) => closeDialogs(ctx.page),
  },
  {
    name: 'E switches between source and rendered view once, so the page and the menu never both toggle it',
    setup: (ctx) => ensureNote(ctx.page),
    key: 'e',
    check: (obs, before) => stays(obs).concat(obs.sourceShown !== before.sourceShown ? [] : ['the view did not switch, or switched twice']),
    cleanup: (ctx) => ctx.page.keyboard.press('ControlOrMeta+e'),
  },
  {
    name: 'Z undoes one typing step in the note body, not two',
    setup: (ctx) => typeTwoStepsInBody(ctx.page),
    key: 'z',
    check: (obs) => stays(obs).concat(obs.bodyText === 'first' ? [] : ['the body holds ' + JSON.stringify(obs.bodyText)]),
  },
  {
    name: 'select all and copy still work in a text box',
    setup: (ctx) => typeInSearchBox(ctx, 'copy me', ''),
    keys: ['a', 'c'],
    check: (obs) => stays(obs).concat(obs.clipboard === 'copy me' ? [] : ['the clipboard holds ' + JSON.stringify(obs.clipboard)]),
    cleanup: clearSearchBox,
  },
  {
    name: 'paste still works in a text box',
    setup: (ctx) => typeInSearchBox(ctx, '', 'pasted text'),
    keys: ['v'],
    check: (obs) => stays(obs).concat(obs.searchText === 'pasted text' ? [] : ['the box holds ' + JSON.stringify(obs.searchText)]),
    cleanup: clearSearchBox,
  },
  {
    name: 'undo still works in a text box',
    setup: (ctx) => pasteIntoSearchBox(ctx, 'undo me'),
    key: 'z',
    check: (obs) => stays(obs).concat(obs.searchText === '' ? [] : ['the box holds ' + JSON.stringify(obs.searchText)]),
    cleanup: clearSearchBox,
  },
];

async function runCase(ctx, c) {
  if (c.setup) await c.setup(ctx);
  await focusMainWindow(ctx.app);
  await markPage(ctx.page);
  const before = await observe(ctx.app, ctx.page);
  const keys = c.keys || [c.key];
  for (const key of keys) pressNative(ctx.pid, key, c.mods || {});
  const after = await observe(ctx.app, ctx.page);
  const failures = c.check(after, before);
  if (!after.reloaded && !keys.every((k) => after.seen.includes(k))) failures.push('the page never saw the key, so the keystroke did not arrive');
  if (c.cleanup) await c.cleanup(ctx).catch(() => {});
  return { failures, before, after };
}

module.exports = { launchNotes, focusMainWindow, ensureNote, waitUntil, CASES, runCase };
