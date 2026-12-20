'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../../src/shared/helpers.mts');
const { rng } = require('../helpers/rng');

test('deriveTitle prefers explicit title, then first body line, then Untitled', () => {
  assert.equal(H.deriveTitle({ title: '  Groceries ', body: 'milk' }), 'Groceries');
  assert.equal(H.deriveTitle({ title: '', body: '\n\n# Heading line\nmore' }), 'Heading line');
  assert.equal(H.deriveTitle({ title: '', body: '   ' }), 'Untitled');
  assert.equal(H.deriveTitle(null), 'Untitled');
});

test('deriveTitle truncates long first lines with an ellipsis', () => {
  const t = H.deriveTitle({ body: 'x'.repeat(100) });
  assert.equal(t.length, 60);
  assert.ok(t.endsWith('…'));
});

test('snippet skips the first line only when it became the title', () => {
  assert.equal(H.snippet({ title: '', body: 'First\nSecond line' }), 'Second line');
  assert.equal(H.snippet({ title: 'T', body: 'First\nSecond line' }), 'First Second line');
  assert.equal(H.snippet({ title: '', body: '- [ ] task **bold**' }), '');
  assert.equal(H.snippet({ title: 'T', body: 'a'.repeat(200) }, 20).length, 20);
  assert.equal(H.snippet({ title: 'Plan', body: '# Plan\n\nThe text.' }), 'The text.', 'a heading that repeats the title is not the snippet');
  assert.equal(H.snippet({ title: 'Plan', body: 'Plan\nThe text.' }), 'The text.');
  assert.equal(H.snippet({ title: 'Plan', body: '# Planning\n\nThe text.' }), 'The text.', 'a heading is dropped when prose follows');
  assert.equal(H.snippet({ title: 'Plan', body: '# Goals\n\nShip it.\n\n## Later\n\nRest.' }), 'Ship it. Rest.');
  assert.match(H.snippet({ title: 'Plan', body: '# Only\n## Headings' }), /^Only/, 'a note of headings alone keeps them');
});

test('relativeTime buckets', () => {
  const now = Date.UTC(2026, 9, 13, 12, 0, 0);
  assert.equal(H.relativeTime(now - 10e3, now), 'just now');
  assert.equal(H.relativeTime(now - 5 * 60e3, now), '5 min ago');
  assert.equal(H.relativeTime(now - 60 * 60e3, now), '1 hour ago');
  assert.equal(H.relativeTime(now - 3 * 3600e3, now), '3 hours ago');
  assert.equal(H.relativeTime(now - 2 * 86400e3, now), '2 days ago');
  assert.match(H.relativeTime(now - 30 * 86400e3, now), /Sep/);
  assert.match(H.relativeTime(Date.UTC(2024, 0, 5), now), /2024/);
});

test('relativeTime past a week prints exactly what toLocaleDateString prints, in this year and an earlier one', () => {
  const now = new Date(2026, 9, 13, 12, 0).getTime();
  for (const then of [new Date(2026, 8, 1, 9, 0), new Date(2026, 0, 1, 0, 0), new Date(2025, 11, 31, 23, 59), new Date(2019, 5, 15, 12, 0)]) {
    const sameYear = then.getFullYear() === 2026;
    const expected = then.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
    assert.equal(H.relativeTime(then.getTime(), now), expected);
    assert.equal(H.relativeTime(then.getTime(), now), expected, 'the second call, from the kept formatter, prints the same');
  }
});

test('relativeTime keeps one formatter per date style: 5000 dates over many years build exactly two', () => {
  const before = process.env.TZ;
  const now = Date.UTC(2026, 9, 13, 12, 0);
  const dates = Array.from({ length: 5000 }, (_, i) => now - (8 + i) * 86400e3);
  const Real = Intl.DateTimeFormat;
  let built = 0;
  try {
    process.env.TZ = 'Pacific/Kiritimati';
    H.relativeTime(dates[0], now);
    process.env.TZ = 'Pacific/Honolulu';
    Intl.DateTimeFormat = class extends Real { constructor(...args) { super(...args); built++; } };
    for (const ts of dates) H.relativeTime(ts, now);
  } finally {
    Intl.DateTimeFormat = Real;
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
  assert.equal(built, 2, 'one formatter for this year and one for earlier years, after the time zone change emptied the kept ones');
});

test('relativeTime and formatWhen follow a change of time zone while the process runs', () => {
  const before = process.env.TZ;
  const ts = Date.UTC(2026, 0, 10, 2, 0);
  const now = Date.UTC(2026, 9, 13, 12, 0);
  try {
    process.env.TZ = 'America/New_York';
    const there = H.relativeTime(ts, now);
    assert.equal(there, new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    const clockThere = H.formatWhen(ts, now);
    process.env.TZ = 'Asia/Tokyo';
    const here = H.relativeTime(ts, now);
    assert.equal(here, new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    assert.notEqual(here, there, 'the day moves with the zone');
    assert.notEqual(H.formatWhen(ts, now), clockThere, 'so does the clock');
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});

test('relativeTime and formatWhen print nothing for a time that is not a number', () => {
  for (const bad of [NaN, Infinity, 9e15]) {
    assert.equal(H.relativeTime(bad, Date.UTC(2026, 9, 13)), '');
    assert.equal(H.formatWhen(bad, Date.UTC(2026, 9, 13)), '');
  }
});

test('parseTags normalizes, dedupes, strips #, accepts arrays and strings', () => {
  assert.deepEqual(H.parseTags('Work, #work  ideas,,  Ideas'), ['work', 'ideas']);
  assert.deepEqual(H.parseTags(['A', 'b']), ['a', 'b']);
  assert.deepEqual(H.parseTags(''), []);
  assert.deepEqual(H.parseTags(null), []);
});

test('toggleTaskAt flips the nth task line and leaves others untouched', () => {
  const body = 'intro\n- [ ] one\n- [x] two\n  * [ ] nested\n1. [ ] numbered';
  assert.equal(H.toggleTaskAt(body, 0).split('\n')[1], '- [x] one');
  assert.equal(H.toggleTaskAt(body, 1).split('\n')[2], '- [ ] two');
  assert.equal(H.toggleTaskAt(body, 2).split('\n')[3], '  * [x] nested');
  assert.equal(H.toggleTaskAt(body, 3).split('\n')[4], '1. [x] numbered');
  assert.equal(H.toggleTaskAt(body, 9), body);
  assert.equal(H.toggleTaskAt('', 0), '');
});

test('isOpenableLink accepts web and mail links only', () => {
  assert.equal(H.isOpenableLink('https://example.com'), true);
  assert.equal(H.isOpenableLink('HTTP://example.com/a?b=c'), true);
  assert.equal(H.isOpenableLink('mailto:someone@example.com'), true);
  assert.equal(H.isOpenableLink('MailTo:someone@example.com?subject=hi'), true);
  assert.equal(H.isOpenableLink('mailto:'), false);
  assert.equal(H.isOpenableLink('mailto: x'), false);
  assert.equal(H.isOpenableLink('https://'), false);
  assert.equal(H.isOpenableLink('file:///C:/secret.txt'), false);
  assert.equal(H.isOpenableLink('javascript:alert(1)'), false);
  assert.equal(H.isOpenableLink('note://abc'), false);
  assert.equal(H.isOpenableLink('tel:+1555'), false);
  assert.equal(H.isOpenableLink(' https://example.com'), false);
  assert.equal(H.isOpenableLink(''), false);
  assert.equal(H.isOpenableLink(null), false);
  assert.equal(H.isOpenableLink(undefined), false);
});

test('countWords', () => {
  assert.equal(H.countWords(''), 0);
  assert.equal(H.countWords('   '), 0);
  assert.equal(H.countWords('one two\nthree'), 3);
});

test('countLines counts lines the way a person does: a trailing newline adds none', () => {
  assert.equal(H.countLines(''), 0);
  assert.equal(H.countLines(null), 0);
  assert.equal(H.countLines('one'), 1);
  assert.equal(H.countLines('one\n'), 1);
  assert.equal(H.countLines('\n'), 1);
  assert.equal(H.countLines('one\ntwo'), 2);
  assert.equal(H.countLines('one\ntwo\n'), 2);
  assert.equal(H.countLines('one\n\nthree\n'), 3);
  assert.equal(H.countLines('one\r\ntwo\r\n'), 2);
  assert.equal(H.countLines('one\n\n'), 2);
});

test('matchesQuery requires every token across title, body, and tags', () => {
  const n = { title: 'Meeting notes', body: 'Discuss roadmap', tags: ['work'] };
  assert.equal(H.matchesQuery(n, ''), true);
  assert.equal(H.matchesQuery(n, 'ROADMAP meeting'), true);
  assert.equal(H.matchesQuery(n, 'work'), true);
  assert.equal(H.matchesQuery(n, 'meeting budget'), false);
});

test('sortNotes puts pinned first then applies the chosen order', () => {
  const notes = [
    { id: 'a', title: 'Banana', pinned: false, createdAt: 1, updatedAt: 5 },
    { id: 'b', title: 'apple', pinned: false, createdAt: 3, updatedAt: 2 },
    { id: 'c', title: 'Cherry', pinned: true, createdAt: 2, updatedAt: 1 },
  ];
  assert.deepEqual(H.sortNotes(notes, 'updated').map((n) => n.id), ['c', 'a', 'b']);
  assert.deepEqual(H.sortNotes(notes, 'created').map((n) => n.id), ['c', 'b', 'a']);
  assert.deepEqual(H.sortNotes(notes, 'title').map((n) => n.id), ['c', 'b', 'a']);
  assert.deepEqual(H.sortNotes(notes, 'bogus').map((n) => n.id), ['c', 'a', 'b']);
  assert.equal(notes[0].id, 'a', 'does not mutate input');
});

test('parseAccelerator validates and normalizes', () => {
  assert.deepEqual(H.parseAccelerator('ctrl+alt+n'), { ok: true, value: 'Control+Alt+N' });
  assert.deepEqual(H.parseAccelerator('CommandOrControl+Shift+F9'), { ok: true, value: 'CommandOrControl+Shift+F9' });
  assert.deepEqual(H.parseAccelerator('Control+Alt+Space'), { ok: true, value: 'Control+Alt+Space' });
  assert.equal(H.parseAccelerator('N').ok, false);
  assert.equal(H.parseAccelerator('Shift+A').ok, false, 'Shift alone is not a usable global modifier');
  assert.equal(H.parseAccelerator('Shift+F9').ok, false);
  assert.equal(H.parseAccelerator('Alt+Shift+A').ok, true);
  assert.equal(H.parseAccelerator('Bogus+N').ok, false);
  assert.equal(H.parseAccelerator('Control+NotAKey').ok, false);
  assert.equal(H.parseAccelerator('').ok, false);
});

test('displayAccelerator reads naturally', () => {
  assert.equal(H.displayAccelerator('CommandOrControl+Alt+N'), 'Ctrl + Alt + N');
  assert.equal(H.displayAccelerator('Control+Shift+F9'), 'Ctrl + Shift + F9');
});

test('displayAccelerator names the Mac keys on a Mac and keeps the other names elsewhere', () => {
  assert.equal(H.displayAccelerator('CommandOrControl+Alt+N', true), 'Cmd + Option + N');
  assert.equal(H.displayAccelerator('Control+Shift+F9', true), 'Control + Shift + F9');
  assert.equal(H.displayAccelerator('Super+Alt+Space', true), 'Cmd + Option + Space');
  assert.equal(H.displayAccelerator('Cmd+Option+N', true), 'Cmd + Option + N');
  assert.equal(H.displayAccelerator('Control+Alt+', true), 'Control + Option + ');
  assert.equal(H.displayAccelerator('', true), '');
  assert.equal(H.displayAccelerator(undefined, true), '');
  assert.equal(H.displayAccelerator('CommandOrControl+Alt+N', false), 'Ctrl + Alt + N');
});

test('displayAccelerator shows a key named like an Object.prototype member as that name on a Mac', () => {
  assert.equal(H.displayAccelerator('Ctrl+constructor', true), 'Control + constructor');
  assert.equal(H.displayAccelerator('Ctrl+toString', true), 'Control + toString');
  assert.equal(H.displayAccelerator('Ctrl+__proto__', true), 'Control + __proto__');
});

test('property: a Mac hotkey label ends with the key or its Mac name and never shows JavaScript internals (seeded)', () => {
  const rand = rng(11);
  const macNames = ['Cmd', 'Control', 'Option'];
  const memberNames = Object.getOwnPropertyNames(Object.prototype);
  const keys = ['', 'N', 'F9', 'Space', 'cmd', 'Option', 'META', ...memberNames, ...memberNames.map((k) => k.toUpperCase()), ...memberNames.map((k) => k.charAt(0).toUpperCase() + k.slice(1))];
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$ .-';
  for (let i = 0; i < 20000; i++) {
    const length = Math.floor(rand() * 16);
    let key = '';
    for (let c = 0; c < length; c++) key += alphabet[Math.floor(rand() * alphabet.length)];
    keys.push(key);
  }
  for (const key of keys) {
    const shown = H.displayAccelerator('Ctrl+' + key, true);
    assert.ok(shown.startsWith('Control + '), shown);
    const tail = shown.slice('Control + '.length);
    assert.ok(tail === key || macNames.includes(tail), JSON.stringify([key, shown]));
    assert.doesNotMatch(shown, /function|\[native code\]/, JSON.stringify(key));
  }
  for (const key of memberNames) assert.equal(H.displayAccelerator('Ctrl+' + key, true), 'Control + ' + key);
});

test('parseAccelerator reads back what a Mac shows and words its advice for the Mac', () => {
  assert.deepEqual(H.parseAccelerator('Cmd+Option+N', true), { ok: true, value: 'Cmd+Option+N' });
  assert.deepEqual(H.parseAccelerator('Control+Option+Space', true), { ok: true, value: 'Control+Option+Space' });
  const display = H.displayAccelerator('CommandOrControl+Alt+N', true).replace(/ /g, '');
  assert.equal(H.parseAccelerator(display, true).ok, true, 'the shown hotkey parses back');
  assert.equal(H.parseAccelerator('N', true).reason, 'A hotkey needs at least one modifier and a key, like Cmd+Option+N.');
  assert.equal(H.parseAccelerator('N', false).reason, 'A hotkey needs at least one modifier and a key, like Ctrl+Alt+N.');
  assert.match(H.parseAccelerator('Shift+A', true).reason, /^Use Cmd, Control, or Option together with the key/);
  assert.match(H.parseAccelerator('Shift+A', false).reason, /^Use Ctrl, Alt, or Win together with the key/);
});

test('markdown export and import round-trip', () => {
  const note = { title: 'Plan', body: 'Step one\n\n- [ ] do it  \n', tags: ['work', 'q4'] };
  const md = H.noteToMarkdown(note);
  assert.equal(md, '# Plan\n\nStep one\n\n- [ ] do it\n\nTags: #work #q4\n');
  const back = H.markdownToNote('plan.md', md);
  assert.deepEqual(back, { title: 'Plan', body: 'Step one\n\n- [ ] do it', tags: ['work', 'q4'] });
});

test('markdownToNote falls back to the filename when there is no heading', () => {
  assert.deepEqual(H.markdownToNote('Shopping list.txt', 'eggs\r\nmilk\r\n'), { title: 'Shopping list', body: 'eggs\nmilk', tags: [] });
});

test('clampPane keeps pane widths inside their limits', () => {
  assert.equal(H.clampPane('sidebarWidth', 100), 160);
  assert.equal(H.clampPane('sidebarWidth', 1000), 420);
  assert.equal(H.clampPane('listWidth', NaN), 300);
  assert.equal(H.clampPane('listWidth', '250'), 250);
  assert.equal(H.clampPane('unknown', 7), 7);
  assert.ok(H.EDITOR_MIN >= 300);
});

test('plainTextFromMarkdown keeps the words and drops the markup', () => {
  const md = '# Heading\n\nSome **bold** and _it_ with `code` and a [link](https://x.y).\n\n- [ ] task one\n- item two\n\n> quoted\n\n```\nignored();\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nfish &amp; chips';
  const t = H.plainTextFromMarkdown(md);
  assert.ok(t.startsWith('Heading.'));
  assert.ok(t.includes('Some bold and it with code and a link.'));
  assert.ok(t.includes('task one\nitem two'));
  assert.ok(t.includes('quoted'));
  assert.ok(t.includes('code block omitted'));
  assert.ok(!t.includes('ignored();'));
  assert.ok(!/[#*_`|>[\]]/.test(t), 'no markup left: ' + t);
  assert.ok(t.endsWith('fish & chips'));
});

test('speechChunks splits on sentences and caps chunk length', () => {
  const chunks = H.speechChunks('One. Two! Three? ' + 'x'.repeat(500) + '. End.', 50);
  assert.ok(chunks.every((c) => c.length <= 50), chunks.map((c) => c.length).join(','));
  assert.equal(chunks[0], 'One. Two! Three?');
  assert.equal(chunks[chunks.length - 1], 'End.');
  assert.deepEqual(H.speechChunks(''), []);
  assert.deepEqual(H.speechChunks('no terminator'), ['no terminator']);
});

test('safeFilename strips characters Windows rejects', () => {
  assert.equal(H.safeFilename('a/b\\c:d*e?f"g<h>i|j'), 'abcdefghij');
  assert.equal(H.safeFilename('   '), 'Untitled');
  assert.equal(H.safeFilename('con'), 'note-con');
  assert.equal(H.safeFilename('NUL.txt'), 'note-NUL.txt');
  assert.equal(H.safeFilename('COM1'), 'note-COM1');
  assert.equal(H.safeFilename('console'), 'console');
  assert.equal(H.safeFilename('ends with dot.'), 'ends with dot');
  assert.ok(!/[. ]$/.test(H.safeFilename('x'.repeat(79) + '. tail')), 'no trailing dot after truncation');
  assert.equal(H.safeFilename('x'.repeat(100)).length, 80);
});

test('safeFilename never cuts through a surrogate pair', () => {
  const H = require('../../src/shared/helpers.mts');
  const name = 'a'.repeat(79) + '😀' + 'b'.repeat(10);
  const out = H.safeFilename(name);
  assert.equal(out, 'a'.repeat(79) + '😀', 'cut by code point');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), 'no lone surrogate');
  assert.equal(Array.from(out).length, 80);
});

test('file kind helpers: Markdown files render, other text files are plain, everything else is viewer-only', () => {
  const md = { filePath: 'C:/v/note.md', fileKind: 'text' };
  const txt = { filePath: 'C:/v/readme.txt', fileKind: 'text' };
  const code = { filePath: 'C:/v/main.rs', fileKind: 'text' };
  const pdf = { filePath: 'C:/v/paper.pdf', fileKind: 'pdf' };
  const plain = { title: 'no file', body: 'x' };
  assert.equal(H.isPlainTextFile(md), false);
  assert.equal(H.isPlainTextFile(txt), true);
  assert.equal(H.isPlainTextFile(code), true);
  assert.equal(H.isPlainTextFile(pdf), false);
  assert.equal(H.isViewerOnlyFile(pdf), true);
  assert.equal(H.isViewerOnlyFile(txt), false);
  assert.equal(H.isNonMarkdownFile(md), false);
  assert.equal(H.isNonMarkdownFile(txt), true);
  assert.equal(H.isNonMarkdownFile(pdf), true);
  assert.equal(H.isNonMarkdownFile(plain), false);
  assert.equal(H.isNonMarkdownFile(null), false);
  assert.equal(H.isNonMarkdownFile({ filePath: 'C:/v/x.MARKDOWN', fileKind: 'text' }), false);
});

test('holdsNoText and sharesAsMarkdown: which notes export their body, which convert, and which cannot share as Markdown', () => {
  const kinds = { text: [false, true], docx: [false, true], sheet: [false, true], pdf: [true, true], binary: [true, true], image: [true, false] };
  for (const [fileKind, [textless, markdown]] of Object.entries(kinds)) {
    const note = { filePath: 'C:/v/file.' + fileKind, fileKind, body: 'some text' };
    assert.equal(H.holdsNoText(note), textless, fileKind);
    assert.equal(H.sharesAsMarkdown(note), markdown, fileKind);
  }
  for (const fileKind of ['docx', 'sheet']) {
    for (const body of ['', '  \n', undefined]) assert.equal(H.holdsNoText({ filePath: 'C:/v/old.doc', fileKind, body }), true, fileKind + ' whose text Notes could not read');
  }
  assert.equal(H.holdsNoText({ filePath: 'C:/v/empty.md', fileKind: 'text', body: '' }), false, 'an empty text file still holds its own (empty) text');
  for (const note of [{ title: 'in app', body: 'x' }, { filePath: '', fileKind: 'pdf' }, null, undefined]) {
    assert.equal(H.holdsNoText(note), false);
    assert.equal(H.sharesAsMarkdown(note), true);
  }
  assert.deepEqual([...H.TEXTED_KINDS].sort(), ['docx', 'sheet', 'text']);
});

test('listRow carries a snippet of the body for the cards, at most 120 characters, and none for a note without text', () => {
  const base = { id: 'n', title: 'Plan', folderId: null, pinned: false, lock: null, sticky: null, fileKind: null, filePath: null, remindAt: null, live: null, createdAt: 1, updatedAt: 2, vaultId: null, tags: ['work'], trashedAt: null };
  const forCards = (body) => H.listRow({ ...base, body }, undefined, undefined, true);
  assert.equal(forCards('# Plan\n\nShip the **sync** rewrite before the freeze.').snippet, 'Ship the sync rewrite before the freeze.');
  assert.equal(forCards('').snippet, '');
  assert.ok(forCards('word '.repeat(100)).snippet.length <= 120);
  assert.deepEqual(forCards('x').tags, ['work']);
  assert.equal(H.listRow({ ...base, body: 'x' }).snippet, undefined, 'rows not meant for the cards carry no snippet');
});

test('matchExcerpt reads the note as plain text: no front matter, no list boxes, no Markdown marks', () => {
  assert.equal(H.matchExcerpt({ body: '---\ntags: [work]\n---\nTalked through the benchmark setup.' }, 'bench').includes('---'), false);
  assert.match(H.matchExcerpt({ body: '- [ ] Benchmark the new index\n- [x] Draft the plan' }, 'benchmark'), /^Benchmark the new index/);
  assert.match(H.matchExcerpt({ body: 'Some **bold** words about the benchmark.' }, 'benchmark'), /bold words about the benchmark/);
  assert.equal(H.matchExcerpt({ body: 'Some **bold** words about the benchmark.' }, 'benchmark').includes('**'), false);
});

test('fileNameOf takes the last segment of a path with either slash, and nothing from nothing', () => {
  assert.equal(H.fileNameOf('C:\\Users\\x\\Notes\\My note.md'), 'My note.md');
  assert.equal(H.fileNameOf('/home/x/notes/a.b.md'), 'a.b.md');
  assert.equal(H.fileNameOf('C:\\Users\\x\\mixed/slashes\\last.txt'), 'last.txt');
  assert.equal(H.fileNameOf('plain.md'), 'plain.md');
  assert.equal(H.fileNameOf('C:\\Users\\x\\'), '');
  assert.equal(H.fileNameOf(''), '');
  assert.equal(H.fileNameOf(null), '');
  assert.equal(H.fileNameOf(undefined), '');
});

const MAX_DATE_MS = 8.64e15;

test('property: parseFileStamp reads back every time fileStamp writes (seeded, whole Date range)', () => {
  const rand = rng(2026);
  const times = [0, 1, -1, MAX_DATE_MS, -MAX_DATE_MS, Date.UTC(9999, 11, 31, 23, 59, 59, 999), Date.UTC(10000, 0, 1), Date.UTC(-1, 0, 1)];
  for (let i = 0; i < 20000; i++) times.push(Math.round((rand() * 2 - 1) * MAX_DATE_MS));
  for (let i = 0; i < 5000; i++) times.push(Math.round(rand() * Date.UTC(2100, 0, 1)));
  for (const at of times) assert.equal(H.parseFileStamp(H.fileStamp(at)), at, H.fileStamp(at));
});

test('property: parseFileStamp never throws and only accepts text fileStamp would write (seeded, 20000 strings)', () => {
  const rand = rng(77);
  const alphabet = '0123456789-TZ+:.x';
  for (let i = 0; i < 20000; i++) {
    const base = H.fileStamp(Math.round((rand() * 2 - 1) * MAX_DATE_MS)).split('');
    const edits = Math.floor(rand() * 3);
    for (let e = 0; e < edits; e++) base[Math.floor(rand() * base.length)] = alphabet[Math.floor(rand() * alphabet.length)];
    const text = base.join('');
    const at = H.parseFileStamp(text);
    if (at !== null) assert.equal(H.fileStamp(at), text);
  }
});

test('parseFileStamp refuses names that are not stamps', () => {
  for (const text of ['', 'notes', 'copy', '2026-12-15', '2026-12-15T10-20-30-123', '2026-12-15T10:20:30.123Z', '2026-13-01T00-00-00-000Z', '2026-02-30T00-00-00-000Z', '2026-12-15T24-00-00-000Z', '-000000-01-01T00-00-00-000Z', '+275761-01-01T00-00-00-000Z', ' 2026-12-15T10-20-30-123Z', '2026-12-15T10-20-30-123Z ']) {
    assert.equal(H.parseFileStamp(text), null, JSON.stringify(text));
  }
  assert.equal(H.parseFileStamp('2026-12-15T10-20-30-123Z'), Date.UTC(2026, 11, 15, 10, 20, 30, 123));
});
