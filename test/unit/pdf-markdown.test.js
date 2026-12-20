'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pdfPagesToMarkdown } = require('../../src/pdf-markdown.mts');
const { escapeInline, escapeLineStart, codeSpan, fence } = require('../../src/markdown-escape.mts');
const { renderMarkdown } = require('../../src/convert.mts');
const { rng } = require('../helpers/rng');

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

const md = { render: (markdown) => renderMarkdown(markdown) };
const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'" };
const decode = (html) => html.replace(/&(lt|gt|amp|quot|#39);/g, (e) => ENTITIES[e]);
const BLOCK_TAG = /<\/?(p|h[1-6]|ul|ol|li|pre|blockquote|table|tr|td|th|div|br|hr)\b[^>]*>/g;
const renderedText = (markdown) => decode(md.render(markdown).replace(BLOCK_TAG, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
const LETTERS = 'abcdefghijklmnopqrstuvwxyzéüßж';
const ANY = LETTERS + '0123456789*_`[]<>|~&#$+-!.():;\'"\\/@%^={}?,•';
const pick = (rand, chars) => chars[Math.floor(rand() * chars.length)];
const letters = (rand) => Array.from({ length: 1 + Math.floor(rand() * 8) }, () => pick(rand, LETTERS)).join('');

function word(rand, first) {
  const len = 1 + Math.floor(rand() * 7);
  let w = first ? pick(rand, LETTERS) : '';
  while (w.length < len) w += pick(rand, ANY);
  return w;
}

function randomSpans(rand) {
  const words = Array.from({ length: 1 + Math.floor(rand() * 8) }, (_, i) => word(rand, i === 0));
  const text = words.join(' ') + pick(rand, LETTERS);
  const spans = [];
  let at = 0;
  while (at < text.length) {
    const len = 1 + Math.floor(rand() * 6);
    const roll = rand();
    spans.push(span(text.slice(at, at + len), roll < 0.15 ? 'mono' : roll < 0.35 ? 'bold' : ''));
    at += len;
  }
  const prose = spans.find((s) => s.text.trim());
  if (spans.every((s) => s.mono || !s.text.trim())) prose.mono = false;
  return { spans, text };
}

test('property: the text renders through Notes\' own Markdown renderer word for word, as plain paragraphs (seeded, 400 documents)', () => {
  const rand = rng(422);
  for (let doc = 0; doc < 400; doc++) {
    const pages = [];
    const texts = [];
    for (let p = 0; p < 1 + Math.floor(rand() * 3); p++) {
      const lines = [];
      let top = 120;
      for (let l = 0; l < 1 + Math.floor(rand() * 6); l++) {
        const { spans, text } = randomSpans(rand);
        lines.push(line(spans, top));
        texts.push(text);
        top += rand() < 0.3 ? 40 : 13;
      }
      pages.push(page(lines));
    }
    const out = pdfPagesToMarkdown(pages).markdown;
    const html = md.render(out);
    assert.equal(renderedText(out), texts.join(' ').replace(/\s+/g, ' ').trim(), 'document ' + doc + ':\n' + out);
    assert.doesNotMatch(html, /<(h[1-6]|ul|ol|pre|blockquote|table|hr)\b|katex/, 'document ' + doc + ' is only paragraphs:\n' + out + '\n' + html);
  }
});

test('property: an edge line is removed exactly when it repeats on at least half the pages, and body lines are always kept (seeded, 300 documents)', () => {
  const rand = rng(7);
  for (let doc = 0; doc < 300; doc++) {
    const count = 2 + Math.floor(rand() * 7);
    const needed = Math.max(2, Math.ceil(count / 2));
    const header = 'Header ' + letters(rand);
    const withHeader = new Set(Array.from({ length: count }, (_, i) => i).filter(() => rand() < 0.6));
    const expected = [];
    const pages = Array.from({ length: count }, (_, i) => {
      const lines = [];
      if (withHeader.has(i)) lines.push(line(header, 20 + rand() * 15));
      const unique = 'Unique edge ' + letters(rand) + ' ' + Math.floor(rand() * 1e9) + '.';
      const edgeTop = rand() < 0.5 ? 60 + rand() * 15 : 720 + rand() * 30;
      const body = 'Body' + doc + 'x' + i + '.';
      if (edgeTop < 400) { lines.push(line(unique, edgeTop)); lines.push(line(body, 200 + rand() * 300)); } else { lines.push(line(body, 200 + rand() * 300)); lines.push(line(unique, edgeTop)); }
      if (withHeader.has(i) && withHeader.size < needed) expected.push(header);
      expected.push(...(edgeTop < 400 ? [unique, body] : [body, unique]));
      lines.push(line(String(i + 1), 760 + rand() * 20, { size: 9 }));
      return page(lines);
    });
    const out = pdfPagesToMarkdown(pages).markdown;
    assert.equal(out, expected.join('\n\n') + '\n', 'document ' + doc + ' (' + withHeader.size + ' of ' + count + ' pages have the header)');
  }
});

test('property: inline code and fenced code render exactly the text they hold (seeded, 500 strings)', () => {
  const rand = rng(99);
  const CODE = ANY + '    \t';
  for (let i = 0; i < 500; i++) {
    const inlineText = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => (rand() < 0.3 ? '`' : pick(rand, CODE))).join('').trim() || 'x';
    const inlineHtml = md.render(codeSpan(inlineText)).trim();
    assert.equal(decode(inlineHtml.replace(/^<p><code>|<\/code><\/p>$/g, '')), inlineText.replace(/\t/g, '\t'), codeSpan(inlineText));
    const blockText = Array.from({ length: 1 + Math.floor(rand() * 5) }, () => Array.from({ length: Math.floor(rand() * 10) }, () => (rand() < 0.2 ? '`' : pick(rand, CODE))).join('')).join('\n');
    const lang = pick(rand, ['', 'js', 'c']);
    const block = md.render(fence(blockText, lang));
    const opener = lang ? '<pre><code class="language-' + lang + '">' : '<pre><code>';
    assert.ok(block.startsWith(opener), block);
    assert.equal(decode(block.slice(opener.length).replace(/<\/code><\/pre>\n$/, '')), blockText.replace(/\n$/, '') + '\n', fence(blockText, lang));
  }
});

test('a paragraph marked only by an indented first line starts a new paragraph, also across a page break', () => {
  assert.equal(convert(page([
    line('First paragraph starts here', 100, { x: 90 }),
    line('and continues at the margin', 113),
    line('Second paragraph with no gap', 126, { x: 90 }),
    line('but an indent', 139),
  ]), page([line('Third paragraph opens the next page', 80, { x: 90 })])),
  'First paragraph starts here and continues at the margin\n\nSecond paragraph with no gap but an indent\n\nThird paragraph opens the next page\n');
});

const manyPages = (count, makeLine) => Array.from({ length: count / 60 }, (_, p) => page(Array.from({ length: 60 }, (_, i) => makeLine(p * 60 + i, 100 + i * 10))));

test('a paragraph running over hundreds of pages converts in linear time: one run on sixteen times the lines takes under five times as long as sixteen runs on the small one', () => {
  const paragraph = (count) => manyPages(count, (n, top) => line('word word word word word ' + n + ' wrap', top));
  const small = paragraph(3000);
  const large = paragraph(48000);
  const millisecondsOf = (pages, runs) => {
    const started = process.hrtime.bigint();
    for (let i = 0; i < runs; i++) pdfPagesToMarkdown(pages);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  millisecondsOf(small, 16);
  millisecondsOf(large, 1);
  let smallBest = Infinity;
  let largeBest = Infinity;
  for (let trial = 0; trial < 4; trial++) {
    smallBest = Math.min(smallBest, millisecondsOf(small, 16));
    largeBest = Math.min(largeBest, millisecondsOf(large, 1));
  }
  const ratio = largeBest / smallBest;
  assert.ok(ratio < 5, 'one run on sixteen times the lines took ' + ratio.toFixed(1) + ' times as long as sixteen runs on the small one');
  const out = pdfPagesToMarkdown(large).markdown;
  assert.ok(out.startsWith('word word word word word 0 wrap word') && out.endsWith(' 47999 wrap\n'));
});

test('headings that differ only by a number at the top of each page are kept; page numbers that track the page are dropped', () => {
  const pages = [1, 2, 3].map((n) => page([
    line('Chapter ' + n, 60, { size: 16 }),
    line('Page ' + (n + 4) + ' of 9', 770, { size: 9 }),
    line('Body text of chapter ' + n + ' long enough to set the body size.', 300),
  ]));
  assert.equal(pdfPagesToMarkdown(pages).markdown, [1, 2, 3].map((n) => '# Chapter ' + n + '\n\nBody text of chapter ' + n + ' long enough to set the body size.').join('\n\n') + '\n');
  const questions = [1, 2, 3].map((n) => page([line('Question ' + (n * 2), 60), line('Answer ' + n + '.', 300)]));
  assert.match(pdfPagesToMarkdown(questions).markdown, /Question 2[\s\S]*Question 4[\s\S]*Question 6/, 'numbers that do not track the page are kept');
});

test('a heading ending in # keeps the #', () => {
  const out = convert(page([line('Language C #', 100, { size: 16 }), line('Body text long enough to set the body size.', 140)]));
  assert.equal(out, '# Language C \\#\n\nBody text long enough to set the body size.\n');
  assert.match(md.render(out), /<h1>Language C #<\/h1>/);
});

test('a nested numbered list that does not start at 1 stays a nested list', () => {
  const out = convert(page([line('• top', 100, { x: 90 }), line('2. second', 113, { x: 108 }), line('3. third', 126, { x: 108 }), line('• next', 139, { x: 90 })]));
  const html = md.render(out);
  assert.match(html, /<ol start="2">\s*<li>second<\/li>\s*<li>third<\/li>\s*<\/ol>/, out + '\n' + html);
  assert.match(html, /<li>\s*(<p>)?next(<\/p>)?\s*<\/li>/);
  assert.equal((html.match(/<ul>/g) || []).length, 1, 'one bullet list holds both bullets');
});

test('a dollar pair split by inline code or bold is escaped so it never turns into a formula', () => {
  assert.equal(convert(page([line([span('Use $x then '), span('code', 'mono'), span(' and y$ ok')], 100)])), 'Use \\$x then `code` and y$ ok\n');
  assert.equal(convert(page([line([span('cost $x '), span('y', 'bold'), span(' z$ more')], 100)])), 'cost \\$x **y** z$ more\n');
  assert.equal(convert(page([line([span('a '), span('$x$', 'mono'), span(' b')], 100)])), 'a `$x$` b\n', 'dollars inside code stay as typed');
});

test('a very long code block converts without overflowing the stack', () => {
  const pages = manyPages(150000, (n, top) => line([span('x' + n, 'mono')], top, { size: 10 }));
  const out = pdfPagesToMarkdown(pages).markdown;
  assert.ok(out.startsWith('```\nx0\nx1\n') && out.endsWith('x149999\n```\n'));
  assert.equal(fence('a'.repeat(10) + '`'.repeat(5), '').split('\n')[0], '``````');
});

test('a blank or scanned page between two pages stops a sentence or code block from carrying over it', () => {
  assert.equal(convert(page([line('This sentence runs on', 700)]), page([]), page([line('after a missing page.', 80)])),
    'This sentence runs on\n\nafter a missing page.\n');
  const code = (text, top) => line([span(text, 'mono')], top, { size: 10 });
  assert.equal(convert(page([code('first()', 700)]), page([]), page([code('second()', 80)])), '```\nfirst()\n```\n\n```\nsecond()\n```\n');
});

test('a code block that runs over a page break keeps going without a blank line at the break', () => {
  const code = (text, top) => line([span(text, 'mono')], top, { size: 10 });
  assert.equal(convert(page([code('int a;', 690), code('int b;', 702)]), page([code('int c;', 80)])), '```\nint a;\nint b;\nint c;\n```\n');
});

test('code indented with spaces inside the text keeps its indentation, and a zero character width does not break the layout', () => {
  assert.equal(convert(page([line([span('if (x) {', 'mono')], 100, { size: 10 }), line([span('    return 1;', 'mono')], 112, { size: 10 }), line([span('}', 'mono')], 124, { size: 10 })])),
    '```\nif (x) {\n    return 1;\n}\n```\n');
  assert.equal(convert(page([line([span('a', 'mono')], 100, { size: 0, charWidth: 0 }), line([span('b', 'mono')], 100, { x: 90, size: 0, charWidth: 0 })])), '```\na\nb\n```\n');
});

test('bold right next to inline code stays bold', () => {
  const out = convert(page([line([span('foo', 'mono'), span(':bar', 'bold'), span(' and '), span('baz:', 'bold'), span('qux', 'mono')], 100)]));
  assert.equal(out, '`foo`**:bar** and **baz:**`qux`\n');
  assert.match(md.render(out), /<code>foo<\/code><strong>:bar<\/strong> and <strong>baz:<\/strong><code>qux<\/code>/);
});

test('a line of code that wraps inside a sentence stays in the sentence, while code after a colon or a gap is a block', () => {
  assert.equal(convert(page([
    line('Run the command', 100),
    line([span('make all', 'mono')], 113, { size: 10 }),
    line('to build everything.', 126),
  ])), 'Run the command `make all` to build everything.\n');
  assert.equal(convert(page([
    line('Run this:', 100),
    line([span('make all', 'mono')], 113, { size: 10 }),
    line('Then go on.', 126),
  ])), 'Run this:\n\n```\nmake all\n```\n\nThen go on.\n');
  assert.equal(convert(page([
    line('Run the command', 100),
    line([span('make all', 'mono')], 140, { size: 10 }),
    line('to build everything.', 180),
  ])), 'Run the command\n\n```\nmake all\n```\n\nto build everything.\n');
});

test('a word hyphenated over a line break joins up even when the next line starts with a space', () => {
  assert.equal(convert(page([line('the multi-', 100), line([span(' '), span('  level table')], 113)])), 'the multi-level table\n');
});

test('escapeLineStart escapes what would start a Markdown block, and keeps leading spaces visible', () => {
  for (const [input, expected] of [['# h', '\\# h'], ['> q', '\\> q'], ['- d', '\\- d'], ['+ p', '\\+ p'], ['= e', '\\= e'], ['1234. n', '1234\\. n'], ['7) n', '7\\) n'], ['  two', '&nbsp;&nbsp;two'], ['\tt', '&nbsp;&nbsp;&nbsp;&nbsp;t'], ['plain', 'plain']]) {
    assert.equal(escapeLineStart(input), expected, input);
  }
});
