'use strict';
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');
const { Document, Packer, Paragraph } = require('docx');
const { tmpDir } = require('./helpers/tmp');
const { packagedExecutable } = require('./helpers/packaged-exe');

const ROOT = path.resolve(__dirname, '..');
const dataDir = tmpDir('notes-packaged-');
const notesDir = path.join(dataDir, 'Notes');
const wordFile = path.join(tmpDir('notes-packaged-word-'), 'Packaged check.docx');
const WORD_TEXT = 'quokkapackaged';
const NOTE_TEXT = 'wombatpackaged';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let app;
let page;
const errors = [];

async function until(what, fn, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(250);
  }
  throw new Error('timed out waiting for ' + what + ' (last: ' + JSON.stringify(last) + ')');
}

test.before(async () => {
  const word = new Document({ sections: [{ children: [new Paragraph(WORD_TEXT + ' inside a Word file')] }] });
  fs.writeFileSync(wordFile, await Packer.toBuffer(word));
  fs.writeFileSync(path.join(dataDir, 'notes.json'), JSON.stringify({ settings: { hotkey: 'Control+Alt+Shift+F7', openAtLogin: false, gitEnabled: true }, notes: [] }));
  app = await electron.launch({
    executablePath: packagedExecutable(ROOT),
    env: Object.assign({}, process.env, {
      NOTES_APP_DATA_DIR: dataDir, NOTES_APP_NO_LOGIN_ITEM: '1', NOTES_APP_INACTIVE: '1', NOTES_APP_GHOST: '1',
      NOTES_APP_NO_CRAFTS: '1', NOTES_APP_NO_RECYCLE_BIN: '1', NOTES_APP_DRY_SPEECH: '1', NOTES_APP_DRY_NOTIFY: '1', NOTES_APP_GIT_DEBOUNCE_MS: '300',
    }),
  });
  page = await app.firstWindow();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.waitForSelector('#app', { timeout: 30000 });
});

test.after(async () => { if (app) await app.close(); });

test('runs as the packaged app, not from source', async () => {
  const info = await app.evaluate(({ app: electronApp }) => ({ packaged: electronApp.isPackaged, name: electronApp.getName(), appPath: electronApp.getAppPath() }));
  assert.equal(info.packaged, true);
  assert.equal(info.name, 'Notes');
  assert.match(info.appPath, /app\.asar$/);
});

test('the page loads with no errors', async () => {
  await sleep(1000);
  assert.deepEqual(errors, []);
});

test('a new note is written to disk and found by the search index', async () => {
  const note = await page.evaluate((text) => window.notesApi.notes.create({ body: '# Packaged\n\n' + text }), NOTE_TEXT);
  const ids = await until('the search index to find the note', () => page.evaluate((q) => window.notesApi.notes.searchIds(q).then((r) => (r.length ? r : null)), NOTE_TEXT));
  assert.deepEqual(ids, [note.id]);
  const files = fs.readdirSync(notesDir).filter((f) => f.endsWith('.md'));
  assert.ok(files.some((f) => fs.readFileSync(path.join(notesDir, f), 'utf8').includes(NOTE_TEXT)), 'the note file holds the text');
});

test('a linked Word file is read by the text worker', async () => {
  const linked = await page.evaluate((file) => window.notesApi.files.link([file]), wordFile);
  assert.deepEqual(linked.failed, []);
  assert.ok(linked.firstId);
  const note = await page.evaluate((id) => window.notesApi.notes.get(id), linked.firstId);
  assert.match(note.body, new RegExp(WORD_TEXT));
});

test('history runs on the git that ships inside the app', async () => {
  const status = await until('git to be ready', () => page.evaluate(() => window.notesApi.git.status().then((s) => (s.initialized ? s : null))));
  assert.equal(status.available, true);
  assert.equal(status.lastError, null);
  await page.evaluate(() => window.notesApi.git.commit());
  const history = await until('a commit', () => page.evaluate(() => window.notesApi.git.history(5).then((h) => (h.length ? h : null))));
  assert.ok(history.length >= 1);
  assert.ok(fs.existsSync(path.join(dataDir, 'history', '.git')), 'the history repository exists');
});
