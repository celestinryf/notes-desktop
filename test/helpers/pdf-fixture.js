'use strict';
const fs = require('fs');
const { PDFDocument, StandardFonts } = require('pdf-lib');

async function makePdf(file, pages) {
  const doc = await PDFDocument.create();
  const fonts = {
    body: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    mono: await doc.embedFont(StandardFonts.Courier),
  };
  for (const lines of pages) {
    const p = doc.addPage([612, 792]);
    for (const l of lines) {
      let x = l.x ?? 72;
      for (const [text, font = 'body'] of l.runs) {
        if (!fonts[font]) throw new Error('Unknown fixture font: ' + font);
        const size = l.size ?? (font === 'mono' ? 10 : 11);
        p.drawText(text, { x, y: 792 - l.top, size, font: fonts[font] });
        x += fonts[font].widthOfTextAtSize(text, size);
      }
    }
  }
  fs.writeFileSync(file, await doc.save());
  return file;
}

const header = (n) => [
  { top: 40, runs: [['Course 101 Systems']] },
  { top: 770, x: 300, size: 10, runs: [[String(n)]] },
];

const GUIDE = [
  [
    ...header(1),
    { top: 90, size: 20, runs: [['Project Guide']] },
    { top: 130, size: 15, runs: [['Part A: Build']] },
    { top: 160, runs: [['The goal is to build a module that walks the page tables of every']] },
    { top: 173, runs: [['process and writes a report.']] },
    { top: 195, x: 90, runs: [['• ', 'body'], ['Allowed:', 'bold'], [' asking for an explanation of a concept.']] },
    { top: 211, x: 90, runs: [['• ', 'body'], ['Not allowed:', 'bold'], [' pasting this description into a tool']] },
    { top: 224, x: 108, runs: [['and asking for code.']] },
    { top: 246, runs: [['Call '], ['get_task_mm(task)', 'mono'], [' to take a reference.']] },
    { top: 270, runs: [['static int count(void)', 'mono']] },
    { top: 282, runs: [['{', 'mono']] },
    { top: 294, x: 96, runs: [['return 0;', 'mono']] },
    { top: 306, runs: [['}', 'mono']] },
  ],
  [
    ...header(2),
    { top: 90, size: 15, runs: [['Part B: Observe']] },
    { top: 120, x: 90, runs: [['1. Start the program and press ENTER.']] },
    { top: 136, x: 90, runs: [['2. Load your module.']] },
  ],
  [
    ...header(3),
    { top: 90, runs: [['The last page has one paragraph.']] },
  ],
];

const GUIDE_MD = [
  '# Project Guide',
  '',
  '## Part A: Build',
  '',
  'The goal is to build a module that walks the page tables of every process and writes a report.',
  '',
  '- **Allowed:** asking for an explanation of a concept.',
  '- **Not allowed:** pasting this description into a tool and asking for code.',
  '',
  'Call `get_task_mm(task)` to take a reference.',
  '',
  '```',
  'static int count(void)',
  '{',
  '    return 0;',
  '}',
  '```',
  '',
  '## Part B: Observe',
  '',
  '1. Start the program and press ENTER.',
  '2. Load your module.',
  '',
  'The last page has one paragraph.',
  '',
].join('\n');

module.exports = { makePdf, GUIDE, GUIDE_MD };
