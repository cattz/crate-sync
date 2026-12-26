---
# crate-sync-g8s4
title: E2E suite fails on first run in a fresh worktree
status: todo
type: bug
priority: low
created_at: 2026-12-26T18:17:41Z
updated_at: 2026-12-26T18:17:41Z
---

The first full Playwright run in a fresh worktree failed all 13 tests: the API served an empty DB. Later runs passed.

Likely cause (inferred, not proven): a startup race. `playwright.config.ts` starts the API as a `webServer` and seeds in `globalSetup`. `e2e/seed.ts` deletes and recreates `e2e/.tmp`, so a server that already opened `e2e/.tmp/e2e.db` would keep the old, empty file.

Found while working on bg91.

Fix sketch:
- Reproduce by deleting `e2e/.tmp` and running the suite.
- If confirmed, seed before the API starts (for example, in the `webServer` command) instead of in `globalSetup`.
- Check that the suite passes with `e2e/.tmp` missing and with a leftover one.
