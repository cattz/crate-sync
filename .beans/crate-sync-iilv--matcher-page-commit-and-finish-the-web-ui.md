---
# crate-sync-iilv
title: 'Matcher page: commit and finish the web UI'
status: completed
type: feature
priority: normal
created_at: 2026-12-26T00:46:10Z
updated_at: 2026-12-26T00:46:10Z
---

The Matcher page was announced in the CHANGELOG on 2026-07-08 (`ccbf315`) and its client code was committed (`1a12acd`), but the route, page, test and wiring never were.

- [x] `GET /api/matching/stats`, `GET /api/matching/labels`, `POST /api/matching/eval`, with tests
- [x] Page and sidebar link
- [x] "Regressed" renamed to "Good below review threshold": it is not a run-to-run comparison
- [x] "Re-verify Suspects" removed: Downloads already has it, and here it gave no feedback
- [x] DESIGN.md: palette colours, monospace timestamps, no stray dash for labels without artist

## Notes

- The eval runs synchronously and blocks the server for about 2 s (16k labels).
- The page shows what `evalCorpus` (bg58) returns. When bg88 retires the divergent decision logic in `src/matching/eval.ts`, check `src/api/routes/matching.ts` too.
