---
# crate-sync-iva7
title: 'Version stand-in: keep it, keep searching'
status: completed
type: feature
priority: normal
created_at: 2026-11-30T13:37:51Z
updated_at: 2026-11-30T15:40:19Z
---

From 9vp2: 160 of 639 wrong downloads (backtest history) are another version than the playlist asks (remix for original, studio for live, extended for plain). Reordering by version avoids only 9: usually the other version is the only result.

**Decision (user, 2026-11-30):** download the version found, but keep searching for the one Spotify asks for.

Live DB today: 153 of 2,574 placed downloads name another version (factor < 0.95). Top pairs: plain→remix 37, remix→plain 25, live→plain 22, plain→radio 15, radio→plain 12. A few are wrong songs, not versions (Valmer "Dance On" ← "Call On Me"): those belong to the matcher, not here.

## Design
1. **Detect** in `verifyDownload`: `versionFactor(parseVersion(expected.title), parseVersion(tag title or winner title)) < 0.95`. Skip it when ISRC matches (the 16 good labels where Spotify's title omits "X remix" / DJ-pool "Clean Radio Edit"). Store `{expected, found}` versions in `verifyDetail`.
2. **Place it as usual** (status done), marked as a stand-in.
3. **Keep searching:** add a wishlisted row with `origin: "version_upgrade"`. wishlist-run must NOT drop it through its "already done" and "confirmed Lexicon match" guards, since the stand-in triggers both.
4. **Version-strict search** for that origin: only candidates with versionFactor ≥ 0.95 are downloaded. Otherwise the row stays wishlisted.
5. **When the right version arrives:** TBD (CQ: keep both / replace the stand-in / ask in Review).
6. **Cadence:** TBD (CQ: same wishlist 5×24h or slower and longer).
7. **UI:** a "stand-in: Extended Mix, looking for original" badge on the playlist track.
8. **Backfill** the existing 153 (optional, after reviewing the wrong-song ones).

Scratch: `standins.mts` (scratchpad) lists them.


## Done (2026-11-30)
User decisions: keep both files (CQ.5); search weekly for ~3 months (CQ.6); apply to existing downloads (CQ.7).

- `src/services/version-upgrade.ts`: markStandIns (ISRC-equal → skipped), detectArrivals, moveArrivedMatches, scheduleUpgradeSearches. Wired into the hourly wishlist_run, so existing downloads back-fill on their own.
- search.ts: `upgradeOf` payload. Skips the confirmed-match guard, keeps only candidates with versionFactor ≥ 0.95, no wishlist on a miss. Carried through candidate rotation.
- Migration 0022: downloads.upgrade / upgrade_retries / upgrade_next_at / upgrade_detail. Config: wishlist.upgradeIntervalHours 168, upgradeMaxRetries 13.
- moveToPlaylistFolder no longer overwrites a different file under the same name (` (2)`).
- Downloads page: badge and filter.
- Parser fixes: "Title - Radio-Edit"; a bare 7/12 is not a format.

Dry run on a DB copy, after fixing 3 bugs it surfaced (filename-only evidence, basename collisions across playlists, creating a match past Review):
- 144 searching, 5 skipped (ISRC), 1 match moved (Supalung "Shadow": hive vip → plain), 1 arrived awaiting a confirmed match.
- First searches spread across 7 days, about 20 a day.

**Follow-up 2026-11-30:** first live run marked 148 stand-ins (144 searching, 5 ISRC-skipped, 1 replaced, 3 arrived). Fixed: the hourly scheduler now also queues `wishlist_run` for due stand-in searches or pending arrivals (`hasUpgradeWork`), so upgrades don't stall on an empty wishlist.
