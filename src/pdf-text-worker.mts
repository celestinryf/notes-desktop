import { parentPort, workerData } from 'node:worker_threads';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api.js';
import type { PdfLine, PdfPage } from './pdf-markdown.mts';
const port = parentPort;
if (!port) throw new Error('this script runs in a worker thread only');

const MONO_NAME = /courier|mono|consol|menlo|inconsolata|lucida ?console|source ?code|fira ?code|cascadia/i;
const BOLD_NAME = /bold|black|heavy|semibold|demibold/i;

type FontFlags = { mono: boolean, bold: boolean };

function fontFlags(page: PDFPageProxy, styles: TextContent['styles']) {
  const known = new Map<string, FontFlags>();
  return (fontName: string) => {
    const cached = known.get(fontName);
    if (cached) return cached;
    let realName = '';
    if (page.commonObjs.has(fontName)) {
      const font: unknown = page.commonObjs.get(fontName);
      if (font && typeof font === 'object' && 'name' in font && typeof font.name === 'string') realName = font.name;
    }
    const family = styles[fontName] ? styles[fontName].fontFamily : '';
    const flags = { mono: family === 'monospace' || MONO_NAME.test(realName), bold: BOLD_NAME.test(realName) };
    known.set(fontName, flags);
    return flags;
  };
}

type Building = { spans: PdfLine['spans'], x: number, y: number, proseSize: number, monoSize: number, monoChars: number, monoWidth: number };

function pageLines(items: TextContent['items'], flagsOf: (fontName: string) => FontFlags, pageTop: number) {
  const lines: PdfLine[] = [];
  let cur: Building | null = null;
  const finish = () => {
    if (cur && (cur.proseSize || cur.monoSize)) {
      lines.push({ spans: cur.spans, x: cur.x, top: pageTop - cur.y, size: cur.proseSize || cur.monoSize, charWidth: cur.monoChars ? cur.monoWidth / cur.monoChars : 0 });
    }
    cur = null;
  };
  for (const raw of items) {
    if (!('str' in raw) || typeof raw.str !== 'string') continue;
    const it: TextItem = raw;
    const height = it.height || Math.abs(it.transform[3]) || 1;
    const y = it.transform[5];
    const hasText = !!it.str.trim();
    if (cur && hasText && (cur.proseSize || cur.monoSize) && Math.abs(y - cur.y) > 0.5 * Math.max(height, cur.proseSize || cur.monoSize)) finish();
    if (it.str) {
      const flags = flagsOf(it.fontName);
      if (!cur) cur = { spans: [], x: it.transform[4], y, proseSize: 0, monoSize: 0, monoChars: 0, monoWidth: 0 };
      if (hasText && !cur.proseSize && !cur.monoSize) { cur.x = it.transform[4]; cur.y = y; }
      cur.spans.push({ text: it.str, mono: flags.mono, bold: flags.bold });
      if (hasText && flags.mono) { cur.monoSize = Math.max(cur.monoSize, height); cur.monoChars += it.str.length; cur.monoWidth += it.width; }
      else if (hasText) cur.proseSize = Math.max(cur.proseSize, height);
    }
    if (it.hasEOL) finish();
  }
  finish();
  return lines;
}

(async () => {
  let task: ReturnType<typeof import('pdfjs-dist/legacy/build/pdf.mjs').getDocument> | null = null;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    task = pdfjs.getDocument({ data: new Uint8Array(workerData.bytes), disableFontFace: true, verbosity: 0 });
    const doc = await task.promise;
    const pages: PdfPage[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      await page.getOperatorList();
      const content = await page.getTextContent();
      const [, bottom, , top] = page.view;
      pages.push({ height: top - bottom, lines: pageLines(content.items, fontFlags(page, content.styles), top) });
      page.cleanup();
    }
    port.postMessage({ ok: true, pages });
  } catch (err) {
    port.postMessage({ ok: false, error: err.name === 'PasswordException' ? 'This PDF is password-protected.' : 'Could not read this PDF: ' + err.message });
  } finally {
    if (task) await task.destroy().catch(() => {});
  }
})();
