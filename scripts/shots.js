'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { _electron: electron } = require('playwright-core');
const { tmpDir } = require('../test/helpers/tmp');
const { quitApp } = require('../test/helpers/quit-app');
const { execFileSync } = require('child_process');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 60 * 60 * 1000;

function parseArgs(argv) {
  const out = { scenes: null, themes: ['light', 'dark'], schemes: {}, size: { width: 1280, height: 800 }, out: path.join(os.tmpdir(), 'shots-notes-app'), list: false, eval: null, css: null, screen: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(a + ' needs a value'); return v; };
    if (a === '--scene' || a === '--scenes') out.scenes = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--theme') { const t = next(); out.themes = t === 'both' ? ['light', 'dark'] : [t]; }
    else if (a === '--scheme') out.schemes = parseSchemes(next());
    else if (a === '--size') { const m = /^(\d+)x(\d+)$/.exec(next()); if (!m) throw new Error('--size wants WIDTHxHEIGHT'); out.size = { width: +m[1], height: +m[2] }; }
    else if (a === '--out') out.out = path.resolve(next());
    else if (a === '--list') out.list = true;
    else if (a === '--screen') out.screen = true;
    else if (a === '--eval') { out.eval = path.resolve(next()); if (!fs.existsSync(out.eval)) throw new Error('No such file: ' + out.eval); }
    else if (a === '--css') { out.css = path.resolve(next()); if (!fs.existsSync(out.css)) throw new Error('No such file: ' + out.css); }
    else throw new Error('Unknown argument ' + a);
  }
  for (const t of out.themes) if (t !== 'light' && t !== 'dark') throw new Error('--theme is light, dark or both');
  return out;
}

function parseSchemes(value) {
  const { SCHEMES } = require('../src/shared/themes.mts');
  const known = (id) => { if (!Object.hasOwn(SCHEMES, id)) throw new Error('Unknown colour scheme "' + id + '"; known: ' + Object.keys(SCHEMES).join(', ')); return id; };
  if (!value.includes('=')) return { light: known(value), dark: known(value) };
  const schemes = {};
  for (const part of value.split(',')) {
    const pair = part.split('=').map((s) => s.trim());
    const [theme, id] = pair;
    if (pair.length !== 2 || (theme !== 'light' && theme !== 'dark')) throw new Error('--scheme wants a scheme, or light=<scheme>,dark=<scheme>');
    schemes[theme] = known(id);
  }
  return schemes;
}

async function sampleWordNote(dir) {
  const { Document, Packer, Paragraph, HeadingLevel, TextRun } = require('docx');
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ text: 'Trail report', heading: HeadingLevel.HEADING_1 }),
    new Paragraph({ children: [new TextRun('The north loop reopened on Saturday. '), new TextRun({ text: 'Bring water:', bold: true }), new TextRun(' the spring at mile four is dry.')] }),
    new Paragraph({ text: 'Conditions', heading: HeadingLevel.HEADING_2 }),
    new Paragraph({ text: 'Mud on the switchbacks below the ridge; the upper meadow is clear.' }),
  ] }] });
  const file = path.join(dir, 'Trail report.docx');
  fs.writeFileSync(file, await Packer.toBuffer(doc));
  const now = Date.now();
  return { id: 'n-word', title: 'Trail report.docx', body: '', tags: [], folderId: null, filePath: file, fileKind: 'docx', fileMtime: fs.statSync(file).mtimeMs, createdAt: now, updatedAt: now + 1000 };
}

const FAKE_TEX = path.join(__dirname, '..', 'test', 'fixtures', 'fake-tex');
const TRAIL_BIB = `@book{parkmap,
  author = {{Ridge Park Service}},
  title = {North loop trail map},
  year = {2026}
}

@article{meadow,
  author = {{Upper Meadow Survey}},
  title = {Springs of the upper meadow},
  journal = {Trail Notes Quarterly},
  year = {2025}
}
`;

const SAMPLE_FILES = {
  tex: ['trail.tex', String.raw`\documentclass{article}
\usepackage{amsmath}
\title{Trail notes}

\begin{document}
\maketitle

\section{Elevation}
The climb gains $\Delta h = 640\,\text{m}$ over the first loop.
% Check against the park map.

\end{document}
`],
  'tex-guide': ['trail-guide.tex', String.raw`\documentclass{article}
\usepackage{amsmath}
\usepackage{graphicx}
\newcommand{\elev}[1]{#1\,\text{m}}
\title{Trail guide}

\begin{document}
\maketitle

\section{Elevation}
The climb gains $\Delta h = \elev{640}$ over the first loop, as the park map shows.
\begin{equation}
  \label{eq:grade}
  g = \frac{\Delta h}{d}
\end{equation}

\section{Water}
The spring at mile four is dry; Equation~\ref{eq:grade} gives the steep part.
\begin{itemize}
  \item Bring two litres.
  \item Refill at the lake.
\end{itemize}

\bibliographystyle{plain}
\bibliography{trail}
\end{document}
`],
  txt: ['trail.txt', `Trail notes

The north loop reopened on Saturday. Bring water: the spring at mile four is dry.

Mud on the switchbacks below the ridge; the upper meadow is clear.
`],
  csv: ['trail-log.csv', `date,trail,distance_km,elevation_m,notes
2026-09-06,North loop,8.4,640,"Mud on the switchbacks, upper meadow clear"
2026-09-13,Ridge path,11.2,910,Spring at mile four is dry
2026-09-20,Lake trail,5.1,120,
2026-09-27,North loop,8.4,640,"Reopened after the storm; bring water"
`],
  'csv-wide': ['readings.csv', sampleReadings(150)],
  html: ['trail-board.html', '<!doctype html><html><head><meta charset="utf-8"><title>Trail board</title><style>body{font:15px system-ui,sans-serif;margin:24px;color:#1d2a22}h1{font-size:22px;margin:0 0 12px}li{padding:6px 0}</style></head>'
    + '<body><h1>Trail board</h1><ul id="stops"></ul><script>fetch("stops.json").then((r) => r.json()).then((d) => { for (const s of d.stops) { const li = document.createElement("li"); li.textContent = s; document.getElementById("stops").appendChild(li); } });</script></body></html>'],
  'url-down': ['localhost 59999.url', '[InternetShortcut]\r\nURL=http://localhost:59999/\r\n'],
  'url-remote': ['example.url', '[InternetShortcut]\r\nURL=https://example.com/\r\n'],
  png: ['ridge.png', samplePng(480, 300), 'image'],
  pdf: ['trail.pdf', samplePdf(), 'pdf'],
  js: ['trail.js', `// Elevation gain over the first loop, in metres.
const loop = { name: 'North loop', gain: 640, open: true };

export function describe(trail) {
  return trail.name + ': ' + trail.gain + ' m' + (trail.open ? '' : ' (closed)');
}
`],
};
function sampleReadings(rows) {
  const head = 'station,date,temp_c,humidity_pct,wind_kmh,pressure_hpa,rain_mm,notes';
  const out = [head];
  for (let i = 0; i < rows; i++) {
    const day = String(1 + (i % 28)).padStart(2, '0');
    const temp = i % 17 === 5 ? 'n/a' : (8 + ((i * 7) % 15) + (i % 10) / 10).toFixed(1);
    const rain = i % 4 ? '' : ((i % 9) * 0.6).toFixed(1);
    const note = i % 6 === 0 ? '"Test row ' + (i + 1) + ': a longer note, so the cell is cut short and shows its whole text on hover"' : '';
    out.push(['Test ' + (1 + (i % 3)), '2026-09-' + day, temp, 40 + ((i * 11) % 50), (i * 3) % 40, 1000 + ((i * 13) % 30), rain, note].join(','));
  }
  return out.join('\n') + '\n';
}
function samplePng(w, h) {
  const zlib = require('zlib');
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4;
      raw[o] = 240 - Math.round((x / w) * 120); raw[o + 1] = 120 + Math.round((y / h) * 80); raw[o + 2] = 62; raw[o + 3] = y < h / 6 ? 0 : 255;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data])) >>> 0);
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function sampleOfficeNote(dir, kind) {
  const name = { sheet: 'Trail readings.xlsx' }[kind];
  const file = path.join(dir, name);
  fs.copyFileSync(path.join(ROOT, 'scripts', 'fixtures', name), file);
  const now = Date.now();
  return { id: 'n-' + kind, title: name, body: '', tags: [], folderId: null, filePath: file, fileKind: kind, fileMtime: fs.statSync(file).mtimeMs, createdAt: now, updatedAt: now + 1500 };
}

function sampleVault(dir) {
  const root = path.join(dir, 'Garden vault');
  const files = {
    'Garden home.md': '# Garden home\n\nThe beds follow [[projects/Bed plan|the bed plan]]. New ideas go to [[Garden ideas]], and the [planting log](Planting%20log.md) tracks what went in. The [[Compost]] note is still to write.\n',
    'Garden ideas.md': '# Garden ideas\n\nA small pond by the fence, and a bench under the pear tree. Back to [[Garden home]].\n',
    'projects/Bed plan.md': '# Bed plan\n\nBeds first, then the gravel path. Start from [Garden home](../Garden%20home.md).\n',
    'Planting log.md': '# Planting log\n\n- Garlic along the south bed\n- Tulips by the gate\n',
    'Trail photos.md': '# Trail photos\n\nThe ridge in October:\n\n![[ridge.png]]\n\nThe same view, small: ![[ridge.png|200]]\n\nStill to scan: ![[summit.png]]\n',
  };
  for (const [rel, text] of Object.entries(files)) { const file = path.join(root, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  fs.mkdirSync(path.join(root, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(root, 'attachments', 'ridge.png'), samplePng(480, 300));
  return { id: 'v-garden', name: 'Garden vault', path: root, remote: '', autoSync: false, syncMinutes: 5, createdAt: Date.now() };
}

function samplePdf() {
  const lines = ['(Trail notes) Tj', '0 -28 Td (The north loop reopened on Saturday. Bring water: the spring at mile four is dry.) Tj', '0 -20 Td (Mud on the switchbacks below the ridge; the upper meadow is clear.) Tj', '0 -40 Td (Elevation: the climb gains 640 m over the first loop.) Tj'];
  const stream = 'BT /F1 18 Tf 72 700 Td ' + lines.join(' ') + ' ET';
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    '<</Length ' + stream.length + '>>stream\n' + stream + '\nendstream',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((o, i) => { offsets.push(body.length); body += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
  const xref = body.length;
  body += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  body += 'trailer<</Size ' + (objects.length + 1) + '/Root 1 0 R>>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

function sampleFileNote(dir, kind) {
  const [name, content, fileKind] = SAMPLE_FILES[kind];
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  const now = Date.now();
  const body = typeof content === 'string' ? content : '';
  return { id: 'n-' + kind, title: name, body, tags: [], folderId: null, filePath: file, fileKind: fileKind || 'text', fileMtime: fs.statSync(file).mtimeMs, createdAt: now, updatedAt: now + 2000 };
}

function seed(now) {
  const f = (id, name, extra) => Object.assign({ id, name, parentId: null, createdAt: now - 30 * DAY }, extra);
  const folders = [
    f('f-work', 'Work'),
    f('f-proj', 'Project Atlas', { parentId: 'f-work' }),
    f('f-home', 'Home'),
    f('f-book', 'Field guide', { book: true, pageOrder: ['b1', 'b2', 'b3'] }),
  ];
  let t = 0;
  const n = (id, title, body, extra) => Object.assign({ id, title, body, tags: [], folderId: null, pinned: false, createdAt: now - (40 - t) * DAY, updatedAt: now - (t++) * 3.7 * 60 * 60 * 1000 }, extra);
  const notes = [
    n('n-plan', 'Q4 planning', [
      '## Goals',
      'Ship the sync rewrite before the holiday freeze, and cut the cold-start time in half.',
      '',
      '- [x] Draft the migration plan',
      '- [x] Review it with the storage team',
      '- [ ] Benchmark the new index on the large test vault',
      '- [ ] Write the rollback runbook',
      '',
      '## Open questions',
      '> Do we keep the old format readable for one release, or two?',
      '',
      'The index lives in `index.db` next to the notes. A rebuild takes about **40 seconds** on the big vault, which is too slow to run at startup.',
      '',
      '| Milestone | Owner | Due |',
      '| --- | --- | --- |',
      '| Migration plan | Dana | Oct 24 |',
      '| Benchmarks | Sam | Nov 2 |',
      '| Rollback runbook | Dana | Nov 9 |',
      '',
      '```js',
      'const index = await openIndex(vault, { rebuild: false });',
      '```',
    ].join('\n'), { tags: ['work', 'planning'], folderId: 'f-proj', pinned: true }),
    n('n-1on1', '1:1 with Sam', 'Talked through the benchmark setup. Sam wants a second machine with a slow disk to catch the worst case.\n\n- Borrow the old laptop from IT\n- Share the vault generator script', { tags: ['work'], folderId: 'f-work' }),
    n('n-groceries', 'Groceries', '- [ ] Oat milk\n- [ ] Lemons\n- [x] Coffee beans\n- [ ] Rice\n- [ ] Something for Friday dinner', { folderId: 'f-home', tags: ['errands'] }),
    n('n-reading', 'Reading list', '1. *The Design of Everyday Things*, Don Norman\n2. *Thinking with Type*, Ellen Lupton\n3. *A Pattern Language*, Christopher Alexander\n\nStarted Norman again. The chapter on feedback is the one to reread every year.', { tags: ['books'] }),
    n('n-ideas', 'Ideas for the garden', 'Move the herbs to the south bed, where they get the afternoon sun. Try garlic in October.\n\nAsk the neighbour about the fence before spring.', { folderId: 'f-home' }),
    n('n-retro', 'Sprint retro notes', '## What went well\nThe new review checklist caught two real bugs.\n\n## What to change\nStand-ups ran long. Try a 10 minute cap with a visible timer.', { tags: ['work', 'meetings'], folderId: 'f-work' }),
    n('n-quick', 'Untitled', 'Call the dentist about moving Thursday.', {}),
    n('n-long', 'Notes on writing tools', Array.from({ length: 6 }, (_, i) => `## Part ${i + 1}\nA good writing tool disappears while you write and shows up the moment you need it. The interface should never ask for attention it has not earned. Typography carries most of the experience: the measure, the leading and the contrast decide whether a long session feels calm or tiring.\n`).join('\n'), { tags: ['writing'] }),
    n('b1', 'Getting started', 'This guide collects what we learned on the trail.\n\nEach page covers one region.', { folderId: 'f-book' }),
    n('b2', 'Birds of the ridge', 'Ravens nest on the north face. Listen for the knocking call in the early morning.', { folderId: 'f-book' }),
    n('b3', 'Wildflowers', 'Lupine blooms in late June above the tree line.', { folderId: 'f-book' }),
    n('n-math', 'Physics revision', String.raw`## Kinematics
A ball dropped from rest falls $d = \tfrac{1}{2} g t^2$ after $t$ seconds, with $g \approx 9.81\,\mathrm{m/s^2}$.

$$
v^2 = u^2 + 2as
$$

## Chemistry
Burning methane: $\ce{CH4 + 2O2 -> CO2 + 2H2O}$.

The lab kit costs $40 and the goggles $12, so the club pays the rest.`, { tags: ['school'] }),
  ];
  return { schemaVersion: 1, settings: { hotkey: 'Control+Alt+Shift+F7', openAtLogin: false, gitEnabled: false }, folders, vaults: [], notes };
}

const openNote = (title) => async (page) => {
  if ((await page.inputValue('#titleInput').catch(() => '')) === title && await page.isVisible('#titleInput')) return;
  const row = page.locator('.note-row', { hasText: title }).first();
  if (await row.count() && await row.isVisible()) await row.click();
  else {
    await page.keyboard.press('ControlOrMeta+p');
    await sleep(250);
    await page.keyboard.type(title);
    await sleep(400);
    await page.keyboard.press('Enter');
  }
  await sleep(500);
};
const pdfTextBox = (text) => async (page) => {
  await page.waitForSelector('#pdfEditor .pdfViewer .page canvas', { timeout: 60000 });
  await sleep(600);
  await page.click('[data-pdf-mode="text"]');
  await page.waitForSelector('#pdfEditor .text-marks.is-active');
  const at = await page.$eval('#pdfEditor .pdfViewer .page', (p) => { const b = p.getBoundingClientRect(); return { x: b.left + b.width * 0.55, y: b.top + 120 }; });
  await page.mouse.click(at.x, at.y);
  await page.waitForSelector('#pdfEditor .text-mark.is-editing');
  await page.keyboard.type(text);
  await sleep(400);
};
const typeAtEnd = (text, newLine) => async (page) => {
  await page.click('.rich-editor-content');
  await page.keyboard.press('Control+End');
  await sleep(200);
  if (newLine) await page.keyboard.press('Enter');
  await page.keyboard.type(text);
  await sleep(400);
};
const key = (combo) => async (page) => { await page.keyboard.press(combo); await sleep(350); };
const selectLastLine = async (page) => { await page.click('.rich-editor-content'); await page.keyboard.press('Control+End'); await page.keyboard.press('Shift+Home'); await sleep(200); };
const linkDialog = (query) => steps(openNote('Ideas for the garden'), selectLastLine, key('ControlOrMeta+k'), async (page) => { if (query) await page.fill('#linkInput', query); await sleep(400); });
const steps = (...fns) => async (page, app) => { for (const fn of fns) await fn(page, app); };
const SLOW_HOOKS = path.join(os.tmpdir(), 'notes-shots-slow-hooks');
const SLOW_HOOKS_ENV = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: SLOW_HOOKS.replace(/\\/g, '/') };
const slowCommits = (seconds) => async () => {
  fs.mkdirSync(SLOW_HOOKS, { recursive: true });
  fs.writeFileSync(path.join(SLOW_HOOKS, 'pre-commit'), '#!/bin/sh\nsleep ' + seconds + '\n');
};
const untilStatus = (label) => async (page) => {
  for (let i = 0; i < 60; i++) {
    if (await page.evaluate(() => document.getElementById('historyStatusBtn').textContent.trim()) === label) return;
    await sleep(250);
  }
  throw new Error('the sidebar never read ' + label);
};
const realFocus = async (page) => { const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }); };
const firstWindow = (app, action) => app.evaluate(({ BrowserWindow }, act) => { const w = BrowserWindow.getAllWindows()[0]; if (act === 'hide') { w.hide(); return; } w.showInactive(); w.webContents.send('app:shown'); }, action);

function refusingGitHub() {
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitHub"' }); res.end(); });
  server.unref();
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const env = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'url.http://127.0.0.1:' + server.address().port + '/.insteadOf', GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
      GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
    };
    resolve({ env, close: () => new Promise((done) => server.close(done)) });
  }));
}

const SCENES = {
  empty: { about: 'No note open (the last tab closed)', run: key('ControlOrMeta+w') },
  main: { about: 'A long, rich note open with the list and sidebar', run: openNote('Q4 planning') },
  'short-note': { about: 'A short checklist note', run: openNote('Groceries') },
  source: { about: 'The Markdown source of a note (Ctrl+E): headings, list marks, emphasis and code spans as text', run: steps(openNote('Q4 planning'), key('ControlOrMeta+e')) },
  math: { about: 'A note with formulas: inline math in a sentence, a display block, a chemistry line, and prices that stay text', run: openNote('Physics revision') },
  'math-edit': { about: 'The formula popover open on an inline formula: the TeX field, the hint and Done', run: steps(openNote('Physics revision'), async (page) => { await page.click('#richEditor .math-inline >> nth=0'); await sleep(400); }) },
  'math-error': { about: 'The formula popover on a display block with a TeX mistake: the error line under the field, and the block drawn in the error colour', run: steps(openNote('Physics revision'), async (page) => { await page.click('#richEditor .math-block'); await sleep(300); await page.keyboard.press('End'); await page.keyboard.type(' \\fracc{1}{2}'); await sleep(400); }) },
  'tags-folded': { about: 'Tags folded in the sidebar: History, Open file and Settings stay pinned to its bottom', settings: { tagsCollapsed: true }, run: openNote('Q4 planning') },
  focus: { about: 'Sidebar and list hidden: the writing view', run: steps(openNote('Notes on writing tools'), key('ControlOrMeta+\\'), key('ControlOrMeta+Shift+\\')) },
  find: { about: 'Find and replace in a note', run: steps(openNote('Q4 planning'), key('ControlOrMeta+h')) },
  'find-options': { about: 'Find with Match case on: the pressed cell, and the count narrowed', run: steps(openNote('Q4 planning'), key('ControlOrMeta+f'), async (page) => { await page.fill('#findInput', 'the'); await sleep(200); await page.click('#findCaseBtn'); await sleep(300); }) },
  settings: { about: 'The settings dialog', run: key('ControlOrMeta+,') },
  share: { about: 'The share menu', run: steps(openNote('Q4 planning'), key('ControlOrMeta+Shift+s')) },
  book: { about: 'A book: pages as tabs', run: openNote('Birds of the ridge') },
  bot: { about: 'The Claude Code panel', run: steps(openNote('Q4 planning'), key('ControlOrMeta+Shift+a')) },
  search: { about: 'Searching the list', run: async (page) => { await page.keyboard.press('ControlOrMeta+Shift+f'); await page.keyboard.type('bench'); await sleep(500); } },
  trash: { about: 'The trash view, empty', run: async (page) => { await page.locator('[data-view="trash"]').first().click(); await sleep(400); } },
  library: { about: 'History and backup: versions listed by the notes they changed, history on, no backup set up', settings: { gitEnabled: true }, env: { NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(async () => { await sleep(1500); }, openNote('Q4 planning'), typeAtEnd('Next step: a dry run.', true), async () => { await sleep(1500); }, openNote('Groceries'), typeAtEnd('Lemons', true), async () => { await sleep(1500); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }) },
  'history-diff': { about: 'Earlier versions of a note as a diff against the note now: the sentence the version had in green, the one it lacks struck through in red, and the compare select', settings: { gitEnabled: true }, env: { NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(async () => { await sleep(1500); }, openNote('Q4 planning'), async (page) => { await page.click('.rich-editor-content'); await page.keyboard.press('Control+End'); for (let i = 0; i < 3; i++) await page.keyboard.press('Enter'); await page.keyboard.type('Budget review moved to the first week of March.'); await sleep(1500); }, selectLastLine, async (page) => { await page.keyboard.type('Budget review stays in February, with the hiring plan folded in.'); await sleep(1500); }, key('ControlOrMeta+Shift+h'), async () => { await sleep(1000); }) },
  'library-synced': { about: 'History and sync with a repository set and in sync: Synced just now, Sync now', settings: { gitEnabled: true }, syncRemote: true, env: { NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(openNote('Groceries'), typeAtEnd('Lemons', true), async () => { await sleep(3000); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }) },
  'library-signed-in': { about: 'History and sync with a repository set and the GitHub sign-in kept: the account sentence and Change repository…', settings: { gitEnabled: true }, syncRemote: true, env: { NOTES_APP_DRY_GITHUB: 'signed-in', NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(openNote('Groceries'), typeAtEnd('Lemons', true), async () => { await sleep(3000); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }) },
  'library-nogit': { about: 'History and sync when Notes cannot start git: the status row, the reason and How to get git', settings: { gitEnabled: true }, env: { LOCAL_GIT_DIRECTORY: path.join(os.tmpdir(), 'notes-shots-nogit'), Path: 'C:\\Windows\\System32', PATH: 'C:\\Windows\\System32' }, run: steps(async () => { await sleep(1500); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(600); }) },
  'github-code': { about: 'Sync with GitHub, step 1: the one-time code to enter on github.com, Open github.com and Copy code', settings: { gitEnabled: true }, env: { NOTES_APP_DRY_GITHUB: 'code' }, run: steps(key('ControlOrMeta+Shift+b'), async () => { await sleep(600); }, async (page) => { await page.click('#libraryPrimaryBtn'); await sleep(400); }, async (page) => { await page.click('#githubPrimaryBtn'); await sleep(600); }) },
  'github-repo': { about: 'Sync with GitHub, step 2: signed in, choosing a new private repository or an existing one', settings: { gitEnabled: true }, env: { NOTES_APP_DRY_GITHUB: 'signed-in' }, run: steps(key('ControlOrMeta+Shift+b'), async () => { await sleep(600); }, async (page) => { await page.click('#libraryPrimaryBtn'); await sleep(800); }) },
  'settings-history': { about: 'Settings › History with the GitHub account line and its button', settings: { gitEnabled: true }, env: { NOTES_APP_DRY_GITHUB: 'signed-in' }, run: steps(key('ControlOrMeta+,'), async (page) => { await page.click('a[href="#set-history"]'); await sleep(500); }) },
  'library-saving': { about: 'Save a version while git is slow (a pre-commit hook sleeps): the Saving a version… toast', settings: { gitEnabled: true }, env: Object.assign({ NOTES_APP_GIT_DEBOUNCE_MS: '600000' }, SLOW_HOOKS_ENV), run: steps(slowCommits(6), openNote('Groceries'), typeAtEnd('Lemons', true), key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }, async (page) => { await page.click('#librarySaveBtn'); await sleep(1000); }) },
  'library-off': { about: 'History and backup with history off: the way to turn it on', run: steps(key('ControlOrMeta+Shift+b'), async () => { await sleep(600); }) },
  'sync-sign-in-rejected': { about: 'Started hidden, as at login: GitHub refuses the kept sign-in in the first sync, the toast with Sign in waits until the window is shown, and the sidebar reads Sign in to sync', settings: { gitEnabled: true }, refusingRemote: true, env: { NOTES_APP_START_HIDDEN: '1', NOTES_APP_DRY_GITHUB: 'rejected', NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(realFocus, untilStatus('Sign in to sync'), async (page, app) => {
    if (await page.evaluate(() => !document.getElementById('toast').classList.contains('hidden'))) throw new Error('the sign-in toast showed while the window was hidden');
    await firstWindow(app, 'show');
    await sleep(1200);
  }) },
  'library-sign-in-rejected': { about: 'History and sync after GitHub refused the kept sign-in: the reason, the account line, Sign in with GitHub… as the primary and Try again', settings: { gitEnabled: true }, refusingRemote: true, env: { NOTES_APP_DRY_GITHUB: 'rejected', NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(openNote('Groceries'), typeAtEnd('Lemons', true), async () => { await sleep(4000); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }) },
  'library-error': { about: 'History and backup when the backup fails: the plain reason, details, and the status row in the sidebar', settings: { gitEnabled: true, gitRemote: 'https://github.invalid/you/notes-backup.git' }, env: { NOTES_APP_GIT_DEBOUNCE_MS: '300' }, run: steps(openNote('Groceries'), typeAtEnd('Lemons', true), async () => { await sleep(4000); }, key('ControlOrMeta+Shift+b'), async () => { await sleep(1200); }) },
  'trashed-toast': { about: 'A note moved to the trash from the More menu: the toast with Undo (the shots cannot reach the Recycle Bin, so this is the fallback wording)', run: steps(openNote('Q4 planning'), async (page) => { await page.click('#moreBtn'); await sleep(300); }, async (page) => { await page.click('#deleteBtn'); await sleep(500); }) },
  palette: { about: 'The command palette, empty query', run: key('ControlOrMeta+p') },
  'palette-query': { about: 'The command palette, typing', run: async (page) => { await page.keyboard.press('ControlOrMeta+p'); await sleep(250); await page.keyboard.type('plan'); await sleep(400); } },
  more: { about: 'The More menu of a note', run: steps(openNote('Q4 planning'), async (page) => { await page.click('#moreBtn'); await sleep(300); }) },
  'more-file': { about: 'The More menu of a file note: the "This file" group with Show in Explorer, Open with the default app and Convert to…', file: 'js', run: steps(openNote('trail.js'), async (page) => { await page.click('#moreBtn'); await sleep(300); }) },
  'more-kept-out': { about: 'The More menu of a note kept out of history: the item reads "Record in history again"', keepOut: ['n-plan'], run: steps(openNote('Q4 planning'), async (page) => { await page.click('#moreBtn'); await sleep(300); }) },
  'history-kept-out': { about: 'Earlier versions of a note kept out of history: the notice and the way back', keepOut: ['n-plan'], settings: { gitEnabled: true }, run: steps(openNote('Q4 planning'), key('ControlOrMeta+Shift+h'), async () => { await sleep(800); }) },
  'keep-out-toast': { about: 'Keeping a note out of history from the More menu: the toast with Undo', run: steps(openNote('Q4 planning'), async (page) => { await page.click('#moreBtn'); await sleep(300); }, async (page) => { await page.click('#historyKeepBtn'); await sleep(500); }) },
  slash: { about: 'The "/" block menu in a note', run: steps(openNote('Ideas for the garden'), typeAtEnd('/', true)) },
  'slash-query': { about: 'The "/" block menu, filtered', run: steps(openNote('Ideas for the garden'), typeAtEnd('/che', true)) },
  'link-dialog': { about: 'The Link dialog (Ctrl+K on selected text): one field, the six most recent notes under it', run: linkDialog('') },
  'link-dialog-query': { about: 'The Link dialog searching the notes as you type', run: linkDialog('gro') },
  'link-dialog-web': { about: 'The Link dialog with a web address typed: the address row first, active', run: linkDialog('https://example.com/trails') },
  'link-dialog-existing': { about: 'The Link dialog reopened on a link: its address chosen, Remove link in the footer', run: steps(linkDialog('https://example.com/trails'), key('Enter'), key('ControlOrMeta+k')) },
  'link-dialog-none': { about: 'The Link dialog when nothing matches: one line, Apply disabled', run: linkDialog('qqqq') },
  wikilink: { about: 'The "[[" note picker', run: steps(openNote('Ideas for the garden'), typeAtEnd(' [[gro')) },
  'table-aligned': { about: 'A table with left, right and centred columns, and a picture alone in a cell, rendered', bodies: { 'n-groceries': 'Times on the ridge loop this month.\n\n| Day     | Distance | Time  | Note        |\n| :------ | -------: | ----: | :---------: |\n| Monday  |   6.2 km | 41:10 |    easy     |\n| Friday  |  11.8 km | 79:45 | ![ridge](ridge.png) |\n| Sunday  |   8.0 km | 52:03 |   windy     |' }, run: openNote('Groceries') },
  'list-view': { about: 'The note list as one flat list (the title-row switch; folders are the default)', settings: { listMode: 'list', listLayout: 1 }, run: openNote('Q4 planning') },
  'list-view-small': { about: 'The cards in a small window (820x560)', size: { width: 820, height: 560 }, settings: { listMode: 'list', listLayout: 1 }, run: openNote('Q4 planning') },
  'list-marks-narrow': { about: 'The cards in the narrowest note list with a long folder name: the folder mark ends in an ellipsis', folderNames: { 'f-proj': 'Project Atlas and the storage rewrite' }, settings: { listMode: 'list', listLayout: 1, listWidth: 220 }, run: openNote('Q4 planning') },
  'tree-marks-narrow': { about: 'The folder tree in the narrowest note list: a pinned note from a long-named folder, whose mark ends in an ellipsis', folderNames: { 'f-proj': 'Project Atlas and the storage rewrite' }, pin: ['n-retro'], settings: { listWidth: 220 }, run: openNote('Q4 planning') },
  'list-search': { about: 'Search results: two-line rows with the matching words under each title', run: steps(openNote('Q4 planning'), async (page) => { await page.fill('#searchInput', 'the'); await sleep(800); }) },
  'tree-see-more': { about: 'An open folder with twelve notes in the folder view: ten, then a "See 2 more" row', run: async (page) => {
    const folderId = await page.evaluate(async () => {
      const f = await window.notesApi.folders.create({ name: 'Long folder' });
      for (let i = 1; i <= 12; i++) await window.notesApi.notes.create({ title: 'Entry ' + i, body: 'Line ' + i, folderId: f.id });
      return f.id;
    });
    await page.click('.nav-item[data-view="all"]');
    await sleep(400);
    await page.click('.note-tree .tree-folder[data-id="' + folderId + '"]');
    await sleep(500);
  } },
  'tree-pinned': { about: 'All notes as a folder tree: every pinned note first (one from a folder carries its name), and an open folder lists its own pinned notes first', pin: ['n-reading', 'n-retro', 'b2'], settings: { treeExpanded: ['f-work', 'f-proj'] }, run: openNote('Q4 planning') },
  'tree-pinned-in-folder': { about: 'The in-folder copy of a pinned note clicked: it alone is selected, with the headings under it', pin: ['n-reading', 'n-retro'], settings: { treeExpanded: ['f-work', 'f-proj'] }, run: steps(openNote('Q4 planning'), async (page) => { await page.click('.tree-note[data-key="n:n-plan"]'); await sleep(600); }) },
  'tree-pinned-folder': { about: 'A folder (Work) as a tree: its own pinned notes above its subfolders', pin: ['n-retro', 'n-1on1'], settings: { lastFolderId: 'f-work', treeExpanded: ['f-proj'] }, run: openNote('1:1 with Sam') },
  'related-vault': { about: 'A vault note whose [[wikilinks]] and Markdown links show in the related panel', vault: true, run: steps(async () => { await sleep(1500); }, openNote('Garden home')) },
  'embed-pictures': { about: 'Picture embeds in a vault note: ![[ridge.png]] from another folder, a sized one, and a missing one', vault: true, run: steps(async () => { await sleep(1500); }, openNote('Trail photos'), async () => { await sleep(800); }) },
  'embed-pictures-end': { about: 'The end of the same note: the sized embed and a missing picture, which keeps the unresolved link look', vault: true, run: steps(async () => { await sleep(1500); }, openNote('Trail photos'), async (page) => { await sleep(800); await page.evaluate(() => { const s = document.querySelector('.editor-scroll'); if (s) s.scrollTop = s.scrollHeight; }); await sleep(400); }) },
  'wikilink-selected': { about: 'A wikilink selected in the rendered view (clicked, or reached with the arrow keys)', vault: true, run: steps(async () => { await sleep(1500); }, openNote('Garden home'), async (page) => { await page.click('.rich-editor-content a.wikilink >> nth=1'); await sleep(400); }) },
  pinned: { about: 'The Pinned view: always a flat list, with the folder of each note trailing', pin: ['n-reading', 'n-retro', 'b2'], run: async (page) => { await page.locator('[data-view="pinned"]').first().click(); await sleep(400); } },
  'settings-search': { about: 'Settings filtered by a search: only matching settings and sections stay', run: async (page) => { await page.keyboard.press('ControlOrMeta+,'); await sleep(400); await page.keyboard.type('width'); await sleep(400); } },
  'settings-appearance': { about: 'Settings > Appearance: theme, the scheme swatches, the custom colour pickers', run: async (page) => { await page.keyboard.press('ControlOrMeta+,'); await sleep(400); await page.click('#settingsNav a[href="#set-appearance"]'); await sleep(400); } },
  'settings-unsaved': { about: 'Settings with an unsaved change (the theme previewed on the page) and the Save changes button live', run: async (page) => { await page.keyboard.press('ControlOrMeta+,'); await sleep(400); await page.click('#settingsNav a[href="#set-appearance"]'); await page.click('.scheme-swatch[data-scheme="slate"]'); await sleep(400); } },
  'settings-save-prompt': { about: 'Closing Settings with unsaved changes: the Save your changes? question', run: async (page) => { await page.keyboard.press('ControlOrMeta+,'); await sleep(400); await page.click('.scheme-swatch[data-scheme="forest"]'); await page.keyboard.press('Escape'); await sleep(400); } },
  'settings-search-none': { about: 'A settings search with no match', run: async (page) => { await page.keyboard.press('ControlOrMeta+,'); await sleep(400); await page.keyboard.type('zzqx'); await sleep(400); } },
  'folder-drop-line': { about: 'Dragging the Work folder above Home in the sidebar: the accent line says where it lands', run: async (page) => {
    await page.evaluate(() => {
      const byName = (n) => [...document.querySelectorAll('.folder-row')].find((r) => r.querySelector('.row-name')?.textContent === n);
      const from = byName('Work'), to = byName('Home');
      const dt = new DataTransfer();
      dt.setData('text/x-folder-id', from.dataset.id);
      from.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
      const r = to.getBoundingClientRect();
      to.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 2 }));
    });
    await sleep(200);
  } },
  'folder-menu': { about: 'The folder menu on Project Atlas, an only child: Move out shows, Move up, down and in do not', run: async (page) => {
    await page.click('.folder-row:has(.row-name:text-is("Project Atlas"))', { button: 'right' });
    await page.waitForSelector('#folderMenu:not(.hidden)');
    await sleep(300);
  } },
  'folder-menu-sibling': { about: 'The folder menu on Home, the middle root folder: every move item shows with its shortcut', run: async (page) => {
    await page.click('.folder-row:has(.row-name:text-is("Home"))', { button: 'right' });
    await page.waitForSelector('#folderMenu:not(.hidden)');
    await sleep(300);
  } },
  'folder-drop-line-first': { about: 'Dragging Field guide to the bottom of the open Work folder: the line sits at the children\u2019s indent, so it will become the first folder inside Work', run: async (page) => {
    await page.evaluate(() => {
      const byName = (n) => [...document.querySelectorAll('.folder-row')].find((r) => r.querySelector('.row-name')?.textContent === n);
      const from = byName('Field guide'), to = byName('Work');
      const dt = new DataTransfer();
      dt.setData('text/x-folder-id', from.dataset.id);
      from.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
      const r = to.getBoundingClientRect();
      to.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.bottom - 2 }));
    });
    await sleep(200);
  } },
  'folder-drop-line-list': { about: 'Dragging the Field guide folder below Home in the note list: the same line, at the row’s indent', run: async (page) => {
    await page.evaluate(() => {
      const byName = (n) => [...document.querySelectorAll('.note-tree .tree-folder')].find((r) => r.querySelector('.row-name')?.textContent === n);
      const from = byName('Field guide'), to = byName('Home');
      const dt = new DataTransfer();
      dt.setData('text/x-folder-id', from.dataset.id);
      from.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
      const r = to.getBoundingClientRect();
      to.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.bottom - 2 }));
    });
    await sleep(200);
  } },
  'sidebar-float': { about: 'The sidebar unpinned, floated in from the left edge', settings: { sidebarCollapsed: true }, run: async (page) => { await page.mouse.move(2, 400); await sleep(600); } },
  'hint-pop': { about: 'A tip in the editor\u2019s bottom-right corner after hiding the sidebar: small, no dimmed screen, gone after five seconds', settings: { hintsShown: ['palette'] }, run: steps(openNote('Q4 planning'), key('ControlOrMeta+\\'), async () => { await sleep(300); }) },
  'sidebar-hidden': { about: 'The sidebar hidden with a note open: no rail, the note list at the window edge', settings: { sidebarCollapsed: true }, run: steps(openNote('Q4 planning'), async (page) => { await page.mouse.move(700, 400); await sleep(400); }) },
  'sidebar-float-toggles': { about: 'The hidden sidebar floated in, the pointer on its sidebar toggle: the same header as when docked', settings: { sidebarCollapsed: true }, run: steps(openNote('Q4 planning'), async (page) => { await page.mouse.move(2, 400); await sleep(600); await page.hover('#toggleSidebarBtn'); await sleep(300); }) },
  'sidebar-float-narrow': { about: 'A narrow window: the sidebar floats in with both toggles in its header', size: { width: 900, height: 640 }, run: steps(openNote('Q4 planning'), async (page) => { await page.mouse.move(2, 300); await sleep(600); await page.hover('#toggleListBtn'); await sleep(300); }) },
  'sidebar-float-resize': { about: 'The floating sidebar widened by dragging its right edge, the handle still under the pointer', settings: { sidebarCollapsed: true }, run: async (page) => {
    await page.mouse.move(2, 400); await sleep(600);
    const box = await page.locator('#sidebarResizer').boundingBox();
    const x = box.x + box.width / 2, y = box.y + 300;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 40, y, { steps: 4 }); await page.mouse.move(x + 80, y, { steps: 4 }); await page.mouse.up();
    await page.mouse.move(x + 80, y); await sleep(500);
  } },
  'two-tabs': { about: 'Two tabs open: the tabs show (with one, they do not)', run: steps(openNote('Q4 planning'), key('ControlOrMeta+t'), openNote('Groceries')) },
  'band-zoomed': { about: 'Zoomed to 120% with four tabs open: the top band against the window buttons', settings: { zoomLevel: 1 }, run: steps(openNote('Q4 planning'), key('ControlOrMeta+t'), openNote('Groceries'), key('ControlOrMeta+t'), openNote('Reading list'), key('ControlOrMeta+t'), openNote('Notes on writing tools')) },
  'band-folded': { about: 'A narrow window in split view: the actions that do not fit fold into More, shown open', size: { width: 900, height: 640 }, run: steps(openNote('Q4 planning'), async (page) => { await page.click('#splitViewBtn'); await sleep(1500); await page.click('#moreBtn'); await sleep(400); }) },
  'scheme-custom': { about: 'A custom colour scheme (test colours), derived from three seeds per mode', settings: { colorScheme: 'custom', customColors: {
    light: { background: '#f2f5f7', text: '#1b2530', accent: '#2b6cb0' }, dark: { background: '#141a21', text: '#e3e9ef', accent: '#5b9bd5' } } }, run: openNote('Q4 planning') },
  word: { about: 'A Word document open in WordCraft (needs its web build)', word: true, run: steps(openNote('Trail report.docx'), async () => { await sleep(8000); }) },
  sheet: { about: 'A spreadsheet open in GridCraft (needs its web build)', office: 'sheet', run: steps(openNote('Trail readings.xlsx'), async () => { await sleep(8000); }) },
  'sheet-nobuild': { about: 'A spreadsheet with no GridCraft build: the banner and "Open with…"', office: 'sheet', env: { NOTES_APP_NO_GRIDCRAFT: '1' }, run: openNote('Trail readings.xlsx') },
  tex: { about: 'A LaTeX file open in the code editor', file: 'tex', run: openNote('trail.tex') },
  'tex-small': { about: 'The code editor in a small window', file: 'tex', size: { width: 820, height: 560 }, run: openNote('trail.tex') },
  'tex-focus': { about: 'The code editor focused: caret, active line and number', file: 'tex', run: steps(openNote('trail.tex'), async (page) => { await page.click('#codeHost .cm-line >> nth=8'); await page.keyboard.press('End'); await sleep(300); }) },
  'tex-compiled': { about: 'A LaTeX file after Compile with the stand-in engine: the Compile button, its options chevron and "Compiled" in the file row', file: 'tex', env: { NOTES_APP_TEX_DIR: FAKE_TEX }, run: steps(openNote('trail.tex'), async (page) => { await page.click('#compileBtn'); await page.waitForSelector('#compileStatus[data-tone="ok"]', { timeout: 15000 }); await sleep(300); }) },
  'tex-errors': { about: 'The compile results open after a run with one error and one warning: the summary, the rows with their file and line, Open the PDF and Show the full log', file: 'tex', env: { NOTES_APP_TEX_DIR: FAKE_TEX }, run: steps(openNote('trail.tex'), async (page) => { await page.click('#codeHost .cm-line >> nth=9'); await page.keyboard.press('End'); await page.keyboard.type(' See Figure~\\ref{fig:loop}. \\FAKEWARNING'); await page.click('#codeHost .cm-line >> nth=10'); await page.keyboard.press('End'); await page.keyboard.type(' \\FAKEERROR'); await sleep(500); await page.click('#compileBtn'); await page.waitForSelector('#compileStatus[data-tone="danger"]', { timeout: 15000 }); await page.click('#compileStatus'); await sleep(400); }) },
  'tex-menu': { about: 'The Compile options menu: the engine, Stop on the first error, Show the full log, Clear build files, Look for TeX again', file: 'tex', env: { NOTES_APP_TEX_DIR: FAKE_TEX }, run: steps(openNote('trail.tex'), async (page) => { await page.click('#compileBtn'); await page.waitForSelector('#compileStatus[data-tone="ok"]', { timeout: 15000 }); await page.click('#compileMenuBtn'); await sleep(400); }) },
  'tex-preview': { about: 'A LaTeX file and its compiled PDF side by side after Compile: the source on the left, the PDF on the right, the two arrows on the divider, and the place of the caret line flashing in the PDF after Ctrl+Alt+J', file: 'tex', env: { NOTES_APP_TEX_DIR: FAKE_TEX }, run: steps(openNote('trail.tex'), async (page) => { await page.click('#compileBtn'); await page.waitForSelector('#compileStatus[data-tone="ok"]', { timeout: 15000 }); await page.waitForSelector('#panePeer', { timeout: 15000 }); for (let i = 0; i < 60; i++) { const g = page.frames().find((f) => /pane=right/.test(f.url())); if (g && await g.evaluate(() => !!document.querySelector('#pdfEditor .pdfViewer .page canvas')).catch(() => false)) break; await sleep(250); } await page.waitForSelector('#syncArrows:not(.hidden)', { timeout: 8000 }); await page.click('#codeHost .cm-line >> nth=8'); await page.keyboard.press('ControlOrMeta+Alt+j'); await sleep(500); }) },
  'tex-complete': { about: 'Typing \\cite{ in a LaTeX file: the suggestions from the .bib file beside it, key on the left, author, year and title on the right', file: 'tex-guide', extraFiles: { 'trail.bib': TRAIL_BIB }, run: steps(openNote('trail-guide.tex'), async (page) => { await page.click('#codeHost .cm-line >> nth=17'); await page.keyboard.press('End'); await page.keyboard.type(' See \\cite{'); await page.waitForSelector('.cm-tooltip-autocomplete', { timeout: 8000 }); await sleep(400); }) },
  'tex-marks': { about: 'A compile error and a warning marked on their lines: the wavy underline, the dot in the gutter, and the message on hover', file: 'tex-guide', extraFiles: { 'trail.bib': TRAIL_BIB }, env: { NOTES_APP_TEX_DIR: FAKE_TEX }, run: steps(openNote('trail-guide.tex'), async (page) => { await page.click('#codeHost .cm-line >> nth=10'); await page.keyboard.press('End'); await page.keyboard.type(' \\FAKEERROR'); await page.click('#codeHost .cm-line >> nth=17'); await page.keyboard.press('End'); await page.keyboard.type(' \\FAKEWARNING'); await sleep(500); await page.click('#compileBtn'); await page.waitForSelector('#compileStatus[data-tone="danger"]', { timeout: 15000 }); await page.waitForSelector('#codeHost .cm-lintRange-error', { timeout: 8000 }); await page.hover('#codeHost .cm-lintRange-error'); await page.waitForSelector('.cm-tooltip-lint', { timeout: 8000 }); await sleep(300); }) },
  'tex-fold': { about: 'Fold all (Ctrl+Alt+[) in a LaTeX file: each section folded to its heading, with the chevrons in the gutter and the folded-lines marker', file: 'tex-guide', run: steps(openNote('trail-guide.tex'), async (page) => { await page.click('#codeHost .cm-line >> nth=1'); await page.keyboard.press('Control+Alt+BracketLeft'); await page.waitForSelector('#codeHost .fold-placeholder', { timeout: 8000 }); await sleep(300); }) },
  'tex-no-tex': { about: 'Compile on a PC with no TeX: "No TeX found" and the results saying where Notes looked and what to install', file: 'tex', env: { NOTES_APP_TEX_DIR: path.join(os.tmpdir(), 'notes-shots-no-tex') }, run: steps(openNote('trail.tex'), async (page) => { await page.click('#compileBtn'); await page.waitForSelector('#compileResults:not(.hidden)', { timeout: 15000 }); await sleep(400); }) },
  txt: { about: 'A .txt file: the plain text box, in the writing font', file: 'txt', run: openNote('trail.txt') },
  'code-js': { about: 'A JavaScript file in the code editor', file: 'js', run: openNote('trail.js') },
  csv: { about: 'A CSV file as a table (Ctrl+E edits it as text)', file: 'csv', run: openNote('trail-log.csv') },
  'csv-wide': { about: 'A long, wide CSV scrolled down and right: the header and row numbers stay', file: 'csv-wide', size: { width: 900, height: 640 },
    run: steps(openNote('readings.csv'), async (page) => { await page.evaluate(() => { const v = document.getElementById('csvView'); v.scrollTop = 900; v.scrollLeft = 260; }); await sleep(300); }) },
  'pdf-text': { about: 'A PDF with the Text tool on: the text settings row (font, size, style, colour, fill, alignment, spacing, opacity) and a text box being typed into', file: 'pdf', run: steps(openNote('trail.pdf'), pdfTextBox('Reviewed')) },
  'pdf-text-styled': { about: 'A styled text box: serif, 18pt, bold, centred, yellow fill, selected with its handles after Escape', file: 'pdf', run: steps(openNote('trail.pdf'), pdfTextBox('Bring water'), async (page) => { await page.selectOption('[data-pdf-text="font"]', 'serif'); await page.selectOption('[data-pdf-text="size"]', '18'); await page.click('[data-pdf-text="bold"]'); await page.click('[data-pdf-text="align"][data-pdf-value="center"]'); await page.selectOption('[data-pdf-text="fill"]', '#ffff98'); await sleep(200); await page.keyboard.press('Escape'); await sleep(400); }) },
  'pdf-draw': { about: 'The Draw tool on: colour, width and opacity', file: 'pdf', run: steps(openNote('trail.pdf'), async (page) => { await page.waitForSelector('#pdfEditor .pdfViewer .page canvas', { timeout: 60000 }); await sleep(600); await page.click('[data-pdf-mode="draw"]'); await sleep(400); }) },
  'pdf-highlight': { about: 'The Highlight tool on: colour and thickness', file: 'pdf', run: steps(openNote('trail.pdf'), async (page) => { await page.waitForSelector('#pdfEditor .pdfViewer .page canvas', { timeout: 60000 }); await sleep(600); await page.click('[data-pdf-mode="highlight"]'); await sleep(400); }) },
  'pdf-versions': { about: 'The History dialog on a PDF: the copies kept before each save, newest first, with Restore', file: 'pdf', run: steps(openNote('trail.pdf'), async (page) => { await page.waitForSelector('#pdfEditor .pdfViewer .page canvas', { timeout: 60000 }); await sleep(600); await page.click('[data-pdf-mode="text"]'); await sleep(400); const at = await page.$eval('#pdfEditor .pdfViewer .page', (p) => { const b = p.getBoundingClientRect(); return { x: b.left + b.width * 0.55, y: b.top + 120 }; }); await page.mouse.click(at.x, at.y); await sleep(300); await page.keyboard.type('Reviewed'); await sleep(300); await page.click('[data-pdf-mode="select"]'); await sleep(300); await page.click('#pdfSaveBtn'); await sleep(1500); await page.keyboard.press('ControlOrMeta+Shift+h'); await sleep(800); }) },
  image: { about: 'An image file in the image viewer', file: 'png', run: openNote('ridge.png') },
  'image-actual': { about: 'An image at its actual size', file: 'png', run: steps(openNote('ridge.png'), async (page) => { await page.click('#imageView'); await sleep(300); }) },
  dropdown: { about: 'A select open: the note list sort', run: async (page) => { await page.click('#sortSelect'); await sleep(400); } },
  'dropdown-keys': { about: 'A select open, moved through with the keyboard', run: async (page) => { await page.click('#sortSelect'); await sleep(300); await page.keyboard.press('ArrowDown'); await sleep(300); } },
  'dropdown-folder': { about: 'The folder select over a note title, open', run: steps(openNote('Q4 planning'), async (page) => { await page.click('#folderSelect'); await sleep(400); }) },
  'html-page': { about: 'An HTML file shown as its page: its script ran and filled the list from stops.json beside it', file: 'html', extraFiles: { 'stops.json': JSON.stringify({ stops: ['North loop trailhead', 'Upper meadow', 'Ridge spring'] }) }, run: steps(openNote('trail-board.html'), async () => { await sleep(900); }) },
  'html-source': { about: 'The same HTML file after Ctrl+E: its source in the code editor, the button reads Page', file: 'html', extraFiles: { 'stops.json': JSON.stringify({ stops: ['North loop trailhead'] }) }, run: steps(openNote('trail-board.html'), async () => { await sleep(600); }, key('ControlOrMeta+e')) },
  'web-page-down': { about: 'A web page shortcut whose server is not running: the notice and Try again', file: 'url-down', run: steps(openNote('localhost 59999.url'), async () => { await sleep(1200); }) },
  'web-page-remote': { about: 'A shortcut to a site on the internet: Notes says it shows local pages only, with Open in browser', file: 'url-remote', run: steps(openNote('example.url'), async () => { await sleep(600); }) },
  'web-page-dialog': { about: 'New web page with an address that is not on this computer: the hint says so and Add the page is off', run: steps(key('ControlOrMeta+p'), async (page) => { await page.keyboard.type('New web page'); await sleep(400); await page.keyboard.press('Enter'); await sleep(400); await page.keyboard.type('example.com'); await sleep(300); }) },
  small: { about: 'A small window (820x560) with a note open', size: { width: 820, height: 560 }, run: openNote('Q4 planning') },
};

async function shoot(theme, name, opts) {
  const dataDir = tmpDir('notes-shots-');
  const data = seed(Date.now());
  data.settings.theme = theme;
  if (opts.schemes[theme]) data.settings.colorScheme = opts.schemes[theme];
  Object.assign(data.settings, SCENES[name].settings || {});
  for (const id of SCENES[name].pin || []) data.notes.find((n) => n.id === id).pinned = true;
  for (const id of SCENES[name].keepOut || []) data.notes.find((n) => n.id === id).keepOutOfHistory = true;
  for (const [id, folderName] of Object.entries(SCENES[name].folderNames || {})) data.folders.find((f) => f.id === id).name = folderName;
  for (const [id, body] of Object.entries(SCENES[name].bodies || {})) data.notes.find((n) => n.id === id).body = body;
  data.settings.window = { width: opts.size.width, height: opts.size.height };
  if (SCENES[name].word) data.notes.push(await sampleWordNote(dataDir));
  if (SCENES[name].file) data.notes.push(sampleFileNote(dataDir, SCENES[name].file));
  for (const [fileName, content] of Object.entries(SCENES[name].extraFiles || {})) fs.writeFileSync(path.join(dataDir, fileName), content);
  if (SCENES[name].office) data.notes.push(sampleOfficeNote(dataDir, SCENES[name].office));
  if (SCENES[name].vault) data.vaults.push(sampleVault(dataDir));
  if (SCENES[name].syncRemote) { const bare = path.join(dataDir, 'remote.git'); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]); data.settings.gitRemote = bare; }
  const refusing = SCENES[name].refusingRemote ? await refusingGitHub() : null;
  if (refusing) data.settings.gitRemote = 'https://github.com/you/notes.git';
  fs.writeFileSync(path.join(dataDir, 'notes.json'), JSON.stringify(data));
  const app = await electron.launch({
    executablePath: require('electron'),
    args: [ROOT],
    env: Object.assign({}, process.env, {
      NOTES_APP_DATA_DIR: dataDir, NOTES_APP_NO_LOGIN_ITEM: '1', NOTES_APP_INACTIVE: '1',
      NOTES_APP_DRY_DICTATE: '1', NOTES_APP_DRY_PRINT: '1', NOTES_APP_DRY_NOTIFY: '1', NOTES_APP_DRY_SPEECH: '1', NOTES_APP_DRY_TERMINAL: '1', NOTES_APP_NO_RECYCLE_BIN: '1',
      NOTES_APP_CLAUDE_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-claude.js'),
    }, SCENES[name].env || {}, refusing ? refusing.env : {}),
  });
  try {
    const page = await app.firstWindow();
    if (!opts.screen) await app.evaluate(({ BrowserWindow, screen }) => { const w = BrowserWindow.getAllWindows()[0]; const left = Math.min(...screen.getAllDisplays().map((d) => d.bounds.x)); w.setPosition(left - w.getBounds().width - 2000, 0); });
    await page.waitForSelector('#app');
    await app.evaluate(({ BrowserWindow }, size) => { BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height); }, SCENES[name].size || opts.size);
    await page.evaluate(() => { window.confirm = () => true; return document.fonts && document.fonts.ready.then(() => true); });
    await sleep(900);
    if (opts.css) await page.addStyleTag({ content: fs.readFileSync(opts.css, 'utf8') });
    await SCENES[name].run(page, app);
    await sleep(350);
    const file = path.join(opts.out, `${name}-${theme}.png`);
    await page.screenshot({ path: file });
    await readingCopy(page, file);
    if (opts.screen) {
      const r = await app.evaluate(({ BrowserWindow, screen }) => {
        const w = BrowserWindow.getAllWindows()[0];
        w.setAlwaysOnTop(true, 'screen-saver');
        w.showInactive();
        const b = w.getBounds();
        const sf = screen.getDisplayMatching(b).scaleFactor;
        return { x: Math.round(b.x * sf), y: Math.round(b.y * sf), width: Math.round(b.width * sf), height: Math.round(b.height * sf) };
      });
      await sleep(600);
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'screen-capture.ps1'),
        '-X', String(r.x), '-Y', String(r.y), '-Width', String(r.width), '-Height', String(r.height), '-Out', file.replace(/[.]png$/, '-screen.png')], { stdio: 'ignore' });
    }
    if (opts.eval) {
      const result = await page.evaluate(fs.readFileSync(opts.eval, 'utf8'));
      fs.writeFileSync(file.replace(/\.png$/, '.json'), JSON.stringify(result, null, 2));
    }
    return file;
  } finally {
    await quitApp(app);
    if (refusing) await refusing.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {  }
  }
}

const READ_WIDTH = 640;
async function readingCopy(page, file) {
  const src = 'data:image/png;base64,' + fs.readFileSync(file).toString('base64');
  const out = await page.evaluate(async ([data, width]) => {
    const img = new Image();
    img.src = data;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.round(img.height * width / img.width);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }, [src, READ_WIDTH]);
  fs.writeFileSync(file.replace(/\.png$/, '-read.png'), Buffer.from(out.split(',')[1], 'base64'));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    for (const [name, s] of Object.entries(SCENES)) console.log(name.padEnd(12), s.about);
    return;
  }
  const names = opts.scenes || Object.keys(SCENES);
  const unknown = names.filter((n) => !SCENES[n]);
  if (unknown.length) throw new Error('Unknown scene(s): ' + unknown.join(', ') + '. Use --list.');
  fs.mkdirSync(opts.out, { recursive: true });
  for (const f of fs.readdirSync(opts.out)) if (/\.(png|json)$/i.test(f)) fs.rmSync(path.join(opts.out, f), { force: true });
  const all = [];
  for (const theme of opts.themes) for (const name of names) all.push(await shoot(theme, name, opts));
  console.log(all.join('\n'));
}

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exitCode = 1; });
}

module.exports = { parseArgs, seed, SCENES };
