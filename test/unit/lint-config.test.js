'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ESLint } = require('eslint');

const root = path.join(__dirname, '..', '..');
const eslint = new ESLint({ cwd: root });

async function rulesFor(code, file) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, file) });
  return result.messages.map((m) => m.ruleId);
}

test('an unused import is flagged', async () => {
  assert.deepEqual(await rulesFor("import fs from 'node:fs';\nexport const a = 1;\n", 'src/probe.mts'), ['@typescript-eslint/no-unused-vars']);
});

test('an empty catch block is allowed, an empty if block is not', async () => {
  assert.deepEqual(await rulesFor('export function f(g: () => void) { try { g(); } catch (_) {} }\n', 'src/probe.mts'), []);
  assert.deepEqual(await rulesFor('export function f(a: boolean) { if (a) {} }\n', 'src/probe.mts'), ['no-empty']);
});

test('a bare ts-expect-error above a typing gap is allowed', async () => {
  assert.deepEqual(await rulesFor("// @ts-expect-error\nexport const a: number = 'x';\n", 'src/probe.mts'), []);
});

const usesDocument = "'use strict';\nmodule.exports = () => document.title;\n";

test('test files may use browser globals inside page callbacks, other scripts may not', async () => {
  assert.deepEqual(await rulesFor(usesDocument, 'test/ui.test.js'), []);
  assert.deepEqual(await rulesFor(usesDocument, 'scripts/make-icons.js'), ['no-undef']);
});

test('unit tests and test helpers run in Node, so a browser global there is flagged', async () => {
  assert.deepEqual(await rulesFor(usesDocument, 'test/unit/probe.test.js'), ['no-undef']);
  assert.deepEqual(await rulesFor(usesDocument, 'test/helpers/tmp.js'), ['no-undef']);
});

test('require is allowed in a CommonJS script', async () => {
  assert.deepEqual(await rulesFor("'use strict';\nconst fs = require('fs');\nmodule.exports = fs;\n", 'scripts/probe.js'), []);
});

test('require stays flagged in a main-process module', async () => {
  assert.deepEqual(await rulesFor("const fs = require('fs');\nexport default fs;\n", 'src/probe.mts'), ['@typescript-eslint/no-require-imports']);
});

test('a regex that filters control characters is allowed', async () => {
  assert.deepEqual(await rulesFor('export const r = /[\\x00-\\x1f]/;\n', 'src/probe.mts'), []);
});

test('an unused argument is flagged unless its name starts with an underscore', async () => {
  assert.deepEqual(await rulesFor('export const f = (a: number, b: number) => a;\n', 'src/probe.mts'), ['@typescript-eslint/no-unused-vars']);
  assert.deepEqual(await rulesFor('export const f = (a: number, _b: number) => a;\n', 'src/probe.mts'), []);
});

test('the built bundles are not linted', async () => {
  assert.equal(await eslint.isPathIgnored(path.join(root, 'src/renderer/vendor/app.bundle.js')), true);
});

test('the main process source is linted', async () => {
  assert.equal(await eslint.isPathIgnored(path.join(root, 'src/main.mts')), false);
});
