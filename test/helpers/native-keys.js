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

function sendKeysText(key, mods) {
  return (mods.shift ? '+' : '') + (mods.alt ? '%' : '') + '^' + key;
}

function appleScriptLines(pid, key, mods) {
  const using = ['command down'].concat(mods.shift ? ['shift down'] : [], mods.alt ? ['option down'] : []);
  return [
    'tell application "System Events"',
    'set frontmost of (first process whose unix id is ' + Number(pid) + ') to true',
    'delay 0.3',
    'keystroke "' + key + '" using {' + using.join(', ') + '}',
    'end tell',
  ];
}

function pressNative(pid, key, mods = {}) {
  if (!/^[a-z,]$/.test(key)) throw new Error('pressNative takes one lowercase letter or a comma, got ' + JSON.stringify(key));
  if (MAC) {
    execFileSync('osascript', appleScriptLines(pid, key, mods).flatMap((line) => ['-e', line]), { stdio: ['ignore', 'pipe', 'pipe'] });
    return;
  }
  const script = 'Add-Type -AssemblyName Microsoft.VisualBasic; Add-Type -AssemblyName System.Windows.Forms; '
    + '[Microsoft.VisualBasic.Interaction]::AppActivate(' + Number(pid) + '); Start-Sleep -Milliseconds 300; '
    + "[System.Windows.Forms.SendKeys]::SendWait('" + sendKeysText(key, mods) + "')";
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { stdio: ['ignore', 'pipe', 'pipe'] });
}

async function launchNotes() {
  const { ALL_HINTS } = await import('../../src/renderer/hints.ts');
  const dataDir = tmpDir('notes-keys-');
  fs.writeFileSync(path.join(dataDir, 'notes.json'), JSON.stringify({ settings: { hotkey: 'Control+Alt+Shift+F7', openAtLogin: false, theme: 'light', gitEnabled: false, hintsShown: ALL_HINTS }, notes: [] }));
  const app = await electron.launch({
    executablePath: ELECTRON_PATH,
    args: [ROOT],
    env: Object.assign({}, process.env, {
      NOTES_APP_DATA_DIR: dataDir, NOTES_APP_NO_LOGIN_ITEM: '1', NOTES_APP_DRY_SPEECH: '1', NOTES_APP_DRY_PRINT: '1', NOTES_APP_DRY_NOTIFY: '1',
      NOTES_APP_DRY_DICTATE: '1', NOTES_APP_DRY_TERMINAL: '1', NOTES_APP_NO_CRAFTS: '1', NOTES_APP_NO_RECYCLE_BIN: '1',
    }),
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
    window.addEventListener('keydown', (e) => { if (e.metaKey || e.ctrlKey) window.__notesKeysSeen.push(e.key.toLowerCase()); }, true);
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
    searchText: document.getElementById('searchInput').value,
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

const stays = (obs) => [
  obs.reloaded && 'the app reloaded',
  !obs.visible && 'the window was hidden or closed',
].filter(Boolean);

const CASES = [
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
    name: 'W closes the tab and keeps the window open',
    setup: async (ctx) => {
      await ensureNote(ctx.page);
      await ctx.page.keyboard.press('ControlOrMeta+t');
      await waitUntil('a second tab', async () => (await ctx.page.locator('#tabList .tab').count()) >= 2);
    },
    key: 'w',
    check: (obs, before) => stays(obs).concat(obs.tabs < before.tabs ? [] : ['the tab stayed open (' + before.tabs + ' -> ' + obs.tabs + ')']),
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

module.exports = { launchNotes, CASES, runCase };
