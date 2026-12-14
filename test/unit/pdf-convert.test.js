'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const convert = require('../../src/convert.mts');
const { Store } = require('../../src/store.mts');
const { tmpDir } = require('../helpers/tmp.js');
const { makePdf, GUIDE, GUIDE_MD } = require('../helpers/pdf-fixture.js');

const pdfNote = (file) => ({ id: 'p1', title: path.basename(file), body: '', tags: [], folderId: null, filePath: file, fileKind: 'pdf', lock: null });

test('a real PDF converts through the worker to headings, lists, bold, inline code and a code block, without headers or page numbers', async () => {
  const file = await makePdf(path.join(tmpDir('notes-pdf-md-'), 'guide.pdf'), GUIDE);
  const out = await convert.toMarkdown(pdfNote(file));
  assert.equal(out.markdown, GUIDE_MD);
  assert.equal(out.warning, '');
});

test('Convert to Markdown writes the converted text next to the PDF', async () => {
  const file = await makePdf(path.join(tmpDir('notes-pdf-md-'), 'guide.pdf'), GUIDE);
  const r = await convert.convertFile(pdfNote(file), 'md', { html: async () => Buffer.alloc(0), docx: async () => ({ pdf: Buffer.alloc(0), warning: '' }) });
  assert.equal(path.basename(r.filePath), 'guide.md');
  assert.equal(fs.readFileSync(r.filePath, 'utf8'), GUIDE_MD);
});

test('a PDF whose pages carry no text is refused as scanned, and a partly blank one warns', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const blank = await makePdf(path.join(dir, 'scan.pdf'), [[], []]);
  await assert.rejects(convert.toMarkdown(pdfNote(blank)), /no text to convert/);
  const partly = await makePdf(path.join(dir, 'partly.pdf'), [[{ top: 100, runs: [['Only page with text.']] }], []]);
  assert.deepEqual(await convert.toMarkdown(pdfNote(partly)), { markdown: 'Only page with text.\n', warning: '1 page has no text (probably scanned) and is missing.' });
});

test('a file that is not a PDF fails with a clear error instead of an empty result', async () => {
  const file = path.join(tmpDir('notes-pdf-md-'), 'fake.pdf');
  fs.writeFileSync(file, 'not a pdf at all');
  await assert.rejects(convert.toMarkdown(pdfNote(file)), /Could not read this PDF/);
});

test('Save as Markdown on a PDF note linked in the store exports the converted PDF, not the empty note body', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const file = await makePdf(path.join(dir, 'Course Guide.pdf'), GUIDE);
  const store = new Store(path.join(dir, 'data')).load();
  const note = await store.linkFile(file);
  const plain = store.exportNote(note.id);
  assert.equal(plain.content, '# Course Guide.pdf\n\n\n', 'the plain note export is the empty body the bug wrote');
  assert.deepEqual(await convert.exportMarkdown(store.get(note.id), plain), { filename: 'Course Guide.md', content: GUIDE_MD, warning: '' });
});

test('Save as Markdown on a PDF note whose file was deleted says the file is gone', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const file = await makePdf(path.join(dir, 'gone.pdf'), GUIDE);
  const store = new Store(path.join(dir, 'data')).load();
  const note = await store.linkFile(file);
  fs.rmSync(file);
  await assert.rejects(convert.exportMarkdown(store.get(note.id), store.exportNote(note.id)), { message: 'The file no longer exists at ' + file + '.' });
});

test('Save as Markdown on notes that hold their own text keeps the note export', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const store = new Store(path.join(dir, 'data')).load();
  const md = path.join(dir, 'Plan.md');
  fs.writeFileSync(md, 'Line one\n');
  const fileNote = await store.linkFile(md);
  const plainFile = store.exportNote(fileNote.id);
  assert.deepEqual(await convert.exportMarkdown(store.get(fileNote.id), plainFile), { ...plainFile, warning: '' });
  const inApp = store.create({ title: 'Inside', body: 'Body text' });
  const plainNote = store.exportNote(inApp.id);
  assert.deepEqual(await convert.exportMarkdown(store.get(inApp.id), plainNote), { ...plainNote, warning: '' });
});

test('Save as Markdown on a file Notes cannot read as text or convert says so', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const store = new Store(path.join(dir, 'data')).load();
  const png = path.join(dir, 'picture.png');
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a1c70000000049454e44ae426082', 'hex'));
  const note = await store.linkFile(png);
  await assert.rejects(convert.exportMarkdown(store.get(note.id), store.exportNote(note.id)), /cannot turn this kind of file into Markdown/);
});

test('a rotated page is read in the order it is shown, so paragraphs and headings stay apart', async () => {
  const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  p.setRotation(degrees(90));
  const lines = [['Landscape Title', 18, 6], ['First body line of the paragraph', 11, 6], ['second body line of it.', 11, 40], ['A new paragraph after a gap.', 11, 6]];
  let across = 80;
  for (const [text, size, after] of lines) {
    p.drawText(text, { x: across, y: 60, size, font, rotate: degrees(90) });
    across += size + after;
  }
  const file = path.join(tmpDir('notes-pdf-md-'), 'rotated.pdf');
  fs.writeFileSync(file, await doc.save());
  assert.equal((await convert.toMarkdown(pdfNote(file))).markdown, '# Landscape Title\n\nFirst body line of the paragraph second body line of it.\n\nA new paragraph after a gap.\n');
});

test('two blank pages give a plural warning, and Save as Markdown on a scanned PDF passes the refusal on', async () => {
  const dir = tmpDir('notes-pdf-md-');
  const partly = await makePdf(path.join(dir, 'partly.pdf'), [[{ top: 100, runs: [['Text.']] }], [], []]);
  assert.equal((await convert.toMarkdown(pdfNote(partly))).warning, '2 pages have no text (probably scanned) and are missing.');
  const store = new Store(path.join(dir, 'data')).load();
  const note = await store.linkFile(await makePdf(path.join(dir, 'scan.pdf'), [[]]));
  await assert.rejects(convert.exportMarkdown(store.get(note.id), store.exportNote(note.id)), /no text to convert/);
});

test('Convert to plain text goes through the same PDF reading', async () => {
  const file = await makePdf(path.join(tmpDir('notes-pdf-md-'), 'guide.pdf'), GUIDE);
  const r = await convert.convertFile(pdfNote(file), 'txt', { html: async () => Buffer.alloc(0), docx: async () => ({ pdf: Buffer.alloc(0), warning: '' }) });
  const text = fs.readFileSync(r.filePath, 'utf8');
  assert.match(text, /Project Guide/);
  assert.match(text, /Allowed: asking for an explanation of a concept\./);
  assert.doesNotMatch(text, /Course 101 Systems/);
});

test('makePdf refuses a font it does not know', async () => {
  await assert.rejects(makePdf(path.join(tmpDir('notes-pdf-md-'), 'bad.pdf'), [[{ top: 100, runs: [['x', 'serif']] }]]), /Unknown fixture font: serif/);
});

test('Save as Markdown on an empty Word or spreadsheet note Notes cannot convert keeps the note export', async () => {
  const plain = { filename: 'empty.odt.md', content: '# empty.odt\n\n\n' };
  for (const [file, fileKind] of [['empty.odt', 'docx'], ['old.doc', 'docx'], ['notes.rtf', 'docx'], ['sheet.ods', 'sheet']]) {
    const note = { id: 'e1', title: file, body: '', tags: [], folderId: null, filePath: path.join(tmpDir('notes-pdf-md-'), file), fileKind, lock: null };
    if (convert.options(note).some((o) => o.to === 'md')) continue;
    assert.deepEqual(await convert.exportMarkdown(note, plain), { ...plain, warning: '' }, file);
  }
});
