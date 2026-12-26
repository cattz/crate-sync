import { Command } from "commander";
import chalk from "chalk";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { statSync, writeFileSync } from "node:fs";
import { getDb } from "../db/client.js";
import * as schema from "../db/schema.js";
import { PlaylistService } from "../services/playlist-service.js";
import { SpotifyService } from "../services/spotify-service.js";
import { pushPlaylist } from "../services/spotify-push.js";
import {
  createRepairedPlaylist,
  isBrokenTrack,
  planRepair,
  replaceWithRepaired,
  type RepairPlan,
} from "../services/repair-service.js";
import { fileRepairCache } from "../services/repair-cache.js";
import { parsePlaylistFile, parsePlaylistDir, isSupportedFile } from "../services/playlist-import.js";
import { loadConfig } from "../config.js";

/** One CSV row per local track of a repair preview. */
function repairCsvRows(name: string, plan: RepairPlan): string[] {
  const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const row = (...cells: unknown[]) => [name, ...cells].map(cell).join(",");
  return [
    ...plan.replaced.map((r) => row("match", r.original.artist, r.original.title, r.replacement.artist, r.replacement.title, r.durationDiff, "", r.replacement.spotifyUri)),
    ...plan.review.map((r) => row("review", r.original.artist, r.original.title, r.replacement.artist, r.replacement.title, r.durationDiff, r.reasons.join("; "), r.replacement.spotifyUri)),
    ...plan.notFound.map((t) => row("not found", t.artist, t.title, "", "", "", "", "")),
    ...plan.failed.map((t) => row("search failed", t.artist, t.title, "", "", "", t.error, "")),
  ];
}

function printRepairPlan(plan: RepairPlan): void {
  const pair = (r: RepairPlan["replaced"][number]) =>
    `  ${chalk.dim(r.original.artist)} — ${r.original.title}\n    → ${chalk.cyan(r.replacement.artist)} — ${chalk.cyan(r.replacement.title)}`;
  if (plan.replaced.length > 0) {
    console.log(chalk.green(`Found (${plan.replaced.length}):`));
    for (const r of plan.replaced) console.log(pair(r));
  }
  if (plan.review.length > 0) {
    console.log(chalk.yellow(`Needs a check (${plan.review.length}):`));
    for (const r of plan.review) console.log(`${pair(r)} ${chalk.yellow(`(${r.reasons.join(", ")})`)}`);
  }
  if (plan.notFound.length > 0) {
    console.log(chalk.red(`Not found (${plan.notFound.length}):`));
    for (const t of plan.notFound) console.log(`  ${chalk.dim(t.artist)} — ${t.title}`);
  }
  if (plan.failed.length > 0) {
    console.log(chalk.red(`Search failed, run again (${plan.failed.length}):`));
    for (const t of plan.failed) console.log(`  ${chalk.dim(t.artist)} — ${t.title}: ${t.error}`);
  }
  console.log(chalk.dim(`Kept: ${plan.kept}, Total: ${plan.total}`));
}

export function registerPlaylistCommands(program: Command): void {
  const playlists = program
    .command("playlists")
    .description("Playlist management");

  playlists
    .command("list")
    .description("List playlists from local DB")
    .option("--owner <filter>", "Ownership filter: all, own, followed", "own")
    .option("--filter <pattern>", "Filter playlists by name (substring or regex with --regex)")
    .option("--regex", "Treat --filter as a regular expression")
    .action((opts: { owner: string; filter?: string; regex?: boolean }) => {
      const db = getDb();
      const service = PlaylistService.fromDb(db);
      let rows = service.getPlaylists();

      if (opts.owner === "own") {
        rows = rows.filter((r) => r.isOwned === 1);
      } else if (opts.owner === "followed") {
        rows = rows.filter((r) => r.isOwned === 0);
      }

      if (opts.filter) {
        if (opts.regex) {
          try {
            const re = new RegExp(opts.filter);
            rows = rows.filter((r) => re.test(r.name));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.log(chalk.red(`Invalid regex: ${message}`));
            return;
          }
        } else {
          const q = opts.filter.toLowerCase();
          rows = rows.filter((r) => r.name.toLowerCase().includes(q));
        }
      }

      if (rows.length === 0) {
        console.log(chalk.dim("No playlists in database. Run `crate-sync db sync` first."));
        return;
      }

      const idW = 8;
      const nameW = 40;
      const tracksW = 8;
      const syncedW = 20;

      console.log(
        chalk.bold(
          `${"ID".padEnd(idW)}  ${"Name".padEnd(nameW)}  ${"Tracks".padEnd(tracksW)}  ${"Last Synced".padEnd(syncedW)}`,
        ),
      );
      console.log(chalk.dim("\u2500".repeat(idW + nameW + tracksW + syncedW + 6)));

      for (const row of rows) {
        const shortId = row.id.slice(0, 8);
        const name = (row.name ?? "").slice(0, nameW);
        const trackCount = service.getPlaylistTracks(row.id).length;
        const synced = row.lastSynced
          ? new Date(row.lastSynced).toISOString().slice(0, 16).replace("T", " ")
          : chalk.dim("never");

        console.log(
          `${chalk.dim(shortId.padEnd(idW))}  ${name.padEnd(nameW)}  ${chalk.cyan(String(trackCount).padStart(tracksW))}  ${synced}`,
        );
      }

      console.log();
      console.log(chalk.dim(`${rows.length} playlist(s)`));
    });

  playlists
    .command("show <id>")
    .description("Show playlist details and tracks")
    .action((id: string) => {
      try {
        const db = getDb();
        const service = PlaylistService.fromDb(db);

        const playlist = service.getPlaylist(id);
        if (!playlist) {
          console.log(chalk.red(`Playlist not found: ${id}`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }

        const tracks = service.getPlaylistTracks(playlist.id);

        console.log(chalk.bold(playlist.name));
        console.log();
        console.log(`  ID           ${chalk.dim(playlist.id)}`);
        console.log(`  Spotify ID   ${chalk.dim(playlist.spotifyId ?? "\u2014")}`);
        if (playlist.description) {
          console.log(`  Description  ${chalk.dim(playlist.description)}`);
        }
        console.log(`  Tracks       ${chalk.cyan(String(tracks.length))}`);
        console.log(
          `  Last Synced  ${playlist.lastSynced ? new Date(playlist.lastSynced).toISOString().slice(0, 16).replace("T", " ") : chalk.dim("never")}`,
        );

        if (tracks.length > 0) {
          console.log();

          const numW = 4;
          const titleW = 35;
          const artistW = 25;
          const albumW = 20;

          console.log(
            chalk.bold(
              `${"#".padStart(numW)}  ${"Title".padEnd(titleW)}  ${"Artist".padEnd(artistW)}  ${"Album".padEnd(albumW)}`,
            ),
          );
          console.log(chalk.dim("\u2500".repeat(numW + titleW + artistW + albumW + 6)));

          for (const track of tracks) {
            const num = String(track.position + 1).padStart(numW);
            const title = (track.title ?? "").slice(0, titleW).padEnd(titleW);
            const artist = (track.artist ?? "").slice(0, artistW).padEnd(artistW);
            const album = (track.album ?? "").slice(0, albumW);

            console.log(
              `${chalk.dim(num)}  ${title}  ${chalk.dim(artist)}  ${chalk.dim(album)}`,
            );
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  playlists
    .command("rename <id> <name>")
    .description("Rename a playlist")
    .option("--push", "Also rename on Spotify")
    .action(async (id: string, name: string, opts: { push?: boolean }) => {
      try {
        const db = getDb();
        const service = PlaylistService.fromDb(db);

        const playlist = service.getPlaylist(id);
        if (!playlist) {
          console.log(chalk.red(`Playlist not found: ${id}`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }

        const oldName = playlist.name;
        service.renamePlaylist(playlist.id, name);
        console.log(chalk.green(`Renamed "${oldName}" \u2192 "${name}" in local DB.`));

        if (opts.push) {
          if (!playlist.spotifyId) {
            console.log(chalk.yellow("No Spotify ID for this playlist \u2014 skipping Spotify update."));
            return;
          }

          const config = loadConfig();
          const spotify = new SpotifyService(config.spotify);

          if (!(await spotify.isAuthenticated())) {
            console.log(chalk.red("Not authenticated with Spotify. Run `crate-sync auth login` first."));
            return;
          }

          await spotify.renamePlaylist(playlist.spotifyId, name);
          console.log(chalk.green(`Renamed on Spotify.`));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists bulk-rename <pattern> <replacement>
  // ---------------------------------------------------------------------------

  playlists
    .command("bulk-rename <pattern> <replacement>")
    .description("Bulk rename playlists matching a pattern")
    .option("--regex", "Treat pattern as a regular expression")
    .option("--dry-run", "Show what would be renamed without applying changes")
    .option("--filter <name-filter>", "Only consider playlists whose name matches this substring")
    .action((pattern: string, replacement: string, opts: { regex?: boolean; dryRun?: boolean; filter?: string }) => {
      try {
        const db = getDb();
        const service = PlaylistService.fromDb(db);

        let regexPattern: string | RegExp;
        if (opts.regex) {
          try {
            regexPattern = new RegExp(pattern);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.log(chalk.red(`Invalid regex: ${message}`));
            return;
          }
        } else {
          regexPattern = pattern;
        }

        // Pre-filter by --filter flag to scope which playlists are candidates
        let playlistIds: string[] | undefined;
        if (opts.filter) {
          const q = opts.filter.toLowerCase();
          const matching = service.getPlaylists().filter((p) => p.name.toLowerCase().includes(q));
          playlistIds = matching.map((p) => p.id);
        }

        const results = service.bulkRename(regexPattern, replacement, { dryRun: opts.dryRun, playlistIds });

        if (results.length === 0) {
          console.log(chalk.dim("No playlists matched."));
          return;
        }

        console.log(chalk.bold(opts.dryRun ? "Bulk rename preview:" : "Bulk rename results:"));
        for (const r of results) {
          console.log(`  "${r.oldName}" \u2192 "${r.newName}"`);
        }

        console.log();
        console.log(chalk.dim(`${results.length} playlist(s) affected`));
        if (opts.dryRun) {
          console.log(chalk.dim("(dry run \u2014 no changes applied)"));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists merge <target> <source...>
  // ---------------------------------------------------------------------------

  playlists
    .command("merge <target> <source...>")
    .description("Merge tracks from source playlists into a target playlist")
    .option("--dry-run", "Preview what would happen without modifying anything")
    .option("--delete-sources", "Delete source playlists after merge")
    .option("--push", "Push merged target to Spotify after merge")
    .action(async (target: string, sources: string[], opts: { dryRun?: boolean; deleteSources?: boolean; push?: boolean }) => {
      try {
        const db = getDb();
        const service = PlaylistService.fromDb(db);

        const targetPlaylist = service.getPlaylist(target);
        if (!targetPlaylist) {
          console.log(chalk.red(`Target playlist not found: ${target}`));
          return;
        }

        const sourceIds: string[] = [];
        for (const s of sources) {
          const pl = service.getPlaylist(s);
          if (!pl) {
            console.log(chalk.red(`Source playlist not found: ${s}`));
            return;
          }
          if (pl.id === targetPlaylist.id) {
            console.log(chalk.red(`Cannot merge a playlist into itself: ${s}`));
            return;
          }
          sourceIds.push(pl.id);
        }

        const result = service.mergePlaylists(targetPlaylist.id, sourceIds, {
          deleteSources: opts.deleteSources,
          dryRun: opts.dryRun,
        });

        if (opts.dryRun) {
          console.log(chalk.bold("Merge preview (dry run):"));
        } else {
          console.log(chalk.green(`Merged into "${targetPlaylist.name}"`));
        }
        console.log(`  Added: ${chalk.cyan(String(result.added))} tracks`);
        console.log(`  Duplicates skipped: ${chalk.dim(String(result.duplicates))}`);
        if (opts.deleteSources) {
          console.log(`  Source playlists deleted: ${chalk.yellow(String(result.sourcesDeleted))}`);
        }
        if (opts.dryRun) {
          console.log(chalk.dim("(dry run — no changes applied)"));
          return;
        }

        if (opts.push) {
          // A target without a Spotify ID is created there by the push (bg47)
          const config = loadConfig();
          const spotify = new SpotifyService(config.spotify);

          if (!(await spotify.isAuthenticated())) {
            console.log(chalk.red("Not authenticated with Spotify. Run `crate-sync auth login` first."));
            return;
          }

          const summary = await pushPlaylist(targetPlaylist.id, spotify, service, {
            autoAcceptThreshold: config.matching.autoAcceptThreshold,
            reviewThreshold: config.matching.reviewThreshold,
          });
          if (summary.requiresConfirmation) {
            console.log(chalk.yellow(`Not pushed: ${summary.confirmationMessage} Confirm it from the playlist page in the web UI.`));
          } else {
            console.log(chalk.green(`${summary.created ? "Created on" : "Pushed to"} Spotify: +${summary.tracksAdded} -${summary.tracksRemoved}`));
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  playlists
    .command("delete <id>")
    .description("Delete a playlist")
    .option("--spotify", "Also delete (unfollow) on Spotify")
    .action(async (id: string, opts: { spotify?: boolean }) => {
      try {
        const db = getDb();
        const service = PlaylistService.fromDb(db);

        const playlist = service.getPlaylist(id);
        if (!playlist) {
          console.log(chalk.red(`Playlist not found: ${id}`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }

        const trackCount = service.getPlaylistTracks(playlist.id).length;

        const rl = readline.createInterface({ input, output });
        const answer = await rl.question(
          chalk.yellow(`Delete playlist "${playlist.name}" with ${trackCount} tracks? [y/N] `),
        );
        rl.close();

        if (answer.toLowerCase() !== "y") {
          console.log(chalk.dim("Cancelled."));
          return;
        }

        service.removePlaylist(playlist.id);
        console.log(chalk.green(`Deleted "${playlist.name}" from local DB.`));

        if (opts.spotify) {
          if (!playlist.spotifyId) {
            console.log(chalk.yellow("No Spotify ID for this playlist \u2014 skipping Spotify delete."));
            return;
          }

          const config = loadConfig();
          const spotify = new SpotifyService(config.spotify);

          if (!(await spotify.isAuthenticated())) {
            console.log(chalk.red("Not authenticated with Spotify. Run `crate-sync auth login` first."));
            return;
          }

          await spotify.deletePlaylist(playlist.spotifyId);
          console.log(chalk.green(`Unfollowed on Spotify.`));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists repair <id>
  // ---------------------------------------------------------------------------

  playlists
    .command("repair [id]")
    .description("Find Spotify versions of local-file tracks. Preview only, unless --create")
    .option("--all-local", "Preview every playlist of yours made only of local files")
    .option("--report <file>", "Write the preview to a CSV file")
    .option("--create", "Create \"<name>-repaired\" on Spotify; the original stays")
    .option("--include-review", "Also add the doubtful matches")
    .option("--delete-original", "With --create: put the repaired playlist in the original's place and delete the original on Spotify")
    .option("--yes", "Skip the confirmation prompts")
    .action(async (id: string | undefined, opts: {
      allLocal?: boolean; report?: string; create?: boolean;
      includeReview?: boolean; deleteOriginal?: boolean; yes?: boolean;
    }) => {
      const confirm = async (question: string): Promise<boolean> => {
        if (opts.yes) return true;
        const rl = readline.createInterface({ input, output });
        const answer = await rl.question(chalk.yellow(`${question} [y/N] `));
        rl.close();
        return answer.trim().toLowerCase() === "y";
      };
      try {
        if (!id === !opts.allLocal) {
          console.log(chalk.red("Give a playlist, or --all-local."));
          return;
        }
        if (opts.allLocal && (opts.create || opts.deleteOriginal)) {
          console.log(chalk.red("--all-local only previews. Create repaired playlists one at a time."));
          return;
        }
        if (opts.deleteOriginal && !opts.create) {
          console.log(chalk.red("--delete-original needs --create."));
          return;
        }

        const config = loadConfig();
        const service = PlaylistService.fromDb(getDb());
        const spotify = new SpotifyService(config.spotify);

        const single = id ? service.getPlaylist(id) : null;
        if (id && !single) {
          console.log(chalk.red(`Playlist not found: ${id}`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }
        if (!(await spotify.isAuthenticated())) {
          console.log(chalk.red("Not authenticated with Spotify. Run `crate-sync auth login` first."));
          return;
        }

        const cache = fileRepairCache();
        const targets = single
          ? [single]
          : service.getPlaylists().filter((p) => {
              if (p.isOwned !== 1) return false;
              const tracks = service.getPlaylistTracks(p.id);
              return tracks.length > 0 && tracks.every(isBrokenTrack);
            });

        const csv = ["playlist,result,artist,title,spotify_artist,spotify_title,seconds_diff,reasons,spotify_uri"];
        const plans: RepairPlan[] = [];
        for (const playlist of targets) {
          const plan = await planRepair(playlist.id, service, spotify, cache);
          plans.push(plan);
          csv.push(...repairCsvRows(playlist.name, plan));
          if (opts.report) writeFileSync(opts.report, csv.join("\n") + "\n");
          if (!single) {
            console.log(`${playlist.name}: ${plan.replaced.length} found, ${plan.review.length} to check, ${plan.notFound.length} not found, ${plan.failed.length} failed`);
          }
        }
        if (opts.report) console.log(chalk.dim(`Report: ${opts.report}`));
        if (!single) return;

        const plan = plans[0];
        printRepairPlan(plan);
        if (!opts.create) {
          console.log(chalk.dim("Preview only. Add --create to make the repaired playlist."));
          return;
        }
        if (!(await confirm(`Create "${single.name}-repaired" on Spotify?`))) return;
        const repaired = await createRepairedPlaylist(
          plan, service, spotify, opts.includeReview ? plan.review.map((r) => r.original.id) : [],
        );
        console.log(chalk.green(`Created "${repaired.name}" with ${repaired.added} track(s).`));

        if (!opts.deleteOriginal) return;
        const lost = repaired.missing > 0
          ? ` ${repaired.missing} of its tracks are not in the repaired one and can't be added back.`
          : "";
        if (!(await confirm(`Delete the original "${single.name}" on Spotify?${lost}`))) {
          console.log(chalk.dim("Original kept."));
          return;
        }
        await replaceWithRepaired(single.id, repaired.spotifyId, service, spotify);
        console.log(chalk.green("Original playlist replaced."));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists push [id]
  // ---------------------------------------------------------------------------

  playlists
    .command("push [id]")
    .description("Push local playlist changes back to Spotify")
    .option("--all", "Push all playlists")
    .action(async (id: string | undefined, opts: { all?: boolean }) => {
      try {
        if (!id && !opts.all) {
          console.log(chalk.red("Provide a playlist ID or use --all."));
          return;
        }

        const config = loadConfig();
        const spotify = new SpotifyService(config.spotify);

        if (!(await spotify.isAuthenticated())) {
          console.log(chalk.red("Not authenticated with Spotify. Run `crate-sync auth login` first."));
          return;
        }

        const db = getDb();
        const service = PlaylistService.fromDb(db);

        // Resolve which playlists to push
        let playlistsToPush: schema.Playlist[];

        if (opts.all) {
          playlistsToPush = service.getPlaylists().filter((p) => p.spotifyId != null);
          if (playlistsToPush.length === 0) {
            console.log(chalk.dim("No playlists with Spotify IDs found."));
            return;
          }
        } else {
          const playlist = service.getPlaylist(id!);
          if (!playlist) {
            console.log(chalk.red(`Playlist not found: ${id}`));
            console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
            return;
          }
          playlistsToPush = [playlist];
        }

        console.log(chalk.bold(`Pushing ${playlistsToPush.length} playlist(s) to Spotify...`));
        console.log();

        for (const playlist of playlistsToPush) {
          try {
            const summary = await pushPlaylist(playlist.id, spotify, service, {
              autoAcceptThreshold: config.matching.autoAcceptThreshold,
              reviewThreshold: config.matching.reviewThreshold,
            });

            const hasChanges =
              summary.created ||
              summary.renamed != null ||
              summary.descriptionUpdated ||
              summary.tracksAdded > 0 ||
              summary.tracksRemoved > 0;

            if (!hasChanges) {
              console.log(chalk.dim(`  ${playlist.name} \u2014 no changes`));
              continue;
            }

            console.log(chalk.cyan(`  ${playlist.name}`));

            if (summary.created) {
              console.log(chalk.green(`    Created on Spotify`));
            }
            if (summary.renamed) {
              console.log(chalk.green(`    Renamed to "${summary.renamed.to}"`));
            }
            if (summary.descriptionUpdated) {
              console.log(chalk.yellow(`    Description synced`));
            }
            if (summary.tracksRemoved > 0) {
              console.log(chalk.yellow(`    Removed ${summary.tracksRemoved} track(s)`));
            }
            if (summary.tracksAdded > 0) {
              console.log(chalk.green(`    Added ${summary.tracksAdded} track(s)`));
            }
            if (summary.unmatched && summary.unmatched.length > 0) {
              console.log(chalk.yellow(`    Skipped ${summary.unmatched.length} track(s) \u2014 no Spotify match:`));
              for (const t of summary.unmatched) {
                console.log(chalk.dim(`      ${t.artist} \u2014 ${t.title}`));
              }
            }

            // Refresh snapshot_id (re-fetch \u2014 a just-created playlist's spotifyId
            // isn't on the pre-push `playlist` var pulled from playlistsToPush)
            const refreshed = service.getPlaylist(playlist.id);
            if (refreshed?.spotifyId) {
              const spotifyPlaylists = await spotify.getPlaylists();
              const updated = spotifyPlaylists.find((p) => p.id === refreshed.spotifyId);
              if (updated) {
                service.updateSnapshotId(playlist.id, updated.snapshotId);
              }
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.log(chalk.red(`  ${playlist.name} \u2014 failed: ${message}`));
          }
        }

        console.log();
        console.log(chalk.green("Done."));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists import <path>
  // ---------------------------------------------------------------------------

  playlists
    .command("import <path>")
    .description("Import playlists from file(s) — supports M3U, CSV, TXT")
    .option("--dry-run", "Preview what would be imported without modifying the database")
    .action((filePath: string, opts: { dryRun?: boolean }) => {
      try {
        const stat = statSync(filePath);
        const parsed = stat.isDirectory()
          ? parsePlaylistDir(filePath)
          : [parsePlaylistFile(filePath)];

        if (parsed.length === 0) {
          console.log(chalk.yellow("No supported files found."));
          return;
        }

        const db = getDb();
        const service = PlaylistService.fromDb(db);

        for (const pl of parsed) {
          if (pl.tracks.length === 0) {
            console.log(chalk.dim(`  ${pl.name} (${pl.format}) — 0 tracks, skipping`));
            continue;
          }

          if (opts.dryRun) {
            console.log(chalk.bold(`  ${pl.name} (${pl.format}) — ${pl.tracks.length} track(s) [dry run]`));
            continue;
          }

          const result = service.importTracks(pl.name, pl.tracks);
          console.log(
            chalk.green(`  ${pl.name}`) +
            chalk.dim(` (${pl.format})`) +
            ` — ${chalk.cyan(String(result.added))} added` +
            (result.duplicates > 0 ? `, ${chalk.dim(String(result.duplicates))} duplicates skipped` : ""),
          );
        }

        if (opts.dryRun) {
          console.log(chalk.dim("(dry run — no changes applied)"));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });

  // ---------------------------------------------------------------------------
  // playlists dedup <id>
  // ---------------------------------------------------------------------------

  playlists
    .command("dedup [id]")
    .description("Find and remove duplicate tracks from playlists")
    .option("--all", "Dedup all playlists")
    .option("--apply", "Actually remove duplicates (dry-run by default)")
    .action((id: string | undefined, opts: { all?: boolean; apply?: boolean }) => {
      try {
        if (!id && !opts.all) {
          console.log(chalk.red("Provide a playlist ID or use --all."));
          return;
        }

        const db = getDb();
        const service = PlaylistService.fromDb(db);
        const dryRun = !opts.apply;

        const playlistIds: string[] = [];
        if (opts.all) {
          playlistIds.push(...service.getPlaylists().map((p) => p.id));
        } else {
          const pl = service.getPlaylist(id!);
          if (!pl) {
            console.log(chalk.red(`Playlist not found: ${id}`));
            return;
          }
          playlistIds.push(pl.id);
        }

        let totalRemoved = 0;
        for (const pid of playlistIds) {
          const result = service.removeDuplicates(pid, { dryRun });
          if (result.removed === 0) continue;

          const pl = service.getPlaylist(pid);
          console.log(chalk.cyan(`${pl?.name ?? pid}`) + ` — ${chalk.yellow(String(result.removed))} duplicate(s)`);

          for (const g of result.groups) {
            console.log(
              chalk.dim(`  keep: `) + `${g.kept.artist} - ${g.kept.title}` +
              chalk.dim(` (${g.reason}, ${g.duplicates.length} dupe(s))`),
            );
          }

          totalRemoved += result.removed;
        }

        if (totalRemoved === 0) {
          console.log(chalk.green("No duplicates found."));
        } else if (dryRun) {
          console.log();
          console.log(chalk.dim(`${totalRemoved} duplicate(s) found. Use --apply to remove.`));
        } else {
          console.log();
          console.log(chalk.green(`Removed ${totalRemoved} duplicate(s).`));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Error: ${message}`));
      }
    });
}
