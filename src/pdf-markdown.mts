import { codeSpan, escapeInline, escapeLineStart, fence } from './markdown-escape.mts';
import { escapeMathOpeners } from './shared/math.mts';

type PdfSpan = { text: string, mono: boolean, bold: boolean };
type PdfLine = { spans: PdfSpan[], x: number, top: number, size: number, charWidth: number };
type PdfPage = { height: number, lines: PdfLine[] };

type ListItem = { kind: 'item', marker: string, x: number, lines: PdfLine[] };
type Block =
  | { kind: 'heading', size: number, lines: PdfLine[] }
  | { kind: 'code', lines: PdfLine[] }
  | { kind: 'para', lines: PdfLine[] }
  | ListItem;

const BULLET = /^(?:[•◦▪▫‣●○■□➢►✓✔]\s*|[-*]\s+)/;
const NUMBERED = /^(\d{1,3})([.)])\s+/;
const HEADING_RATIO = 1.12;
const EDGE_BAND = 0.1;
const MAX_HEADING_CHARS = 200;
const SENTENCE_END = /[.!?:;]["'”’)\]]*$/;

const lineText = (line: PdfLine) => line.spans.map((s) => s.text).join('');
const sizeKey = (size: number) => Math.round(size * 2) / 2;
const isCodeLine = (line: PdfLine) => line.spans.every((s) => s.mono || !s.text.trim());

function bodySize(pages: PdfPage[]) {
  const weight = new Map<number, number>();
  for (const page of pages) {
    for (const line of page.lines) {
      if (isCodeLine(line)) continue;
      const key = sizeKey(line.size);
      weight.set(key, (weight.get(key) || 0) + lineText(line).trim().length);
    }
  }
  let best = 0, bestWeight = -1;
  for (const [size, w] of weight) if (w > bestWeight || (w === bestWeight && size < best)) { best = size; bestWeight = w; }
  return best;
}

const exactKey = (line: PdfLine) => lineText(line).replace(/\s+/g, ' ').trim().toLowerCase();
const atEdge = (line: PdfLine, page: PdfPage) => line.top < page.height * EDGE_BAND || line.top > page.height * (1 - EDGE_BAND);

function dropRunningLines(pages: PdfPage[], body: number) {
  if (pages.length < 2) return pages;
  const needed = Math.max(2, Math.ceil(pages.length / 2));
  const exactOn = new Map<string, Set<number>>();
  const numberedOn = new Map<string, Set<number>>();
  const pageNumberKeys = (line: PdfLine, pageIndex: number) => {
    if (body && line.size >= body * HEADING_RATIO) return [];
    const shape = exactKey(line).replace(/\d+/g, '#');
    return (lineText(line).match(/\d+/g) || []).map((n, at) => shape + '|' + at + '|' + (Number(n) - pageIndex));
  };
  const record = (map: Map<string, Set<number>>, key: string, pageIndex: number) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)?.add(pageIndex);
  };
  const repeats = (map: Map<string, Set<number>>, key: string) => (map.get(key)?.size || 0) >= needed;
  pages.forEach((page, i) => {
    for (const line of page.lines) {
      if (!atEdge(line, page) || !exactKey(line)) continue;
      record(exactOn, exactKey(line), i);
      for (const key of pageNumberKeys(line, i)) record(numberedOn, key, i);
    }
  });
  const running = (line: PdfLine, page: PdfPage, i: number) => atEdge(line, page)
    && (repeats(exactOn, exactKey(line)) || pageNumberKeys(line, i).some((key) => repeats(numberedOn, key)));
  return pages.map((page, i) => ({ height: page.height, lines: page.lines.filter((line) => !running(line, page, i)) }));
}

function dropLeadingChars(spans: PdfSpan[], count: number) {
  const out: PdfSpan[] = [];
  let left = count;
  for (const span of spans) {
    if (left >= span.text.length) { left -= span.text.length; continue; }
    out.push({ ...span, text: span.text.slice(left) });
    left = 0;
  }
  if (out.length) out[0] = { ...out[0], text: out[0].text.replace(/^\s+/, '') };
  return out;
}

function listStart(line: PdfLine): ListItem | null {
  const text = lineText(line).replace(/^\s+/, '');
  const lead = lineText(line).length - text.length;
  const numbered = NUMBERED.exec(text);
  const bullet = numbered ? null : BULLET.exec(text);
  const match = numbered || bullet;
  if (!match || match[0].length === text.length) return null;
  const marker = numbered ? numbered[1] + numbered[2] : '-';
  return { kind: 'item', marker, x: line.x, lines: [{ ...line, spans: dropLeadingChars(line.spans, lead + match[0].length) }] };
}

function toBlocks(pages: PdfPage[], body: number) {
  const blocks: Block[] = [];
  const isHeading = (line: PdfLine) => body > 0 && line.size >= body * HEADING_RATIO && lineText(line).trim().length <= MAX_HEADING_CHARS;
  let afterBlankPage = false;
  for (const page of pages) {
    let prev: PdfLine | null = null;
    if (!page.lines.some((line) => lineText(line).trim())) afterBlankPage = true;
    for (const line of page.lines) {
      if (!lineText(line).trim()) continue;
      const last = blocks[blocks.length - 1];
      const scale = prev ? Math.max(line.size, prev.size) : line.size;
      const gap = prev ? Math.abs(line.top - prev.top) : Infinity;
      const sameSize = !!prev && Math.abs(line.size - prev.size) <= 0.15 * scale;
      const near = gap <= 1.6 * scale;
      const indented = !!prev && line.x > prev.x + 0.8 * scale && line.top - prev.top > 0.5 * scale;
      const lastLine = last && last.kind !== 'code' ? last.lines[last.lines.length - 1] : null;
      const carriesOver = !prev && !afterBlankPage && !!last && !!lastLine && (last.kind === 'para' || last.kind === 'item') && !SENTENCE_END.test(lineText(lastLine).trim())
        && Math.abs(line.size - last.lines[0].size) <= 0.15 * line.size
        && (last.kind === 'item' ? line.x > last.x + 1 : line.x <= lastLine.x + 0.8 * line.size);
      if (isCodeLine(line)) {
        if (last && last.kind === 'code' && (gap <= 3 * scale || (!prev && !afterBlankPage))) last.lines.push(line);
        else blocks.push({ kind: 'code', lines: [line] });
      } else if (isHeading(line)) {
        if (last && last.kind === 'heading' && near && sizeKey(last.size) === sizeKey(line.size)) last.lines.push(line);
        else blocks.push({ kind: 'heading', size: line.size, lines: [line] });
      } else {
        const item = listStart(line);
        if (item) blocks.push(item);
        else if (last && last.kind === 'item' && ((near && sameSize && line.x > last.x + 1) || carriesOver)) last.lines.push(line);
        else if (last && last.kind === 'para' && ((near && sameSize && !indented) || carriesOver)) last.lines.push(line);
        else blocks.push({ kind: 'para', lines: [line] });
      }
      prev = line;
      afterBlankPage = false;
    }
  }
  return mergeWrappedCode(blocks);
}

function mergeWrappedCode(blocks: Block[]) {
  const out: Block[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const before = out[out.length - 1];
    const code = blocks[i];
    const after = blocks[i + 1];
    if (before && before.kind === 'para' && code.kind === 'code' && code.lines.length === 1 && after && after.kind === 'para') {
      const tail = before.lines[before.lines.length - 1];
      const [mid] = code.lines;
      const [head] = after.lines;
      const scale = Math.max(tail.size, head.size);
      const flows = (upper: PdfLine, lower: PdfLine) => lower.top > upper.top && lower.top - upper.top <= 1.6 * scale;
      if (flows(tail, mid) && flows(mid, head) && !/:\s*$/.test(lineText(tail)) && head.x <= mid.x + 0.8 * scale) {
        before.lines.push(mid, ...after.lines);
        i++;
        continue;
      }
    }
    out.push(code);
  }
  return out;
}

const PUNCTUATION = /[\p{P}\p{S}]/u;
const LOOSE = /[\s\p{P}\p{S}]/u;

function boldRenders(before: string, core: string, after: string) {
  const opens = !PUNCTUATION.test(core[0]) || !before || LOOSE.test(before);
  const closes = !PUNCTUATION.test(core[core.length - 1]) || !after || LOOSE.test(after);
  return opens && closes;
}

function mergeRuns(spans: PdfSpan[], keepBold: boolean) {
  const runs: PdfSpan[] = [];
  let lastBlank = false;
  for (const span of spans) {
    const flags = { mono: span.mono, bold: keepBold && span.bold && !span.mono };
    const blank = !span.text.trim();
    const last = runs[runs.length - 1];
    if (!last) { runs.push({ text: span.text, ...flags }); lastBlank = blank; }
    else if (blank) last.text += span.text;
    else if (lastBlank) { runs[runs.length - 1] = { text: last.text + span.text, ...flags }; lastBlank = false; }
    else if (last.mono === flags.mono && last.bold === flags.bold) last.text += span.text;
    else runs.push({ text: span.text, ...flags });
  }
  return runs;
}

function inline(spans: PdfSpan[], keepBold: boolean) {
  const runs = mergeRuns(spans, keepBold);
  const codeEnds = new Map<number, number>();
  let out = '';
  runs.forEach((run, i) => {
    const core = run.text.trim();
    if (!core) { out += run.text; return; }
    const lead = run.text.slice(0, run.text.length - run.text.trimStart().length);
    const trail = run.text.slice(run.text.trimEnd().length);
    out += lead;
    if (run.mono) {
      const start = out.length;
      out += codeSpan(core.replace(/\s+/g, ' '));
      codeEnds.set(start, out.length);
    } else {
      const edge = (run: PdfSpan | undefined, pick: (text: string) => string) => (!run ? '' : run.mono ? '`' : pick(run.text));
      const before = lead || edge(runs[i - 1], (text) => text.slice(-1));
      const after = trail || edge(runs[i + 1], (text) => text.charAt(0));
      out += run.bold && boldRenders(before, core, after) ? '**' + escapeInline(core) + '**' : escapeInline(core);
    }
    out += trail;
  });
  return escapeMathOpeners(out, (at) => codeEnds.get(at) ?? -1).replace(/\s+/g, ' ').trim();
}

function lastText(spans: PdfSpan[]) {
  for (let i = spans.length - 1; i >= 0; i--) if (spans[i].text.trim()) return spans[i];
  return null;
}

function trimTrailingSpace(spans: PdfSpan[]) {
  while (spans.length && !spans[spans.length - 1].text.trim()) spans.pop();
  if (spans.length) spans[spans.length - 1] = { ...spans[spans.length - 1], text: spans[spans.length - 1].text.replace(/\s+$/, '') };
}

function trimLeadingSpace(spans: PdfSpan[]) {
  const from = spans.findIndex((span) => span.text.trim());
  if (from < 0) return [];
  const rest = spans.slice(from);
  rest[0] = { ...rest[0], text: rest[0].text.replace(/^\s+/, '') };
  return rest;
}

function joinsTight(before: PdfSpan, after: PdfSpan) {
  const end = before.text.replace(/\s+$/, '');
  const start = after.text.replace(/^\s+/, '');
  if (before.mono !== after.mono || before.bold !== after.bold) return false;
  if (before.mono) return end.endsWith('-');
  return /\p{L}-$/u.test(end) && /^\p{L}/u.test(start);
}

function joinLines(lines: PdfLine[], keepBold: boolean) {
  const spans: PdfSpan[] = [];
  for (const line of lines) {
    const before = lastText(spans);
    const after = line.spans.find((s) => s.text.trim());
    const tight = !!before && !!after && joinsTight(before, after);
    if (tight) trimTrailingSpace(spans);
    else if (before && after) spans.push({ text: ' ', mono: false, bold: false });
    spans.push(...(tight ? trimLeadingSpace(line.spans) : line.spans));
  }
  return inline(spans, keepBold);
}

function codeText(lines: PdfLine[]) {
  const left = lines.reduce((min, l) => Math.min(min, l.x), Infinity);
  const widths = lines.map((l) => l.charWidth).filter((w) => w > 0).sort((a, b) => a - b);
  const charWidth = widths.length ? widths[Math.floor(widths.length / 2)] : lines[0].size * 0.6;
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (i && line.top - lines[i - 1].top > 1.8 * line.size) out.push('');
    const indent = charWidth > 0 ? Math.max(0, Math.round((line.x - left) / charWidth)) : 0;
    out.push(' '.repeat(indent) + lineText(line).replace(/\s+$/, ''));
  });
  return out.join('\n');
}

function headingLevels(blocks: Block[]) {
  const sizes = [...new Set(blocks.flatMap((b) => (b.kind === 'heading' ? [sizeKey(b.size)] : [])))].sort((a, b) => b - a);
  return new Map(sizes.map((size, i) => [size, Math.min(6, i + 1)]));
}

function render(blocks: Block[]) {
  const levels = headingLevels(blocks);
  const parts: string[] = [];
  let listStack: { x: number, indent: string }[] = [];
  let inList = false;
  for (const block of blocks) {
    if (block.kind !== 'item') {
      listStack = [];
      inList = false;
      if (block.kind === 'heading') parts.push('#'.repeat(levels.get(sizeKey(block.size)) || 1) + ' ' + joinLines(block.lines, false).replace(/(^|\s)(#+)$/, '$1\\$2'));
      else if (block.kind === 'code') parts.push(fence(codeText(block.lines), '').replace(/\n$/, ''));
      else parts.push(escapeLineStart(joinLines(block.lines, true)));
      continue;
    }
    while (listStack.length && listStack[listStack.length - 1].x > block.x + 2) listStack.pop();
    const top = listStack[listStack.length - 1];
    const sibling = top && Math.abs(top.x - block.x) <= 2;
    if (sibling) listStack.pop();
    const parent = listStack[listStack.length - 1];
    const indent = parent ? parent.indent : '';
    listStack.push({ x: block.x, indent: indent + ' '.repeat(block.marker.length + 1) });
    const line = indent + block.marker + ' ' + escapeLineStart(joinLines(block.lines, true));
    const opensNumberedListPastOne = !!top && !sibling && /^\d/.test(block.marker) && parseInt(block.marker, 10) !== 1;
    if (inList) parts[parts.length - 1] += (opensNumberedListPastOne ? '\n\n' : '\n') + line;
    else parts.push(line);
    inList = true;
  }
  return parts.join('\n\n');
}

function pdfPagesToMarkdown(pages: PdfPage[]) {
  const emptyPages = pages.filter((page) => !page.lines.some((line) => lineText(line).trim())).length;
  const body = bodySize(pages);
  const blocks = toBlocks(dropRunningLines(pages, body), body);
  return { markdown: blocks.length ? render(blocks) + '\n' : '', emptyPages };
}

export { pdfPagesToMarkdown };
export type { PdfSpan, PdfLine, PdfPage };
