---
name: verify
description: Check a notes-app change on a fresh Linux clone the way CI does. Use before opening or updating a pull request.
---

# Verify a notes-app change

Works on a fresh Ubuntu clone with no screen and test data only.

## Set up

Node 26 and pnpm 12.18.0 (the `packageManager` field). If pnpm is missing: `npm i -g pnpm@12.18.0`. Never use npm or yarn for the project itself.

```
pnpm install --frozen-lockfile
```

## Baseline first

On untouched `main`, run `pnpm test > /tmp/base.log 2>&1` once and keep the log. About 39 tests fail on Linux for environment reasons (Electron's shared libraries in `math.test.js`, a case-sensitive disk in `files.test.js`, running as root in `recycle-bin.test.js`). Compare your branch by test name: no test that passed on `main` may fail.

## Run the gate

```
pnpm check > /tmp/check.log 2>&1; echo "exit $?"; tail -n 60 /tmp/check.log
```

It runs typecheck, lint, the unit tests and every build. After a change under `src/renderer/` or to `src/shared/helpers.mts`, `git diff --exit-code -- src/renderer/vendor` must be clean after the build, or the rebuilt bundles are missing from the commit.

## Do not run here

`pnpm test:ui`, `test:keys`, `test:e2e`, `test:dictation` and `test:trash` open windows and send real keystrokes. CI runs them on Windows and macOS. Name them under Not verified.

## Try one thing that should fail

Feed the changed code one bad input (a missing file, malformed JSON, a write that fails) and show that it fails the way the code says it should.

## Report

Paste the real tail of each command with its exit code, plus the list of test names that differ from the baseline.
