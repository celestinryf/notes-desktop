import { parentPort, workerData } from 'node:worker_threads';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api.js';
import type { PdfLine, PdfPage } from './pdf-markdown.mts';
const port = parentPort;
if (!port) throw new Error('this script runs in a worker thread only');

const MONO_NAME = /courier|mono|consol|menlo|inconsolata|lucida ?console|source ?code|fira ?code|cascadia|cmtt|typewriter/i;
const BOLD_NAME = /bold|black|heavy|semibold|demibold|cmbx|cmb\d/i;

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

type Building = { spans: PdfLine['spans'], x: number, top: number, proseSize: number, monoSize: number, monoChars: number, monoWidth: number };
type ToView = (transform: number[]) => { x: number, top: number };

function pageLines(items: TextContent['items'], flagsOf: (fontName: string) => FontFlags, toView: ToView) {
  const lines: PdfLine[] = [];
  let cur: Building | null = null;
  const finish = () => {
    if (cur && (cur.proseSize || cur.monoSize)) {
      lines.push({ spans: cur.spans, x: cur.x, top: cur.top, size: cur.proseSize || cur.monoSize, charWidth: cur.monoChars ? cur.monoWidth / cur.monoChars : 0 });
    }
    cur = null;
  };
  for (const raw of items) {
    if (!('str' in raw) || typeof raw.str !== 'string') continue;
    const it: TextItem = raw;
    const height = it.height || Math.hypot(it.transform[2], it.transform[3]) || 1;
    const at = toView(it.transform);
    const hasText = !!it.str.trim();
    if (cur && hasText && (cur.proseSize || cur.monoSize) && Math.abs(at.top - cur.top) > 0.5 * Math.max(height, cur.proseSize || cur.monoSize)) finish();
    if (hasText || (cur && (cur.proseSize || cur.monoSize) && it.str)) {
      const flags = flagsOf(it.fontName);
      if (!cur) cur = { spans: [], x: at.x, top: at.top, proseSize: 0, monoSize: 0, monoChars: 0, monoWidth: 0 };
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
      const content = await page.getTextContent();
      if (Object.keys(content.styles).some((fontName) => !page.commonObjs.has(fontName))) await page.getOperatorList().catch(() => null);
      const viewport = page.getViewport({ scale: 1 });
      const toView: ToView = (transform) => {
        const [, , , , x, top] = pdfjs.Util.transform(viewport.transform, transform);
        return { x, top };
      };
      pages.push({ height: viewport.height, lines: pageLines(content.items, fontFlags(page, content.styles), toView) });
      page.cleanup();
    }
    port.postMessage({ ok: true, pages });
  } catch (err) {
    port.postMessage({ ok: false, error: err.name === 'PasswordException' ? 'This PDF is password-protected.' : 'Could not read this PDF: ' + err.message });
  } finally {
    if (task) await task.destroy().catch(() => {});
  }
})();
