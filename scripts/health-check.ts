/**
 * Aggregate app health report (bg64/bg65 follow-up).
 *
 * Combines everything that has no dedicated tooling today: wishlist
 * growth/staleness, download pipeline regressions, review/match backlog,
 * fingerprint/tag verification, playlist sync staleness, slskd ops
 * (search pacing/wedge/search.db bloat), job health, and log/disk/DB
 * resource growth. Read-only — the only thing it writes is its own
 * snapshot file, used to show deltas run over run since none of these
 * have any historical tracking otherwise.
 *
 * Run this periodically (see the `app-health` skill) alongside
 * `mise run matcher:eval` for a full picture.
 *
 * Usage:
 *   pnpm exec tsx scripts/health-check.ts
 *   mise run health:check
 */
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";
import { resolve, dirname, join } from "node:path";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { sql } from "drizzle-orm";
import { getDb } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { loadConfig } from "../src/config.js";
import { countHeld, heldRequeueFlags, latestHeldReport } from "../src/services/match-health.js";
import { readBootMarker } from "../src/utils/boot-marker.js";

const LAST_RUN_PATH = "./data/health-check-last.json";
const DB_DIR = "./data";
const LOG_PATH = "./data/crate-sync.log";
const DB_PATH = "./data/crate-sync.db";
const WAL_PATH = "./data/crate-sync.db-wal";
const SLSKD_SEARCH_DB = "./slskd/data/data/search.db";
const SLSKD_DOWNLOADS_DIR = "./slskd/data/downloads";
const GAVE_UP_PREFIX = "Gave up after";

function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}KB`;
  return `${n}B`;
}

function fmtAge(ms: number): string {
  const days = ms / 86_400_000;
  if (days >= 1) return `${days.toFixed(1)}d`;
  const hours = ms / 3_600_000;
  if (hours >= 1) return `${hours.toFixed(1)}h`;
  return `${Math.round(ms / 60_000)}m`;
}

function countBy<T>(items: T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

function fmtCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return entries.length > 0 ? entries.map(([k, v]) => `${k}=${v}`).join(", ") : "(none)";
}

function dfAvailableBytes(path: string): number | null {
  try {
    const out = execSync(`df -k "${path}"`, { encoding: "utf8" });
    const lines = out.trim().split("\n");
    const cols = lines[lines.length - 1].trim().split(/\s+/);
    return Number(cols[3]) * 1024;
  } catch {
    return null;
  }
}

function duBytes(path: string): number | null {
  try {
    const out = execSync(`du -sk "${path}"`, { encoding: "utf8" });
    return Number(out.trim().split(/\s+/)[0]) * 1024;
  } catch {
    return null;
  }
}

interface Snapshot {
  at: string;
  wishlistCount: number;
  shelvedCount: number;
  matchesPending: number;
  logSizeBytes: number;
  searchDbSizeBytes: number | null;
  slskdDownloadsDirBytes: number | null;
  playlistsStale: number;
  playlistsFailing: number;
  jobsFailed: number;
}

async function main() {
  const now = Date.now();
  const db = getDb();
  const config = loadConfig();
  const flags: string[] = [];
  const flag = (level: "WARN" | "CRITICAL", msg: string) => flags.push(`[${level}] ${msg}`);

  console.log(`\n=== Crate Sync health check — ${new Date(now).toISOString()} ===\n`);

  // ---------------------------------------------------------------------
  // Downloads pipeline
  // ---------------------------------------------------------------------
  console.log("--- Downloads pipeline ---");
  const allDownloads = db.select().from(schema.downloads).all();

  console.log(`  by status: ${fmtCounts(countBy(allDownloads, (d) => d.status))}`);

  const downloadTimeoutMs = config.soulseek.downloadTimeoutMs ?? 1_800_000;
  const stuckDownloading = allDownloads.filter(
    (d) => d.status === "downloading" && now - (d.startedAt ?? d.createdAt) > downloadTimeoutMs,
  );
  console.log(`  stuck downloading (>${fmtAge(downloadTimeoutMs)}): ${stuckDownloading.length}`);
  if (stuckDownloading.length > 0) {
    flag("WARN", `${stuckDownloading.length} download(s) stuck "downloading" past the ${fmtAge(downloadTimeoutMs)} timeout`);
  }

  // Duplicate active rows: same track+playlist, both non-terminal — should never happen post-dedup.
  const nonTerminal = allDownloads.filter((d) => d.status !== "done" && d.status !== "failed");
  const byTrackPlaylist = countBy(nonTerminal, (d) => `${d.trackId}:${d.playlistId ?? ""}`);
  const duplicateGroups = Object.values(byTrackPlaylist).filter((n) => n > 1).length;
  console.log(`  duplicate active rows (same track+playlist): ${duplicateGroups}`);
  if (duplicateGroups > 0) {
    flag("CRITICAL", `${duplicateGroups} track/playlist pair(s) have multiple non-terminal download rows (dedup regression)`);
  }

  const doneRows = allDownloads.filter((d) => d.status === "done" && d.filePath);
  const missingFiles = doneRows.filter((d) => !existsSync(d.filePath!));
  console.log(`  "done" rows with missing file: ${missingFiles.length}/${doneRows.length}`);
  if (missingFiles.length > 0) {
    flag("WARN", `${missingFiles.length} "done" download(s) whose file is missing from disk`);
  }

  // bg91: lost downloads the hourly sweep refused to re-queue on its own
  const heldReport = latestHeldReport(db);
  if (heldReport) {
    console.log(
      `  held re-queues: ${countHeld(heldReport.held)}, need match review: ${heldReport.needsReview} (swept ${fmtAge(now - (heldReport.checkedAt ?? now))} ago)`,
    );
    for (const h of heldReport.held.slice(0, 10)) {
      console.log(`    ${h.playlistName ?? "(no playlist)"} — ${h.overCap + h.storageUnavailable} lost, e.g. ${h.samplePath ?? "no path recorded"}`);
    }
  }
  for (const f of heldRequeueFlags(heldReport)) flag(f.level, f.message);

  // ---------------------------------------------------------------------
  // Wishlist health
  // ---------------------------------------------------------------------
  console.log("\n--- Wishlist health ---");
  const wishlisted = allDownloads.filter((d) => d.status === "wishlisted");
  const shelved = allDownloads.filter((d) => d.status === "failed" && d.error?.startsWith(GAVE_UP_PREFIX));

  const ageBuckets = { "<1d": 0, "1-3d": 0, "3-7d": 0, ">7d": 0 };
  for (const d of wishlisted) {
    const days = (now - d.createdAt) / 86_400_000;
    if (days < 1) ageBuckets["<1d"]++;
    else if (days < 3) ageBuckets["1-3d"]++;
    else if (days < 7) ageBuckets["3-7d"]++;
    else ageBuckets[">7d"]++;
  }

  const maxRetries = config.wishlist.maxRetries ?? 5;
  const nearGiveUp = wishlisted.filter((d) => (d.wishlistRetries ?? 0) >= maxRetries - 1).length;
  const overdue = wishlisted.filter((d) => d.nextRetryAt != null && d.nextRetryAt < now).length;

  console.log(`  total: ${wishlisted.length}`);
  console.log(`  age buckets: ${fmtCounts(ageBuckets)}`);
  console.log(`  near max retries (>=${maxRetries - 1}): ${nearGiveUp}`);
  console.log(`  overdue (past nextRetryAt): ${overdue}`);
  console.log(`  shelved (gave up): ${shelved.length}`);
  if (shelved.length > 0) {
    const oldestShelved = Math.min(...shelved.map((d) => d.completedAt ?? d.createdAt));
    console.log(`    oldest shelved: ${fmtAge(now - oldestShelved)} ago`);
  }
  if (ageBuckets[">7d"] > 0) flag("WARN", `${ageBuckets[">7d"]} wishlist item(s) older than 7 days`);

  // ---------------------------------------------------------------------
  // Matches & review backlog
  // ---------------------------------------------------------------------
  console.log("\n--- Matches & review backlog ---");
  const allMatches = db.select().from(schema.matches).all();
  const matchByStatus = countBy(allMatches, (m) => m.status);
  console.log(`  by status: ${fmtCounts(matchByStatus)}`);

  const pendingWithPark = allMatches.filter((m) => m.status === "pending" && m.parkedAt != null);
  if (pendingWithPark.length > 0) {
    const oldestPendingAge = now - Math.min(...pendingWithPark.map((m) => m.parkedAt!));
    console.log(`  oldest pending (parked): ${fmtAge(oldestPendingAge)} ago`);
    if (oldestPendingAge > 7 * 86_400_000) {
      flag("WARN", `Oldest pending review item has been parked for ${fmtAge(oldestPendingAge)}`);
    }
  } else {
    console.log(`  oldest pending (parked): n/a`);
  }

  const allRejections = db.select().from(schema.rejections).all();
  const recentRejections = allRejections.filter((r) => now - r.createdAt < 7 * 86_400_000).length;
  console.log(`  rejections: ${allRejections.length} total, ${recentRejections} in last 7d`);
  if (allRejections.length > 20 && recentRejections / allRejections.length > 0.5) {
    flag("WARN", `Rejection growth spike: ${recentRejections}/${allRejections.length} added in the last 7 days`);
  }

  const labelCount = db.select().from(schema.matchLabels).all().length;
  console.log(`  match_labels corpus: ${labelCount}`);

  const evalLastPath = "./data/matcher-eval-last.json";
  if (existsSync(evalLastPath)) {
    const age = now - statSync(evalLastPath).mtimeMs;
    console.log(`  matcher:eval last run: ${fmtAge(age)} ago`);
    if (age > 14 * 86_400_000) flag("WARN", `matcher:eval hasn't been run in ${fmtAge(age)}`);
  } else {
    console.log(`  matcher:eval: never run`);
    flag("WARN", "matcher:eval has never been run (no data/matcher-eval-last.json)");
  }

  // ---------------------------------------------------------------------
  // Fingerprint/tag verification
  // ---------------------------------------------------------------------
  console.log("\n--- Fingerprint/tag verification ---");
  const verifyGroups = countBy(allDownloads, (d) => d.verifyStatus ?? "none");
  console.log(`  verifyStatus: ${fmtCounts(verifyGroups)}`);

  let contradicted = 0;
  for (const d of allDownloads) {
    if (d.verifyStatus !== "failed" || !d.verifyDetail) continue;
    try {
      if (JSON.stringify(JSON.parse(d.verifyDetail)).toLowerCase().includes("contradicted")) contradicted++;
    } catch {
      // verifyDetail wasn't parseable JSON — skip
    }
  }
  console.log(`  failed w/ fingerprint "contradicted" reason: ${contradicted}`);
  console.log(`  fingerprint verification enabled: ${config.verification?.enabled ?? false}`);

  const backupsDir = join(homedir(), "Backups", "crate-sync");
  let latestScan: { file: string; mtime: number } | null = null;
  if (existsSync(backupsDir)) {
    for (const f of readdirSync(backupsDir)) {
      if (!f.startsWith("lexicon-tag-scan-") || !f.endsWith(".csv")) continue;
      const mtime = statSync(join(backupsDir, f)).mtimeMs;
      if (!latestScan || mtime > latestScan.mtime) latestScan = { file: f, mtime };
    }
  }
  if (latestScan) {
    const age = now - latestScan.mtime;
    console.log(`  latest tag-scan: ${latestScan.file} (${fmtAge(age)} ago)`);
    if (age > 30 * 86_400_000) flag("WARN", `tag-scan hasn't been run in ${fmtAge(age)}`);
    const rows = readFileSync(join(backupsDir, latestScan.file), "utf8").trim().split("\n").slice(1);
    const severityCounts: Record<string, number> = {};
    for (const row of rows) {
      const severity = row.split(",")[0]?.replaceAll('"', "");
      if (severity) severityCounts[severity] = (severityCounts[severity] ?? 0) + 1;
    }
    console.log(`    ${fmtCounts(severityCounts)}`);
  } else {
    console.log(`  tag-scan: no report found under ~/Backups/crate-sync`);
  }

  // ---------------------------------------------------------------------
  // Playlist sync staleness
  // ---------------------------------------------------------------------
  console.log("\n--- Playlist sync staleness ---");
  const STALE_PLAYLIST_MS = 7 * 86_400_000;
  const allPlaylists = db.select().from(schema.playlists).all();
  const spotifyPlaylists = allPlaylists.filter((p) => p.spotifyId != null);
  const stalePlaylists = spotifyPlaylists.filter(
    (p) => p.lastSynced == null || now - p.lastSynced > STALE_PLAYLIST_MS,
  );
  // bg69: lastSyncError/lastSyncErrorAt split "known failing" from "just old"
  const failingPlaylists = stalePlaylists.filter((p) => p.lastSyncError != null);
  const inactivePlaylists = stalePlaylists.filter((p) => p.lastSyncError == null);
  console.log(
    `  spotify-linked playlists: ${spotifyPlaylists.length}, stale/never-synced (>${fmtAge(STALE_PLAYLIST_MS)}): ${stalePlaylists.length}`,
  );
  if (failingPlaylists.length > 0) {
    flag(
      "CRITICAL",
      `${failingPlaylists.length} playlist(s) are stale AND actively erroring on every sync attempt (not just inactive)`,
    );
    for (const p of failingPlaylists.slice(0, 10)) {
      console.log(`    ${p.name} — failing since ${fmtAge(now - p.lastSyncErrorAt!)} ago: ${p.lastSyncError}`);
    }
  }
  if (inactivePlaylists.length > 0) {
    flag(
      "WARN",
      `${inactivePlaylists.length} playlist(s) haven't synced in over 7 days (or never), no recorded error — likely just inactive`,
    );
    for (const p of inactivePlaylists.slice(0, 10)) {
      console.log(`    ${p.name} — ${p.lastSynced ? fmtAge(now - p.lastSynced) + " ago" : "never"}`);
    }
  }

  // ---------------------------------------------------------------------
  // Soulseek/slskd ops
  // ---------------------------------------------------------------------
  console.log("\n--- Soulseek/slskd ops ---");
  console.log(
    `  configured pacing: concurrency=${config.soulseek.searchConcurrency}, delayMs=${config.soulseek.searchDelayMs} (slskd hardcodes concurrency to 2)`,
  );
  if ((config.soulseek.searchConcurrency ?? 2) > 2) {
    flag("WARN", `searchConcurrency=${config.soulseek.searchConcurrency} exceeds slskd's hardcoded 2-slot cap — excess searches just queue`);
  }

  let searchDbSizeBytes: number | null = null;
  if (existsSync(SLSKD_SEARCH_DB)) {
    searchDbSizeBytes = statSync(SLSKD_SEARCH_DB).size;
    console.log(`  search.db size: ${fmtBytes(searchDbSizeBytes)}`);
    if (searchDbSizeBytes > 1e9) {
      flag("CRITICAL", `slskd search.db is ${fmtBytes(searchDbSizeBytes)} — check retention.search in slskd.yml (2026-07-07 incident grew it to 10GB)`);
    } else if (searchDbSizeBytes > 200e6) {
      flag("WARN", `slskd search.db is ${fmtBytes(searchDbSizeBytes)}, watch for retention drift`);
    }
  } else {
    console.log(`  search.db: not found at ${SLSKD_SEARCH_DB} (different host/path?)`);
  }

  // bg77: with no retention.files configured, crate-sync's move-out-the-
  // one-matched-file design leaves everything else in slskd's downloads
  // dir forever (grew to 193GB before retention.files was added).
  let slskdDownloadsDirBytes: number | null = null;
  if (existsSync(SLSKD_DOWNLOADS_DIR)) {
    slskdDownloadsDirBytes = duBytes(SLSKD_DOWNLOADS_DIR);
    if (slskdDownloadsDirBytes != null) {
      console.log(`  slskd downloads/ dir size: ${fmtBytes(slskdDownloadsDirBytes)}`);
      if (slskdDownloadsDirBytes > 100e9) {
        flag("CRITICAL", `slskd downloads/ dir is ${fmtBytes(slskdDownloadsDirBytes)} — check retention.files in slskd.yml (bg77 incident grew it to 193GB with no file retention configured)`);
      } else if (slskdDownloadsDirBytes > 30e9) {
        flag("WARN", `slskd downloads/ dir is ${fmtBytes(slskdDownloadsDirBytes)}, watch for retention drift`);
      }
    }
  } else {
    console.log(`  slskd downloads/ dir: not found at ${SLSKD_DOWNLOADS_DIR} (different host/path?)`);
  }

  try {
    const url = `${config.soulseek.slskdUrl.replace(/\/+$/, "")}/api/v0/searches`;
    const res = await fetch(url, { headers: { "X-API-Key": config.soulseek.slskdApiKey } });
    if (res.ok) {
      const searches = (await res.json()) as Array<{ state: string; startedAt: string; isComplete: boolean }>;
      const queued = searches.filter((s) => s.state.includes("Queued")).length;
      const staleInProgress = searches.filter(
        (s) => !s.isComplete && s.state.includes("InProgress") && now - new Date(s.startedAt).getTime() > 5 * 60_000,
      );
      console.log(`  live searches: ${searches.length} total, ${queued} queued, ${staleInProgress.length} stale in-progress (>5m)`);
      if (staleInProgress.length > 0) {
        flag("CRITICAL", `${staleInProgress.length} slskd search(es) stuck "InProgress" for >5min — possible wedge (docker restart slskd fixed this before)`);
      }
    } else {
      console.log(`  could not reach slskd search API (HTTP ${res.status})`);
    }
  } catch (err) {
    console.log(`  could not reach slskd: ${(err as Error).message}`);
  }

  // ---------------------------------------------------------------------
  // Jobs
  // ---------------------------------------------------------------------
  console.log("\n--- Jobs ---");
  const allJobs = db.select().from(schema.jobs).all();
  console.log(`  by status: ${fmtCounts(countBy(allJobs, (j) => j.status))}`);
  console.log(`  by type: ${fmtCounts(countBy(allJobs, (j) => j.type))}`);

  const STUCK_JOB_MS = 15 * 60_000;
  const stuckRunning = allJobs.filter(
    (j) => j.status === "running" && j.startedAt != null && now - j.startedAt > STUCK_JOB_MS,
  );
  console.log(`  stuck running (>${fmtAge(STUCK_JOB_MS)}): ${stuckRunning.length}`);
  if (stuckRunning.length > 0) {
    flag("WARN", `${stuckRunning.length} job(s) stuck "running" for over ${fmtAge(STUCK_JOB_MS)}`);
  }

  // Failure-RATE check (bg70): a job type failing on literally every recent
  // attempt is a structurally-broken signal, distinct from — and easy to
  // miss inside — a normal cumulative failed count. Caught download_scan
  // failing 100% of the time for ~4 weeks before this existed.
  const FAILURE_STREAK_LOOKBACK = 5;
  const byType = countBy(allJobs, (j) => j.type);
  for (const type of Object.keys(byType)) {
    const recent = allJobs
      .filter((j) => j.type === type && (j.status === "done" || j.status === "failed"))
      .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))
      .slice(0, FAILURE_STREAK_LOOKBACK);
    if (recent.length >= 3 && recent.every((j) => j.status === "failed")) {
      flag(
        "CRITICAL",
        `Job type "${type}" has failed on its last ${recent.length} consecutive attempt(s) — likely structurally broken, not just flaky (e.g. bg70: stale process after a live schema migration)`,
      );
      console.log(`  ⚠ "${type}": last ${recent.length} attempts all failed — most recent error: ${recent[0].error}`);
    }
  }

  // Process freshness (bg70): a migration applied after the running server
  // booted means it's still executing code/schema from before that change —
  // silently, since tsx has no hot-reload. Only meaningful when `serve` has
  // actually run at least once (writeBootMarker is called there, not by
  // one-off scripts like this one).
  const bootMarker = readBootMarker();
  const latestMigration = db.get<{ latest: number | null }>(sql`SELECT MAX(created_at) as latest FROM __drizzle_migrations`);
  if (bootMarker && latestMigration?.latest != null) {
    if (latestMigration.latest > bootMarker.bootedAt) {
      flag(
        "CRITICAL",
        `The server booted at ${new Date(bootMarker.bootedAt).toISOString()}, but a migration was applied at ${new Date(latestMigration.latest).toISOString()} (after boot) — restart the server so it picks up the current schema`,
      );
    } else {
      console.log(`  server process is fresh relative to the latest migration (booted ${fmtAge(now - bootMarker.bootedAt)} ago)`);
    }
  } else if (!bootMarker) {
    console.log(`  no boot marker found — start the server via \`crate-sync serve\` at least once to enable this check`);
  }

  // ---------------------------------------------------------------------
  // Logs & disk/DB resources
  // ---------------------------------------------------------------------
  console.log("\n--- Logs & disk/DB resources ---");
  let logSizeBytes = 0;
  if (existsSync(LOG_PATH)) {
    logSizeBytes = statSync(LOG_PATH).size;
    console.log(`  crate-sync.log: ${fmtBytes(logSizeBytes)}`);
    if (logSizeBytes > 200e6) flag("WARN", `crate-sync.log is ${fmtBytes(logSizeBytes)} — should auto-rotate to .1 shortly (bg65); investigate if it keeps growing past this`);
  } else {
    console.log(`  crate-sync.log: not found`);
  }

  const dbSizeBytes = existsSync(DB_PATH) ? statSync(DB_PATH).size : 0;
  const walSizeBytes = existsSync(WAL_PATH) ? statSync(WAL_PATH).size : 0;
  console.log(`  crate-sync.db: ${fmtBytes(dbSizeBytes)}, WAL: ${fmtBytes(walSizeBytes)}`);
  if (walSizeBytes > 100e6) flag("WARN", `WAL file is ${fmtBytes(walSizeBytes)} — checkpoints may not be running`);

  // Repeated-line detection (the bg64 class of bug): tail the log and group
  // near-identical lines (timestamp stripped) to surface processing loops.
  if (logSizeBytes > 0) {
    const TAIL_BYTES = 20 * 1024 * 1024;
    const start = Math.max(0, logSizeBytes - TAIL_BYTES);
    const buf = Buffer.alloc(logSizeBytes - start);
    const fd = openSync(LOG_PATH, "r");
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);

    const counts = new Map<string, number>();
    for (const line of buf.toString("utf8").split("\n")) {
      const stripped = line.replace(/^\S+ /, "").trim();
      if (!stripped) continue;
      counts.set(stripped, (counts.get(stripped) ?? 0) + 1);
    }
    const topRepeats = [...counts.entries()].filter(([, n]) => n >= 20).sort((a, b) => b[1] - a[1]).slice(0, 5);

    if (topRepeats.length > 0) {
      flag(
        "CRITICAL",
        `${topRepeats.length} log line(s) repeated ${topRepeats[0][1]}+ times in the last ~${fmtBytes(TAIL_BYTES)} of logs — likely a processing loop`,
      );
      console.log(`  top repeated lines (last ~${fmtBytes(TAIL_BYTES)} of log):`);
      for (const [line, count] of topRepeats) {
        console.log(`    x${count}  ${line.slice(0, 140)}`);
      }
    } else {
      console.log(`  no significant repeated-line patterns in the last ~${fmtBytes(TAIL_BYTES)} of log`);
    }
  }

  const dataFree = dfAvailableBytes(resolve(DB_DIR));
  if (dataFree != null) {
    console.log(`  free space on data volume: ${fmtBytes(dataFree)}`);
    if (dataFree < 5e9) flag("CRITICAL", `Only ${fmtBytes(dataFree)} free on the data volume`);
    else if (dataFree < 20e9) flag("WARN", `Only ${fmtBytes(dataFree)} free on the data volume`);
  }
  if (config.soulseek.downloadDir && existsSync(config.soulseek.downloadDir)) {
    const downloadDirFree = dfAvailableBytes(config.soulseek.downloadDir);
    if (downloadDirFree != null) {
      console.log(`  free space on soulseek download volume: ${fmtBytes(downloadDirFree)}`);
      if (downloadDirFree < 5e9) flag("CRITICAL", `Only ${fmtBytes(downloadDirFree)} free on the soulseek download volume`);
    }
  }

  // ---------------------------------------------------------------------
  // Snapshot + diff vs last run
  // ---------------------------------------------------------------------
  const snapshot: Snapshot = {
    at: new Date(now).toISOString(),
    wishlistCount: wishlisted.length,
    shelvedCount: shelved.length,
    matchesPending: matchByStatus.pending ?? 0,
    logSizeBytes,
    searchDbSizeBytes,
    slskdDownloadsDirBytes,
    playlistsStale: stalePlaylists.length,
    playlistsFailing: failingPlaylists.length,
    jobsFailed: countBy(allJobs, (j) => j.status).failed ?? 0,
  };

  console.log("\n--- Trend vs last run ---");
  if (existsSync(LAST_RUN_PATH)) {
    try {
      const last: Snapshot = JSON.parse(readFileSync(LAST_RUN_PATH, "utf8"));
      const delta = (key: keyof Snapshot) => {
        const a = last[key];
        const b = snapshot[key];
        if (typeof a !== "number" || typeof b !== "number") return "n/a";
        const d = b - a;
        return d === 0 ? "±0" : d > 0 ? `+${d}` : `${d}`;
      };
      console.log(`  since ${last.at}:`);
      console.log(`    wishlist:        ${delta("wishlistCount")}`);
      console.log(`    shelved:         ${delta("shelvedCount")}`);
      console.log(`    pending review:  ${delta("matchesPending")}`);
      console.log(`    log size:        ${delta("logSizeBytes")} bytes`);
      console.log(`    slskd downloads/: ${delta("slskdDownloadsDirBytes")} bytes`);
      console.log(`    stale playlists: ${delta("playlistsStale")}`);
      console.log(`    failing playlists: ${delta("playlistsFailing")}`);
      console.log(`    failed jobs:     ${delta("jobsFailed")}`);
    } catch {
      console.log("  (could not read last snapshot for diff)");
    }
  } else {
    console.log("  (first run — no prior snapshot to diff against)");
  }

  mkdirSync(dirname(resolve(LAST_RUN_PATH)), { recursive: true });
  writeFileSync(LAST_RUN_PATH, JSON.stringify(snapshot, null, 2));

  // ---------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------
  console.log(`\n=== Summary ===`);
  if (flags.length === 0) {
    console.log("  All clear — no issues flagged.\n");
  } else {
    for (const f of flags) console.log(`  ${f}`);
    console.log();
  }
}

main();
