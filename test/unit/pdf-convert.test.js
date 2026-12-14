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
