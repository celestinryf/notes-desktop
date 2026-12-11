'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../../src/window-input.mts');

const key = (o) => Object.assign({ type: 'keyDown', control: true, meta: false, alt: false, shift: false }, o);

test('zoomAction: Ctrl+= zooms in (the key Electron\'s default menu missed), as do Ctrl+Plus and numpad +', () => {
  assert.equal(W.zoomAction(key({ key: '=', code: 'Equal' })), 'in');
  assert.equal(W.zoomAction(key({ key: '+', code: 'Equal', shift: true })), 'in');
  assert.equal(W.zoomAction(key({ key: '+', code: 'NumpadAdd' })), 'in');
  assert.equal(W.zoomAction(key({ key: '-', code: 'Minus' })), 'out');
  assert.equal(W.zoomAction(key({ key: '-', code: 'NumpadSubtract' })), 'out');
  assert.equal(W.zoomAction(key({ key: '0', code: 'Digit0' })), 'reset');
  assert.equal(W.zoomAction(key({ key: '0', code: 'Numpad0' })), 'reset');
  assert.equal(W.zoomAction(key({ key: '=', control: false })), null);
  assert.equal(W.zoomAction(key({ key: '=', alt: true })), null);
  assert.equal(W.zoomAction(key({ key: '=', type: 'keyUp' })), null);
  assert.equal(W.zoomAction(key({ key: 'n', code: 'KeyN' })), null);
  assert.equal(W.zoomAction(key({ key: ')', code: 'Digit0', shift: true })), null);
  assert.equal(W.zoomAction(null), null);
});

test('nextZoom steps by half a level, clamps, and resets', () => {
  assert.equal(W.nextZoom(0, 'in'), 0.5);
  assert.equal(W.nextZoom(0.5, 'out'), 0);
  assert.equal(W.nextZoom(W.ZOOM_MAX, 'in'), W.ZOOM_MAX);
  assert.equal(W.nextZoom(W.ZOOM_MIN, 'out'), W.ZOOM_MIN);
  assert.equal(W.nextZoom(3, 'reset'), 0);
  assert.equal(W.nextZoom(NaN, 'in'), 0.5);
});

test('contextMenuTemplate: editable text gets spelling, edit actions and zoom; links get open/copy; plain selection gets copy', () => {
  const edit = W.contextMenuTemplate({ isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten'], editFlags: { canCut: true, canCopy: true, canPaste: true, canUndo: true, canRedo: false, canSelectAll: true } });
  const labels = edit.filter((i) => i.label).map((i) => i.label);
  assert.deepEqual(labels.slice(0, 3), ['the', 'ten', 'Add "teh" to dictionary']);
  assert.ok(labels.includes('Cut') && labels.includes('Copy') && labels.includes('Paste') && labels.includes('Select all'));
  assert.equal(edit.find((i) => i.label === 'Undo').action, 'editUndo');
  const ta = W.contextMenuTemplate({ isEditable: true, formControlType: 'text-area', editFlags: { canUndo: true, canRedo: false } });
  assert.equal(ta.find((i) => i.label === 'Undo').role, 'undo');
  assert.equal(ta.find((i) => i.label === 'Redo').enabled, false);
  assert.equal(edit.find((i) => i.label === 'the').action, 'replaceMisspelling');
  assert.ok(labels.includes('Zoom in') && labels.includes('Zoom out') && labels.includes('Actual size'));
  const none = W.contextMenuTemplate({ isEditable: true, misspelledWord: 'qzx', dictionarySuggestions: [] });
  assert.equal(none[0].enabled, false);
  const web = W.contextMenuTemplate({ linkURL: 'https://example.com' });
  assert.equal(web[0].action, 'openLink');
  const noteLink = W.contextMenuTemplate({ linkURL: 'note://abc' });
  assert.ok(!noteLink.some((i) => i.action === 'openLink'));
  assert.equal(noteLink[0].action, 'copyText');
  const mail = W.contextMenuTemplate({ linkURL: 'mailto:someone@example.com' });
  assert.equal(mail[0].action, 'openLink');
  assert.equal(mail[0].label, 'Write to this address');
  assert.equal(mail[1].action, 'copyText');
  const fileLink = W.contextMenuTemplate({ linkURL: 'file:///C:/x.txt' });
  assert.ok(!fileLink.some((i) => i.action === 'openLink'));
  const sel = W.contextMenuTemplate({ selectionText: 'hello' });
  assert.equal(sel[0].role, 'copy');
  const bare = W.contextMenuTemplate({});
  assert.equal(bare[0].label, 'Zoom in');
  for (const t of [edit, none, web, noteLink, sel, bare]) for (let i = 1; i < t.length; i++) assert.ok(!(t[i].type === 'separator' && t[i - 1].type === 'separator'));
});

function fakeContents(level) {
  const set = [];
  return { set, getZoomLevel: () => level, setZoomLevel: (l) => { set.push(l); } };
}

test('applyZoom sets the next level, reports it, and returns it', () => {
  const contents = fakeContents(1);
  const reported = [];
  assert.equal(W.applyZoom(contents, 'in', (l) => reported.push(l)), 1.5);
  assert.deepEqual(contents.set, [1.5]);
  assert.deepEqual(reported, [1.5]);
});

test('applyZoom clamps at both ends and resets to 0, and works without a listener', () => {
  const top = fakeContents(W.ZOOM_MAX);
  assert.equal(W.applyZoom(top, 'in'), W.ZOOM_MAX);
  const bottom = fakeContents(W.ZOOM_MIN);
  assert.equal(W.applyZoom(bottom, 'out'), W.ZOOM_MIN);
  assert.equal(W.applyZoom(fakeContents(3), 'reset'), 0);
});

test('isZoomAction accepts only in, out and reset', () => {
  for (const a of ['in', 'out', 'reset']) assert.equal(W.isZoomAction(a), true, a);
  for (const a of ['', 'IN', 'zoomIn', 'toString', null, undefined, 1, {}, ['in']]) assert.equal(W.isZoomAction(a), false, String(a));
});

test('property: any run of zoom actions from any start stays inside the limits on half steps', () => {
  let seed = 4242;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const actions = ['in', 'out', 'reset'];
  for (let run = 0; run < 300; run++) {
    let level = (rnd() - 0.5) * 40;
    const contents = { getZoomLevel: () => level, setZoomLevel: (l) => { level = l; } };
    for (let i = 0; i < 30; i++) {
      W.applyZoom(contents, actions[Math.floor(rnd() * actions.length)]);
      assert.ok(level >= W.ZOOM_MIN && level <= W.ZOOM_MAX, String(level));
      assert.equal(level * 2, Math.round(level * 2));
    }
  }
});

function frames() {
  const main = { frameTreeNodeId: 1, url: 'file:///notes/index.html', parent: null };
  const right = { frameTreeNodeId: 2, url: 'file:///notes/index.html?pane=right', parent: main };
  const word = { frameTreeNodeId: 3, url: 'about:blank', parent: main };
  const page = { frameTreeNodeId: 4, url: 'notespage://abc/index.html', parent: main };
  const wordOnRight = { frameTreeNodeId: 5, url: 'about:blank', parent: right };
  const lookalike = { frameTreeNodeId: 6, url: 'file:///notes/index.html?pane=rightish', parent: main };
  const deepRight = { frameTreeNodeId: 7, url: 'file:///notes/index.html?pane=right', parent: page };
  return { main, right, word, page, wordOnRight, lookalike, deepRight };
}

test('undoGoesToNotes: Notes routes undo for its own page and the right side of a split, and for no focused frame', () => {
  const f = frames();
  assert.equal(W.undoGoesToNotes(f.main, f.main), true);
  assert.equal(W.undoGoesToNotes({ ...f.main }, f.main), true, 'compared by frame id, not by object');
  assert.equal(W.undoGoesToNotes(f.right, f.main), true);
  assert.equal(W.undoGoesToNotes(null, f.main), true);
});

test('undoGoesToNotes: the Word editor, a web page and any other inner frame get the native undo of that frame', () => {
  const f = frames();
  assert.equal(W.undoGoesToNotes(f.word, f.main), false, 'the Word editor frame on the left');
  assert.equal(W.undoGoesToNotes(f.wordOnRight, f.main), false, 'the Word editor frame on the right side');
  assert.equal(W.undoGoesToNotes(f.page, f.main), false, 'a web page frame');
  assert.equal(W.undoGoesToNotes(f.lookalike, f.main), false, 'a URL that only starts like the right side');
  assert.equal(W.undoGoesToNotes(f.deepRight, f.main), false, 'a right-side URL that is not a child of the window');
});
