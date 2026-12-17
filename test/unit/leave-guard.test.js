'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLeaveGuard } = require('../../src/leave-guard.mts');

test('a fresh guard says Notes is not leaving, and lets one update begin', () => {
  const guard = createLeaveGuard(() => false);
  assert.equal(guard.leaving(), false);
  assert.equal(typeof guard.beginUpdate(), 'function');
});

test('while an update is in flight no second update can begin and the guard says leaving', () => {
  const guard = createLeaveGuard(() => false);
  const release = guard.beginUpdate();
  assert.equal(guard.leaving(), true);
  assert.equal(guard.beginUpdate(), null);
  release();
  assert.equal(guard.leaving(), false);
  assert.equal(typeof guard.beginUpdate(), 'function');
});

test('releasing an update twice is harmless and never frees a later update', () => {
  const guard = createLeaveGuard(() => false);
  const first = guard.beginUpdate();
  first();
  const second = guard.beginUpdate();
  first();
  assert.equal(guard.leaving(), true);
  assert.equal(guard.beginUpdate(), null);
  second();
  assert.equal(guard.leaving(), false);
});

test('once a restart is marked the guard stays leaving and no update can begin', () => {
  const guard = createLeaveGuard(() => false);
  guard.markRestarting();
  assert.equal(guard.leaving(), true);
  assert.equal(guard.beginUpdate(), null);
});

test('when the app is already quitting no update can begin, even with nothing else going on', () => {
  let quitting = false;
  const guard = createLeaveGuard(() => quitting);
  quitting = true;
  assert.equal(guard.leaving(), true);
  assert.equal(guard.beginUpdate(), null);
});

test('an update that finishes without quitting leaves nothing behind, so a restart is allowed right after', () => {
  const guard = createLeaveGuard(() => false);
  const release = guard.beginUpdate();
  release();
  assert.equal(guard.leaving(), false);
});

test('for seeded random sequences: at most one update is ever in flight, and a marked restart or a quit blocks every later update', () => {
  let state = 31337;
  const next = () => (state = (state * 1103515245 + 12345) & 0x7fffffff);
  for (let round = 0; round < 300; round++) {
    let quitting = false;
    const guard = createLeaveGuard(() => quitting);
    const open = [];
    let restarted = false;
    for (let step = 0; step < 30; step++) {
      const action = next() % 5;
      if (action === 0) {
        const release = guard.beginUpdate();
        if (release) open.push(release);
        if (restarted || quitting) assert.equal(release, null);
      } else if (action === 1 && open.length > 0) {
        open.splice(next() % open.length, 1)[0]();
      } else if (action === 2) {
        guard.markRestarting();
        restarted = true;
      } else if (action === 3) {
        quitting = true;
      }
      assert.ok(open.length <= 1, 'two updates in flight');
      assert.equal(guard.leaving(), quitting || restarted || open.length > 0);
    }
  }
});

test('restarting is false until a restart is marked, and then stays true, whatever updates do', () => {
  const guard = createLeaveGuard(() => false);
  assert.equal(guard.restarting(), false);
  const release = guard.beginUpdate();
  assert.equal(guard.restarting(), false);
  release();
  guard.markRestarting();
  assert.equal(guard.restarting(), true);
  assert.equal(guard.beginUpdate(), null);
  assert.equal(guard.restarting(), true);
});
