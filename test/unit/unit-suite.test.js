'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scripts } = require('../../package.json');

test('each unit test process ends on its own, because process.exit() can hang Node 24 for good while V8 compiles in the background', () => {
  assert.match(scripts.test, /^node --test\b.* "test\/unit\/\*\*\/\*\.test\.js"$/);
  assert.doesNotMatch(scripts.test, /--test-force-exit/);
});
