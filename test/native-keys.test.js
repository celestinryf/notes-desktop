'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { launchNotes, CASES, runCase } = require('./helpers/native-keys');

let ctx;

test.before(async () => { ctx = await launchNotes(); });

test.after(async () => {
  const stuck = ctx ? await ctx.close() : false;
  assert.equal(stuck, false, 'Notes quits by itself; it had to be killed');
});

for (const c of CASES) {
  test(c.name, { skip: c.platform && c.platform !== process.platform && 'runs on ' + c.platform + ' only' }, async () => {
    const { failures, after } = await runCase(ctx, c);
    assert.deepEqual(failures, [], JSON.stringify(after));
  });
}
