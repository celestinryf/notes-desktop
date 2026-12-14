'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const MarkdownIt = require('markdown-it');
const { pdfPagesToMarkdown } = require('../../src/pdf-markdown.mts');
const { escapeInline, codeSpan, fence } = require('../../src/markdown-escape.mts');

const span = (text, style = '') => ({ text, mono: style.includes('mono'), bold: style.includes('bold') });
function line(content, top, opts = {}) {
  const spans = typeof content === 'string' ? [span(content, opts.style || '')] : content;
  const mono = spans.every((s) => s.mono || !s.text.trim());
  return { spans, x: opts.x ?? 72, top, size: opts.size ?? 11, charWidth: opts.charWidth ?? (mono ? 6 : 0) };
}
const page = (lines, height = 792) => ({ height, lines });
const convert = (...pages) => pdfPagesToMarkdown(pages).markdown;

test('heading levels follow font size, largest first, and body text stays paragraphs', () => {
  assert.equal(convert(page([
    line('Project Guide', 100, { size: 20 }),
    line('Part A', 140, { size: 15 }),
    line('Section one', 170, { size: 12.5 }),
    line('Body text here.', 190),
    line('Part B', 230, { size: 15 }),
    line('More body text.', 260),
  ])), '# Project Guide\n\n## Part A\n\n### Section one\n\nBody text here.\n\n## Part B\n\nMore body text.\n');
});

test('a heading that wraps onto a second line of the same size stays one heading, without bold marks', () => {
  assert.equal(convert(page([
    line([span('Linux Kernel Module', 'bold')], 100, { size: 16 }),
    line([span('Page Table Walker', 'bold')], 118, { size: 16 }),
    line('Body text long enough to set the body size of this page.', 150),
  ])), '# Linux Kernel Module Page Table Walker\n\nBody text long enough to set the body size of this page.\n');
});

test('lines close together join into one paragraph; a gap or a size change starts a new one', () => {
  assert.equal(convert(page([
    line('The first line of a paragraph', 100),
    line('continues here.', 113),
    line('After a gap comes a new paragraph.', 150),
    line('Smaller print below it.', 163, { size: 8 }),
    line('Back to body text that is long enough to count most.', 176),
  ])), 'The first line of a paragraph continues here.\n\nAfter a gap comes a new paragraph.\n\nSmaller print below it.\n\nBack to body text that is long enough to count most.\n');
});

test('a word hyphenated at the end of a line joins the next line without a space', () => {
  assert.equal(convert(page([line('the multi-', 100), line('level page table', 113)])), 'the multi-level page table\n');
});

test('bullets, dashes and numbers become list items, wrapped lines join their item, and a paragraph after a list is separate', () => {
  assert.equal(convert(page([
    line('Intro:', 100),
    line('• first item that', 120, { x: 90 }),
    line('wraps onto a second line', 133, { x: 108 }),
    line('- second item', 146, { x: 90 }),
    line('1. numbered', 166, { x: 90 }),
    line('2) other number', 179, { x: 90 }),
    line('After the list.', 199),
  ])), 'Intro:\n\n- first item that wraps onto a second line\n- second item\n1. numbered\n2) other number\n\nAfter the list.\n');
});

test('list items indented further nest under the item above, by the width of its marker', () => {
  assert.equal(convert(page([
    line('• top', 100, { x: 90 }),
    line('◦ child', 113, { x: 108 }),
    line('1. grandchild', 126, { x: 126 }),
    line('• back to top', 139, { x: 90 }),
    line('10. numbered parent', 152, { x: 90 }),
    line('- under the number', 165, { x: 108 }),
  ])), '- top\n  - child\n    1. grandchild\n- back to top\n10. numbered parent\n    - under the number\n');
});

test('a bullet with nothing after it is kept as text, not an empty list item', () => {
  assert.equal(convert(page([line('•', 100)])), '•\n');
});

test('monospaced lines become a fenced code block that keeps indentation and blank lines, unescaped', () => {
  const code = (text, top, x = 72) => line([span(text, 'mono')], top, { x, size: 10, charWidth: 6 });
  assert.equal(convert(page([
    line('Example:', 90),
    code('static int count(void)', 110),
    code('{', 122),
    code('int i = 0; /* *ptr_ok* */', 134, 96),
    code('return i;', 146, 96),
    code('}', 158),
    code('printk("%d\\n", count());', 184),
    line('After the code.', 220),
  ])), 'Example:\n\n```\nstatic int count(void)\n{\n    int i = 0; /* *ptr_ok* */\n    return i;\n}\n\nprintk("%d\\n", count());\n```\n\nAfter the code.\n');
});

test('code containing a run of backticks gets a longer fence', () => {
  const out = convert(page([line([span('a ``` b', 'mono')], 100, { size: 10 })]));
  assert.equal(out, '````\na ``` b\n````\n');
});

test('monospaced words inside prose become inline code, and code wrapped over a line break joins up', () => {
  assert.equal(convert(page([
    line([span('Read '), span('/usr/src/headers-$(uname -', 'mono')], 100),
    line([span('r)/include', 'mono'), span(' and '), span('a`b', 'mono'), span(' too.')], 113),
  ])), 'Read `/usr/src/headers-$(uname -r)/include` and ``a`b`` too.\n');
});

test('bold words become bold, a bold phrase wrapped over a line break stays one bold run', () => {
  assert.equal(convert(page([
    line([span('• ', ''), span('Allowed:', 'bold'), span(' asking for help. '), span('A', 'bold')], 100, { x: 90 }),
    line([span('submission is required.', 'bold')], 113, { x: 108 }),
  ])), '- **Allowed:** asking for help. **A submission is required.**\n');
});

test('bold that CommonMark would show as literal asterisks is dropped, keeping the text', () => {
  assert.equal(convert(page([line([span('Allowed:', 'bold'), span('asking')], 100)])), 'Allowed:asking\n');
  assert.equal(convert(page([line([span('word'), span('(note)', 'bold')], 100)])), 'word(note)\n');
  assert.equal(convert(page([line([span('say '), span('(note)', 'bold'), span(' now')], 100)])), 'say **(note)** now\n');
});

test('running headers and page numbers at the page edges are removed when they repeat', () => {
  const body = (n) => [
    line('Course 101 Systems Instructor: Someone', 40),
    line('Body of page ' + n + '.', 300),
    line(String(n), 760, { size: 10 }),
  ];
  assert.equal(convert(page(body(1)), page(body(2)), page(body(3))), 'Body of page 1.\n\nBody of page 2.\n\nBody of page 3.\n');
});

test('repeated text in the middle of the page, or on too few pages, is kept', () => {
  const middle = (n) => [line('Repeated middle line', 300), line('Page body ' + n + '.', 400)];
  assert.equal(convert(page(middle(1)), page(middle(2))), 'Repeated middle line\n\nPage body 1.\n\nRepeated middle line\n\nPage body 2.\n');
  const once = [line('Only header', 40), line('Body.', 300)];
  assert.equal(convert(page(once), page([line('Other.', 300)]), page([line('Third.', 300)]), page([line('Fourth.', 300)])), 'Only header\n\nBody.\n\nOther.\n\nThird.\n\nFourth.\n');
  assert.equal(convert(page([line('Single page header', 40), line('Body.', 300)])), 'Single page header\n\nBody.\n');
});

test('a sentence cut by a page break carries over; a finished one does not', () => {
  assert.equal(convert(page([line('This sentence runs over the', 700)]), page([line('page break.', 80), line('New paragraph.', 120)])),
    'This sentence runs over the page break.\n\nNew paragraph.\n');
  assert.equal(convert(page([line('This one ends.', 700)]), page([line('Next page starts fresh.', 80)])),
    'This one ends.\n\nNext page starts fresh.\n');
  assert.equal(convert(page([line('• item that runs over the', 700, { x: 90 })]), page([line('page break', 80, { x: 108 })])),
    '- item that runs over the page break\n');
});

test('Markdown characters in the text are escaped so they show as typed', () => {
  assert.equal(convert(page([line('# not a heading', 100)])), '\\# not a heading\n');
  assert.equal(convert(page([line('+ plus at the start', 100)])), '\\+ plus at the start\n');
  assert.equal(convert(page([line('a *star* and _under_ and <tag> [link] | pipe & amp ~ tilde \\ slash', 100)])),
    'a \\*star\\* and \\_under\\_ and \\<tag\\> \\[link\\] \\| pipe \\& amp \\~ tilde \\\\ slash\n');
  assert.equal(convert(page([line('task_struct and mm_struct stay readable', 100)])), 'task_struct and mm_struct stay readable\n');
  assert.equal(convert(page([line('costs $5 or $x', 100)])), 'costs $5 or $x\n');
  assert.equal(convert(page([line('the formula-like $x$ text', 100)])), 'the formula-like \\$x$ text\n');
});

test('pages with no text are counted, and a PDF with no text at all gives no Markdown', () => {
  assert.deepEqual(pdfPagesToMarkdown([page([line('Text.', 100)]), page([]), page([line('   ', 100)])]), { markdown: 'Text.\n', emptyPages: 2 });
  assert.deepEqual(pdfPagesToMarkdown([page([]), page([])]), { markdown: '', emptyPages: 2 });
  assert.deepEqual(pdfPagesToMarkdown([]), { markdown: '', emptyPages: 0 });
});

test('a document made only of code has no headings', () => {
  assert.equal(convert(page([line([span('BIG', 'mono')], 100, { size: 30 }), line([span('small', 'mono')], 112, { size: 10 })])), '```\nBIG\nsmall\n```\n');
});

test('escapeInline keeps underscores inside words and escapes the ones that could start emphasis', () => {
  assert.equal(escapeInline('snake_case_name'), 'snake_case_name');
  assert.equal(escapeInline('_lead and trail_'), '\\_lead and trail\\_');
  assert.equal(escapeInline('x_ _y'), 'x\\_ \\_y');
  assert.equal(escapeInline('é_ü 9_9'), 'é_ü 9_9');
});

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const md = new MarkdownIt();
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'" };
const renderedText = (markdown) => md.render(markdown).replace(/<[^>]+>/g, ' ').replace(/&(lt|gt|amp|quot|#39);/g, (e) => ENTITIES[e]);
const squash = (s) => s.replace(/\s+/g, '');
const LETTERS = 'abcdefghijklmnopqrstuvwxyzéüßж';
const ANY = LETTERS + '0123456789*_`[]<>|~&#$+-!.():;\'"\\/@%^={}?,•';

function word(rand, first) {
  const len = 1 + Math.floor(rand() * 7);
  let w = first ? LETTERS[Math.floor(rand() * LETTERS.length)] : '';
  while (w.length < len) w += ANY[Math.floor(rand() * ANY.length)];
  return w;
}

function randomSpans(rand) {
  const words = Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => word(rand, i === 0));
  const text = words.join(' ');
  const spans = [];
  let at = 0;
  while (at < text.length) {
    const len = 1 + Math.floor(rand() * 6);
    const roll = rand();
    spans.push(span(text.slice(at, at + len), roll < 0.15 ? 'mono' : roll < 0.35 ? 'bold' : ''));
    at += len;
  }
  if (spans.every((s) => s.mono || !s.text.trim())) spans[0] = { ...spans[0], mono: false };
  return { spans, text };
}

test('property: every character of the PDF text survives into the rendered Markdown, in order (seeded, 400 documents)', () => {
  const rand = rng(422);
  for (let doc = 0; doc < 400; doc++) {
    const pages = [];
    let expected = '';
    for (let p = 0; p < 1 + Math.floor(rand() * 3); p++) {
      const lines = [];
      let top = 120;
      for (let l = 0; l < 1 + Math.floor(rand() * 6); l++) {
        const { spans, text } = randomSpans(rand);
        lines.push(line(spans, top));
        expected += text;
        top += rand() < 0.3 ? 40 : 13;
      }
      pages.push(page(lines));
    }
    const out = pdfPagesToMarkdown(pages).markdown;
    assert.equal(squash(renderedText(out)), squash(expected), 'document ' + doc + ':\n' + out);
  }
});

test('property: repeated edge lines are always removed and body lines always kept (seeded, 200 documents)', () => {
  const rand = rng(7);
  for (let doc = 0; doc < 200; doc++) {
    const count = 2 + Math.floor(rand() * 5);
    const header = 'Header ' + word(rand, true);
    const bodies = [];
    const pages = Array.from({ length: count }, (_, i) => {
      const body = 'Body' + doc + 'x' + i + '.';
      bodies.push(body);
      return page([line(header, 30 + rand() * 40), line(body, 200 + rand() * 300), line(String(i + 1), 740 + rand() * 40, { size: 9 })]);
    });
    const out = pdfPagesToMarkdown(pages).markdown;
    assert.ok(!out.includes('Header'), out);
    assert.equal(out, bodies.join('\n\n') + '\n');
  }
});

test('property: inline code and fenced code render exactly the text they hold (seeded, 500 strings)', () => {
  const rand = rng(99);
  for (let i = 0; i < 500; i++) {
    const text = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => (rand() < 0.3 ? '`' : ANY[Math.floor(rand() * ANY.length)])).join('').replace(/^\s+|\s+$/g, '') || 'x';
    const inlineHtml = md.renderInline(codeSpan(text));
    assert.equal(inlineHtml.replace(/^<code>|<\/code>$/g, '').replace(/&(lt|gt|amp|quot|#39);/g, (e) => ENTITIES[e]), text, codeSpan(text));
    const block = md.render(fence(text, ''));
    assert.equal(block.replace(/^<pre><code>|\n<\/code><\/pre>\n$/g, '').replace(/&(lt|gt|amp|quot|#39);/g, (e) => ENTITIES[e]), text, fence(text, ''));
  }
});
