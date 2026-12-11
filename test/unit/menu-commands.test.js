'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { MENU_COMMANDS, MENU_COMMAND_LIST, macAccelerator, menuCommand } = require('../../src/shared/menu-commands.mts');

const ELECTRON_MODIFIERS = new Set(['Command', 'Control', 'Alt', 'Shift']);

function seeded(seed) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

test('every command id, label and shortcut appears once', () => {
  for (const field of ['id', 'label', 'keys']) {
    const values = MENU_COMMAND_LIST.map((c) => c[field]);
    assert.deepEqual(values, [...new Set(values)], field);
  }
});

test('the list holds every command in the sections, in order, without separators', () => {
  const fromSections = Object.values(MENU_COMMANDS).flat().filter((e) => e !== 'separator');
  assert.deepEqual(MENU_COMMAND_LIST, fromSections);
});

test('no section starts or ends with a separator, or has two in a row', () => {
  for (const [name, entries] of Object.entries(MENU_COMMANDS)) {
    assert.notEqual(entries[0], 'separator', name);
    assert.notEqual(entries[entries.length - 1], 'separator', name);
    entries.forEach((e, i) => assert.ok(!(e === 'separator' && entries[i + 1] === 'separator'), name + ' at ' + i));
  }
});

test('every shortcut is written the Windows way, so the palette and the menu turn it into Mac keys the same way', () => {
  for (const c of MENU_COMMAND_LIST) assert.match(c.keys, /^Ctrl\+(Shift\+)?[^+]+$/, c.id);
});

test('labels are sentence case and those that open a window or dialog end in an ellipsis', () => {
  for (const c of MENU_COMMAND_LIST) {
    assert.match(c.label, /^[A-Z][^A-Z]*$/, c.id);
  }
  for (const id of ['settings', 'open-file', 'printBtn']) assert.ok(menuCommand(id).label.endsWith('…'), id);
});

test('the commands that open Notes from any window are the ones that make or find something', () => {
  assert.deepEqual(MENU_COMMAND_LIST.filter((c) => c.fromAnyWindow).map((c) => c.id).sort(), ['new-folder', 'new-note', 'open-file', 'palette', 'settings']);
});

test('menuCommand finds a command by id and refuses an unknown one', () => {
  assert.equal(menuCommand('new-note').label, 'New note');
  assert.throws(() => menuCommand('no-such-command'), /No menu command "no-such-command"/);
});

test('the More menu shows the same Print shortcut as the menu bar', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  const printKeys = /id="printBtn"[^>]*>.*?<span class="keys">([^<]+)<\/span>/.exec(html);
  assert.ok(printKeys, 'the Print item in index.html shows its keys');
  assert.equal(printKeys[1], menuCommand('printBtn').keys);
});

test('macAccelerator writes each shortcut the way Electron reads it on a Mac', () => {
  const cases = {
    'Ctrl+N': 'Command+N',
    'Ctrl+Shift+N': 'Command+Shift+N',
    'Ctrl+,': 'Command+,',
    'Ctrl+\\': 'Command+\\',
    'Ctrl+Shift+\\': 'Command+Shift+\\',
    'Ctrl+=': 'Command+=',
    'Ctrl+-': 'Command+-',
    'Ctrl+0': 'Command+0',
    'Ctrl+Alt+J': 'Command+Alt+J',
    'Ctrl+Y': 'Command+Shift+Z',
    'Ctrl+Shift+[': 'Command+Alt+[',
    'Ctrl+Alt+[': 'Control+Alt+[',
    'Ctrl+Space': 'Control+Space',
  };
  for (const [keys, accelerator] of Object.entries(cases)) assert.equal(macAccelerator(keys), accelerator, keys);
});

test('every menu shortcut becomes a Command shortcut, never a Control one, which a Mac keeps for text editing', () => {
  for (const c of MENU_COMMAND_LIST) assert.match(macAccelerator(c.keys), /^Command\+/, c.id);
});

test('property: outside the Mac chord remaps checked above (Ctrl+Y), macAccelerator keeps the key, uses only Electron modifier names, and drops no modifier', () => {
  const rnd = seeded(20261211);
  const keysPool = [...'ABCDEFGHIJKLMNOPQRSTUVWXZ0123456789,.;/=-`\''].concat(['F1', 'F12', 'Enter', 'Tab', 'Up', 'PageDown']);
  const modifierPool = ['Ctrl', 'Shift', 'Alt'];
  for (let i = 0; i < 2000; i++) {
    const mods = modifierPool.filter(() => rnd() < 0.5);
    const key = keysPool[Math.floor(rnd() * keysPool.length)];
    const keys = [...mods, key].join('+');
    const out = macAccelerator(keys).split('+');
    assert.equal(out[out.length - 1], key, keys);
    for (const part of out.slice(0, -1)) assert.ok(ELECTRON_MODIFIERS.has(part), keys + ' gave ' + part);
    assert.equal(out.length, mods.length + 1, keys);
    assert.equal(new Set(out.slice(0, -1)).size, mods.length, keys);
  }
});
