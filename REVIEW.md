# Review instructions

Failure in this repo means someone loses or corrupts a note. The owner runs the app from `main` every day, so a merge reaches real notes within hours. That is always Important.

- A claim about behaviour needs a file and a line as evidence.
- If a bug is part of a pattern, say so once, so every case gets fixed.
- When saving, history, sync, trash or file moves change, check that a failure halfway leaves the note as it was and has a test.
- Untrusted input (JSON from disk or the network, IPC arguments) stays `unknown` and is narrowed with the shared helpers. No `any`, no `as` casts except `as const`, no `!`.
- After a change under `src/renderer/` or to `src/shared/helpers.mts`, the rebuilt bundles in `src/renderer/vendor/` are part of the PR.
- This repo is in a feature freeze: fixes, data safety, tests and dependency updates only. Flag a new feature as Important.
- Skip `pnpm-lock.yaml`, `src/renderer/vendor/` and anything `pnpm check` already checks.
- Style and naming are a Nit. Report five of those at most.
- On a later round, look only at what changed since your last review and do not reopen findings already answered.
