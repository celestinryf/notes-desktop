'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fileManagerName, isMacPlatform, letterOf, primaryHeld, primaryModifiers, shortcutText } = require('../../src/shared/primary-key.mts');

const RENDERER = path.resolve(__dirname, '..', '..', 'src', 'renderer');
const mods = (ctrlKey, metaKey) => ({ ctrlKey, metaKey });

test('isMacPlatform knows the Node and the browser names for a Mac', () => {
  assert.equal(isMacPlatform('darwin'), true);
  assert.equal(isMacPlatform('MacIntel'), true);
  assert.equal(isMacPlatform('Macintosh'), true);
  assert.equal(isMacPlatform('win32'), false);
  assert.equal(isMacPlatform('Win32'), false);
  assert.equal(isMacPlatform('linux'), false);
  assert.equal(isMacPlatform('Linux x86_64'), false);
  assert.equal(isMacPlatform(''), false);
});

test('on a Mac only Cmd is the primary key, and Control keeps its own meaning', () => {
  assert.equal(primaryHeld(mods(false, true), true), true, 'Cmd');
  assert.equal(primaryHeld(mods(true, false), true), false, 'Control');
  assert.equal(primaryHeld(mods(true, true), true), false, 'Control+Cmd is a macOS chord, not Cmd');
  assert.equal(primaryHeld(mods(false, false), true), false);
});

test('off a Mac Ctrl or the Windows key is the primary key, as before', () => {
  assert.equal(primaryHeld(mods(true, false), false), true, 'Ctrl');
  assert.equal(primaryHeld(mods(false, true), false), true, 'Windows key');
  assert.equal(primaryHeld(mods(true, true), false), true);
  assert.equal(primaryHeld(mods(false, false), false), false);
});

test('primaryModifiers builds a key event the same platform reads back as primary', () => {
  for (const mac of [true, false]) {
    for (const held of [true, false]) assert.equal(primaryHeld(primaryModifiers(held, mac), mac), held, JSON.stringify({ mac, held }));
  }
  assert.deepEqual(primaryModifiers(true, true), { ctrlKey: false, metaKey: true });
  assert.deepEqual(primaryModifiers(true, false), { ctrlKey: true, metaKey: false });
  assert.deepEqual(primaryModifiers(false, true), { ctrlKey: false, metaKey: false });
});

test('shortcutText leaves labels alone off a Mac', () => {
  for (const label of ['New note (Ctrl+N)', 'Ctrl P', 'Match case (Alt+C)', 'Redo (Ctrl+Y)', 'Ctrl+Shift+Del', 'Ctrl+click to open it.']) {
    assert.equal(shortcutText(label, false), label);
  }
});

test('shortcutText names Cmd and Option on a Mac', () => {
  assert.equal(shortcutText('New note (Ctrl+N)', true), 'New note (Cmd+N)');
  assert.equal(shortcutText('Ctrl P', true), 'Cmd P');
  assert.equal(shortcutText('Ctrl+Shift+N', true), 'Cmd+Shift+N');
  assert.equal(shortcutText('Match case (Alt+C)', true), 'Match case (Option+C)');
  assert.equal(shortcutText('Ctrl+Alt+J', true), 'Cmd+Option+J');
  assert.equal(shortcutText('Alt+arrows move this folder', true), 'Option+arrows move this folder');
  assert.equal(shortcutText('This link goes to x. Ctrl+click to open it.', true), 'This link goes to x. Cmd+click to open it.');
  assert.equal(shortcutText('Hide the sidebar (Ctrl+\\)', true), 'Hide the sidebar (Cmd+\\)');
  assert.equal(shortcutText('Ctrl+B, Ctrl+I and Ctrl+U set bold. Save (Ctrl+S)', true), 'Cmd+B, Cmd+I and Cmd+U set bold. Save (Cmd+S)');
  assert.equal(shortcutText('Tab name\nCtrl+click a note', true), 'Tab name\nCmd+click a note');
});

test('shortcutText uses the Mac chord where the Mac binding differs, not a renamed Windows one', () => {
  assert.equal(shortcutText('Redo (Ctrl+Y)', true), 'Redo (Cmd+Shift+Z)');
  assert.equal(shortcutText('Ctrl+Space', true), 'Control+Space');
  assert.equal(shortcutText('Fold (Ctrl+Shift+[)', true), 'Fold (Cmd+Option+[)');
  assert.equal(shortcutText('Unfold (Ctrl+Shift+])', true), 'Unfold (Cmd+Option+])');
  assert.equal(shortcutText('Ctrl+Alt+[', true), 'Control+Option+[');
  assert.equal(shortcutText('Ctrl+Alt+]', true), 'Control+Option+]');
  assert.equal(shortcutText('Ctrl+Shift+Del', true), 'Cmd+Shift+Delete');
});

test('shortcutText is safe to run twice and leaves words that only contain the key names', () => {
  for (const label of ['Redo (Ctrl+Y)', 'Ctrl+Alt+[', 'New note (Ctrl+N)', 'Ctrl+Space']) {
    const once = shortcutText(label, true);
    assert.equal(shortcutText(once, true), once, label);
  }
  for (const text of ['Control the alternate path', 'SaltAlt', 'XCtrl+N', 'Alt text', 'Ctrlz', 'Use Alt keys']) assert.equal(shortcutText(text, true), text);
});

test('shortcutText renames a lone key cap, as in the palette footer and the empty list', () => {
  assert.equal(shortcutText('Ctrl', true), 'Cmd');
  assert.equal(shortcutText('Alt', true), 'Option');
  assert.equal(shortcutText('Ctrl', false), 'Ctrl');
  assert.equal(shortcutText('Alt', false), 'Alt');
});

test('letterOf reads the letter key under Option on a Mac, where the key is a different character', () => {
  assert.equal(letterOf({ key: 'ç', code: 'KeyC', altKey: true }, true), 'c');
  assert.equal(letterOf({ key: '∆', code: 'KeyJ', altKey: true }, true), 'j');
  assert.equal(letterOf({ key: 'C', code: 'KeyC', altKey: false }, true), 'c');
  assert.equal(letterOf({ key: 'ç', code: 'KeyC', altKey: true }, false), 'ç', 'off a Mac the typed key counts, so other layouts keep working');
  assert.equal(letterOf({ key: 'W', code: 'KeyZ', altKey: true }, false), 'w');
  assert.equal(letterOf({ key: '≤', code: 'Comma', altKey: true }, true), '≤', 'only letter keys are read by position');
});

test('fileManagerName is Finder on a Mac and Explorer elsewhere', () => {
  assert.equal(fileManagerName(true), 'Finder');
  assert.equal(fileManagerName(false), 'Explorer');
});

test('renderer code asks primary() instead of treating Ctrl and Cmd as one key', () => {
  const merged = /(?<!\|\|\s*)e\.ctrlKey\s*\|\|\s*e\.metaKey(?!\s*\|\|)/;
  const offenders = fs.readdirSync(RENDERER)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => merged.test(fs.readFileSync(path.join(RENDERER, f), 'utf8')));
  assert.deepEqual(offenders, []);
});
