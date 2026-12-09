'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { appMenuTemplate, installAppMenu } = require('../../src/app-menu.mts');

const options = (o) => Object.assign({ platform: 'darwin', appName: 'Notes', devTools: false, hide: () => {} }, o);
const flatten = (items) => (items || []).flatMap((i) => [i].concat(Array.isArray(i.submenu) ? flatten(i.submenu) : []));
const roles = (template) => flatten(template).map((i) => i.role).filter(Boolean);
const submenuOf = (template, label) => template.find((i) => i.label === label).submenu;

const ROLES_THAT_STEAL_NOTES_KEYS = ['reload', 'forceReload', 'close', 'hide'];
const ROLES_WITH_DEFAULT_SUBMENUS = ['appMenu', 'fileMenu', 'editMenu', 'viewMenu', 'windowMenu', 'shareMenu', 'help'];

test('macOS: no item binds Cmd+R, Cmd+Shift+R, Cmd+W or Cmd+H, which Notes owns', () => {
  const found = roles(appMenuTemplate(options()));
  for (const role of ROLES_THAT_STEAL_NOTES_KEYS) assert.ok(!found.includes(role), role + ' would take its key from Notes');
});

test('macOS: no role brings in a default submenu, which would bring Close and Reload back', () => {
  const found = roles(appMenuTemplate(options()));
  for (const role of ROLES_WITH_DEFAULT_SUBMENUS) assert.ok(!found.includes(role), role);
});

test('macOS: every item takes its shortcut from its role, none sets its own', () => {
  assert.deepEqual(flatten(appMenuTemplate(options())).filter((i) => i.accelerator !== undefined), []);
});

test('macOS: the roles are exactly the standard ones Notes keeps', () => {
  assert.deepEqual(roles(appMenuTemplate(options())).sort(), [
    'about', 'copy', 'cut', 'delete', 'front', 'hideOthers', 'minimize', 'paste', 'pasteAndMatchStyle',
    'quit', 'redo', 'selectAll', 'services', 'togglefullscreen', 'undo', 'unhide', 'window', 'zoom',
  ].sort());
});

test('macOS: the Edit menu keeps undo, redo, cut, copy, paste and select all, without which those keys stop working', () => {
  const edit = submenuOf(appMenuTemplate(options()), 'Edit').map((i) => i.role).filter(Boolean);
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) assert.ok(edit.includes(role), role);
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
  assert.deepEqual(template.map((i) => i.label), ['Notes Dev', 'Edit', 'View', 'Window']);
  assert.equal(flatten(template).find((i) => i.id === 'hide-app').label, 'Hide Notes Dev');
});

test('macOS: developer tools only in a development build', () => {
  assert.ok(!roles(appMenuTemplate(options())).includes('toggleDevTools'));
  assert.deepEqual(submenuOf(appMenuTemplate(options({ devTools: true })), 'View').map((i) => i.role), ['toggleDevTools', 'togglefullscreen']);
});

for (const platform of ['win32', 'linux']) {
  test(platform + ': no menu at all in a release build, so Ctrl+R and Ctrl+W reach Notes', () => {
    assert.equal(appMenuTemplate(options({ platform })), null);
  });

  test(platform + ': a development build keeps only the developer tools', () => {
    const template = appMenuTemplate(options({ platform, devTools: true }));
    assert.deepEqual(roles(template), ['toggleDevTools']);
    for (const role of ROLES_THAT_STEAL_NOTES_KEYS) assert.ok(!roles(template).includes(role), role);
  });
}

function fakeMenu() {
  const calls = { built: [], set: [] };
  return {
    calls,
    buildFromTemplate: (template) => { calls.built.push(template); return { template }; },
    setApplicationMenu: (menu) => { calls.set.push(menu); },
  };
}

test('installAppMenu on macOS builds the template and sets it as the app menu', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options());
  assert.equal(menu.calls.built.length, 1);
  assert.deepEqual(menu.calls.set, [{ template: menu.calls.built[0] }]);
  assert.deepEqual(menu.calls.built[0].map((i) => i.label), ['Notes', 'Edit', 'View', 'Window']);
});

test('installAppMenu on Windows in a release build removes the default menu and builds nothing', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options({ platform: 'win32' }));
  assert.deepEqual(menu.calls.built, []);
  assert.deepEqual(menu.calls.set, [null]);
});

test('installAppMenu on Windows in a development build sets the developer-tools menu', () => {
  const menu = fakeMenu();
  installAppMenu(menu, options({ platform: 'win32', devTools: true }));
  assert.equal(menu.calls.set.length, 1);
  assert.deepEqual(roles(menu.calls.set[0].template), ['toggleDevTools']);
});
