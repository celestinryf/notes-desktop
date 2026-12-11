'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { appMenuTemplate, installAppMenu } = require('../../src/app-menu.mts');
const { MENU_COMMANDS, MENU_COMMAND_LIST, macAccelerator } = require('../../src/shared/menu-commands.mts');

const options = (o) => Object.assign({ platform: 'darwin', appName: 'Notes', devTools: false, hide: () => {}, run: () => {}, edit: () => {} }, o);
const flatten = (items) => (items || []).flatMap((i) => [i].concat(Array.isArray(i.submenu) ? flatten(i.submenu) : []));
const roles = (template) => flatten(template).map((i) => i.role).filter(Boolean);
const submenuOf = (template, label) => template.find((i) => i.label === label).submenu;
const withShortcut = (template) => flatten(template).filter((i) => i.accelerator !== undefined);

const ROLES_THAT_STEAL_NOTES_KEYS = ['reload', 'forceReload', 'close', 'hide'];
const ROLES_WITH_DEFAULT_SUBMENUS = ['appMenu', 'fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'shareMenu', 'help'];
const ROLE_SHORTCUTS_ON_MAC = ['Command+Q', 'Command+Alt+H', 'Command+X', 'Command+C', 'Command+V', 'Command+Alt+Shift+V', 'Command+A', 'Command+M', 'Control+Command+F'];

test('macOS: no item binds Cmd+R, Cmd+Shift+R, Cmd+W or Cmd+H to a native role that Notes would lose the key to', () => {
  const found = roles(appMenuTemplate(options()));
  for (const role of ROLES_THAT_STEAL_NOTES_KEYS) assert.ok(!found.includes(role), role + ' would take its key from Notes');
});

test('macOS: no role brings in a default submenu, which would bring Close and Reload back', () => {
  const found = roles(appMenuTemplate(options()));
  for (const role of ROLES_WITH_DEFAULT_SUBMENUS) assert.ok(!found.includes(role), role);
});

test('macOS: the roles are exactly the standard ones Notes keeps; undo and redo are Notes items, not roles', () => {
  assert.deepEqual(roles(appMenuTemplate(options())).sort(), [
    'about', 'copy', 'cut', 'delete', 'front', 'hideOthers', 'minimize', 'paste', 'pasteAndMatchStyle',
    'quit', 'selectAll', 'services', 'togglefullscreen', 'unhide', 'window', 'zoom',
  ].sort());
});

test('macOS: the Edit menu keeps cut, copy, paste and select all as roles, without which those keys stop working', () => {
  const edit = submenuOf(appMenuTemplate(options()), 'Edit').map((i) => i.role).filter(Boolean);
  for (const role of ['cut', 'copy', 'paste', 'selectAll']) assert.ok(edit.includes(role), role);
});

test('macOS: Undo and Redo go through Notes, which knows the focused editor and side, and carry the Mac shortcuts', () => {
  const edited = [];
  const template = appMenuTemplate(options({ edit: (command) => edited.push(command) }));
  const [undo, redo] = submenuOf(template, 'Edit');
  assert.deepEqual([undo.id, undo.label, undo.accelerator, undo.role], ['undo', 'Undo', 'Command+Z', undefined]);
  assert.deepEqual([redo.id, redo.label, redo.accelerator, redo.role], ['redo', 'Redo', 'Command+Shift+Z', undefined]);
  undo.click();
  redo.click();
  assert.deepEqual(edited, ['undo', 'redo']);
});

test('macOS: every Notes command in the shared table is in the menu once, under its id, label and Mac shortcut', () => {
  const items = flatten(appMenuTemplate(options()));
  for (const c of MENU_COMMAND_LIST) {
    const found = items.filter((i) => i.id === c.id);
    assert.equal(found.length, 1, c.id);
    assert.equal(found[0].label, c.label, c.id);
    assert.equal(found[0].accelerator, macAccelerator(c.keys), c.id);
  }
});

test('macOS: clicking a Notes command runs that command by its id', () => {
  const ran = [];
  const items = flatten(appMenuTemplate(options({ run: (id) => ran.push(id) })));
  for (const c of MENU_COMMAND_LIST) items.find((i) => i.id === c.id).click();
  assert.deepEqual(ran, MENU_COMMAND_LIST.map((c) => c.id));
});

test('macOS: each section of the table lands in its own menu, in order, with its separators', () => {
  const template = appMenuTemplate(options());
  const idsOrSeparators = (items) => items.filter((i) => i.id !== undefined || i.type === 'separator').map((i) => i.id || 'separator');
  const expected = (entries) => entries.map((e) => (e === 'separator' ? 'separator' : e.id));
  assert.deepEqual(idsOrSeparators(submenuOf(template, 'File')), expected(MENU_COMMANDS.file));
  assert.deepEqual(submenuOf(template, 'Edit').slice(-MENU_COMMANDS.edit.length).map((i) => i.id), expected(MENU_COMMANDS.edit));
  assert.deepEqual(submenuOf(template, 'View').slice(0, MENU_COMMANDS.view.length).map((i) => i.id || 'separator'), expected(MENU_COMMANDS.view));
  assert.ok(submenuOf(template, 'Notes').some((i) => i.id === 'settings'));
});

test('macOS: no two items share a shortcut, and none takes the shortcut of a standard role', () => {
  const shortcuts = withShortcut(appMenuTemplate(options())).map((i) => i.accelerator);
  assert.deepEqual(shortcuts, [...new Set(shortcuts)]);
  for (const s of shortcuts) assert.ok(!ROLE_SHORTCUTS_ON_MAC.includes(s), s);
});

test('macOS: only Notes commands, Undo and Redo set their own shortcut', () => {
  const ids = withShortcut(appMenuTemplate(options())).map((i) => i.id).sort();
  assert.deepEqual(ids, ['redo', 'undo', ...MENU_COMMAND_LIST.map((c) => c.id)].sort());
});

test('macOS: Hide Notes is a plain item with no shortcut that calls hide', () => {
  let hidden = 0;
  const item = flatten(appMenuTemplate(options({ hide: () => { hidden++; } }))).find((i) => i.id === 'hide-app');
  assert.equal(item.label, 'Hide Notes');
  assert.equal(item.role, undefined);
  assert.equal(item.accelerator, undefined);
  item.click();
  assert.equal(hidden, 1);
});

test('macOS: the app menu is named after the app, and its menus come in the standard order', () => {
  const template = appMenuTemplate(options({ appName: 'Notes Dev' }));
  assert.deepEqual(template.map((i) => i.label), ['Notes Dev', 'File', 'Edit', 'View', 'Window']);
  assert.equal(flatten(template).find((i) => i.id === 'hide-app').label, 'Hide Notes Dev');
});

test('macOS: developer tools only in a development build', () => {
  assert.ok(!roles(appMenuTemplate(options())).includes('toggleDevTools'));
  assert.deepEqual(submenuOf(appMenuTemplate(options({ devTools: true })), 'View').map((i) => i.role).filter(Boolean), ['toggleDevTools', 'togglefullscreen']);
});

for (const platform of ['win32', 'linux']) {
  test(platform + ': no menu at all in a release build, so Ctrl+R and Ctrl+W reach Notes', () => {
    assert.equal(appMenuTemplate(options({ platform })), null);
  });

  test(platform + ': a development build keeps only the developer tools, with no Notes command and no shortcut', () => {
    const template = appMenuTemplate(options({ platform, devTools: true }));
    assert.deepEqual(roles(template), ['toggleDevTools']);
    assert.deepEqual(withShortcut(template), []);
    for (const role of ROLES_THAT_STEAL_NOTES_KEYS) assert.ok(!roles(template).includes(role), role);
  });
}

function fakeMenu() {
  const calls = { built: [], set: [], defaults: [] };
  return {
    calls,
    defaults: { setUserDefault: (key, type, value) => { calls.defaults.push([key, type, value]); } },
    buildFromTemplate: (template) => { calls.built.push(template); return { template }; },
    setApplicationMenu: (menu) => { calls.set.push(menu); },
  };
}

test('installAppMenu on macOS turns off the Full Screen item macOS adds by itself, before the menu is set, so View lists it once', () => {
  const menu = fakeMenu();
  const order = [];
  menu.defaults.setUserDefault = (...args) => { order.push('default'); menu.calls.defaults.push(args); };
  const set = menu.setApplicationMenu;
  menu.setApplicationMenu = (m) => { order.push('menu'); set(m); };
  installAppMenu(menu, options(), menu.defaults);
  assert.deepEqual(menu.calls.defaults, [['NSFullScreenMenuItemEverywhere', 'boolean', false]]);
  assert.deepEqual(order, ['default', 'menu']);
  assert.equal(roles(menu.calls.built[0]).filter((r) => r === 'togglefullscreen').length, 1);
});

test('installAppMenu on Windows and Linux leaves the macOS defaults alone', () => {
  for (const platform of ['win32', 'linux']) {
    const menu = fakeMenu();
    installAppMenu(menu, options({ platform, devTools: true }), menu.defaults);
    assert.deepEqual(menu.calls.defaults, [], platform);
  }
});

test('installAppMenu on macOS builds the template and sets it as the app menu', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options(), menu.defaults);
  assert.equal(menu.calls.built.length, 1);
  assert.deepEqual(menu.calls.set, [{ template: menu.calls.built[0] }]);
  assert.deepEqual(menu.calls.built[0].map((i) => i.label), ['Notes', 'File', 'Edit', 'View', 'Window']);
});

test('installAppMenu on Windows in a release build removes the default menu and builds nothing', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options({ platform: 'win32' }), menu.defaults);
  assert.deepEqual(menu.calls.built, []);
  assert.deepEqual(menu.calls.set, [null]);
});

test('installAppMenu on Windows in a development build sets the developer-tools menu', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options({ platform: 'win32', devTools: true }), menu.defaults);
  assert.equal(menu.calls.set.length, 1);
  assert.deepEqual(roles(menu.calls.set[0].template), ['toggleDevTools']);
});
