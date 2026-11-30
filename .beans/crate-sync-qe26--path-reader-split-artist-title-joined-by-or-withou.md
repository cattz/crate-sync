---
# crate-sync-qe26
title: 'Path reader: split Artist-Title joined by _ or - without '' - '''
status: todo
type: task
priority: low
created_at: 2026-11-30T10:36:44Z
updated_at: 2026-11-30T10:36:44Z
---

From tq7s bench: 14 of 600 good Soulseek paths (2.3%) have no ' - ' (02-deviot-wait_here.flac, Carlos_Torre-Old_School_Original_Mix_...) so trackInfoCandidatesFromFilename yields no artist/title split. Add a reading that treats '_' as space and a single '-' as the separator when no ' - ' exists; check matcher:eval/backtest.
