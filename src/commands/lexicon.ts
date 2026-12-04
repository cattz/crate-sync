import { Command } from "commander";
import chalk from "chalk";
import { loadConfig } from "../config.js";
import { getDb } from "../db/client.js";
import { LexiconService } from "../services/lexicon-service.js";
import { PlaylistService } from "../services/playlist-service.js";
import { SyncPipeline } from "../services/sync-pipeline.js";
import { checkHealth } from "../utils/health.js";
import {
  resolveAndLink,
  planBackfill,
  SPOTIFY_FOLDER_NAME,
} from "../services/lexicon-playlist-link.js";

export function registerLexiconCommands(program: Command): void {
  const lexicon = program
    .command("lexicon")
    .description("Lexicon DJ integration");

  lexicon
    .command("status")
    .description("Test Lexicon connection")
    .action(async () => {
      try {
        const config = loadConfig();
        const service = new LexiconService(config.lexicon);

        console.log(chalk.dim(`Connecting to ${config.lexicon.url}...`));

        const ok = await service.ping();

        if (ok) {
          console.log(chalk.green("Lexicon is reachable."));
        } else {
          console.log(chalk.red("Could not connect to Lexicon."));
          console.log(chalk.dim(`Check that Lexicon is running at ${config.lexicon.url}`));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Connection failed: ${message}`));
      }
    });

  lexicon
    .command("create-playlist <playlist>")
    .description("Create a Lexicon playlist from a Spotify playlist")
    .action(async (playlist: string) => {
      try {
        const config = loadConfig();

        const health = await checkHealth(config);
        if (!health.lexicon.ok) {
          console.log(chalk.red(`Lexicon not available — ${health.lexicon.error}`));
          return;
        }

        const db = getDb();
        const playlistService = PlaylistService.fromDb(db);

        // Resolve playlist by ID, spotify ID, or name
        let resolved = playlistService.getPlaylist(playlist);
        if (!resolved) {
          const all = playlistService.getPlaylists();
          resolved = all.find(
            (p) => p.name.toLowerCase() === playlist.toLowerCase(),
          ) ?? null;
        }

        if (!resolved) {
          console.log(chalk.red(`Playlist not found: "${playlist}"`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }

        console.log(chalk.bold(`Creating Lexicon playlist "${resolved.name}"...`));

        // Get tracks in order
        const trackRows = playlistService.getPlaylistTracks(resolved.id);

        // Look up confirmed Lexicon matches
        const { matches: matchesTable } = await import("../db/schema.js");
        const { eq, and } = await import("drizzle-orm");

        const lexiconTrackIds: string[] = [];
        let skipped = 0;

        for (const track of trackRows) {
          const match = db
            .select({ targetId: matchesTable.targetId })
            .from(matchesTable)
            .where(
              and(
                eq(matchesTable.sourceId, track.id),
                eq(matchesTable.targetType, "lexicon"),
                eq(matchesTable.status, "confirmed"),
              ),
            )
            .limit(1)
            .get();

          if (match) {
            lexiconTrackIds.push(match.targetId);
          } else {
            skipped++;
          }
        }

        if (lexiconTrackIds.length === 0) {
          console.log(chalk.red("No tracks have confirmed Lexicon matches."));
          return;
        }

        const lexicon = new LexiconService(config.lexicon);
        // Throws (and writes nothing) when the name is ambiguous or taken (bg93)
        const link = await resolveAndLink(lexicon, playlistService, resolved);
        await lexicon.setPlaylistTracks(link.lexiconPlaylistId, lexiconTrackIds);

        if (link.how === "created") {
          console.log(chalk.green(`Created new Lexicon playlist #${link.lexiconPlaylistId}.`));
          if (!link.inSpotifyFolder) {
            console.log(chalk.yellow(`  Left at the Lexicon root (could not place it in "${SPOTIFY_FOLDER_NAME}").`));
          }
        } else {
          console.log(chalk.green(`Updated Lexicon playlist #${link.lexiconPlaylistId} (linked by ${link.how}).`));
        }
        if (link.staleIdCleared) {
          console.log(chalk.yellow("  The previously linked Lexicon playlist no longer exists; re-linked."));
        }

        console.log();
        console.log(`  Tracks added  ${chalk.cyan(String(lexiconTrackIds.length))}`);
        console.log(`  Skipped       ${chalk.yellow(String(skipped))}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Create playlist failed: ${message}`));
      }
    });

  lexicon
    .command("link [playlist] [lexiconId]")
    .description(
      "Link playlists to their Lexicon playlist by id. No arguments: backfill every unlinked " +
        "playlist whose name matches exactly one Lexicon playlist (dry run unless --execute). " +
        "With both arguments: link that playlist to that Lexicon playlist id.",
    )
    .option("--execute", "write the backfill links (default: dry run)")
    .action(async (playlist: string | undefined, lexiconId: string | undefined, opts: { execute?: boolean }) => {
      try {
        const config = loadConfig();
        const lexiconSvc = new LexiconService(config.lexicon);
        const playlistService = PlaylistService.fromDb(getDb());

        if (playlist && lexiconId) {
          const target = playlistService.getPlaylist(playlist);
          if (!target) {
            console.log(chalk.red(`Playlist not found: "${playlist}"`));
            process.exitCode = 1;
            return;
          }
          const lex = await lexiconSvc.getPlaylist(lexiconId);
          if (!lex || (lex.type !== undefined && lex.type !== "2")) {
            console.log(chalk.red(`Lexicon id ${lexiconId} is not an existing plain playlist.`));
            process.exitCode = 1;
            return;
          }
          if (playlistService.lexiconIdsLinkedElsewhere(target.id).has(lex.id)) {
            console.log(chalk.red(`Lexicon playlist #${lex.id} is already linked to another playlist.`));
            process.exitCode = 1;
            return;
          }
          playlistService.setLexiconPlaylistId(target.id, lex.id);
          console.log(chalk.green(`Linked "${target.name}" → Lexicon #${lex.id} "${lex.name}".`));
          return;
        }
        if (playlist || lexiconId) {
          console.log(chalk.red("Give both <playlist> and <lexiconId>, or neither for the backfill."));
          process.exitCode = 1;
          return;
        }

        const tree = await lexiconSvc.getPlaylistTree();
        const plan = planBackfill(playlistService.getPlaylists(), tree);

        console.log(chalk.bold(`Backfill: ${plan.link.length} to link, ${plan.ambiguous.length} ambiguous, ${plan.unmatched} with no Lexicon playlist`));
        for (const l of plan.link) {
          console.log(`  link   ${l.name}  →  #${l.lexiconPlaylistId} ${l.path}`);
        }
        for (const a of plan.ambiguous) {
          console.log(chalk.yellow(`  pick   ${a.name} (crate-sync ${a.playlistId})`));
          for (const c of a.candidates) console.log(chalk.yellow(`           #${c.id} ${c.path}`));
        }
        if (plan.ambiguous.length) {
          console.log(chalk.dim(`Resolve each with: crate-sync lexicon link <crate-sync-id> <lexicon-id>`));
        }

        if (!opts.execute) {
          console.log(chalk.dim("Dry run — nothing written. Re-run with --execute."));
          return;
        }
        for (const l of plan.link) playlistService.setLexiconPlaylistId(l.playlistId, l.lexiconPlaylistId);
        console.log(chalk.green(`Linked ${plan.link.length} playlist(s).`));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Link failed: ${message}`));
        process.exitCode = 1;
      }
    });

  lexicon
    .command("match <playlist>")
    .description("Match playlist tracks against Lexicon library")
    .action(async (playlist: string) => {
      try {
        const config = loadConfig();

        // Check Lexicon reachability before matching
        const health = await checkHealth(config);
        if (!health.lexicon.ok) {
          console.log(chalk.red(`Lexicon not available \u2014 ${health.lexicon.error}`));
          return;
        }

        const db = getDb();
        const playlistService = PlaylistService.fromDb(db);

        // Resolve playlist by ID, spotify ID, or name
        let resolved = playlistService.getPlaylist(playlist);
        if (!resolved) {
          const all = playlistService.getPlaylists();
          resolved = all.find(
            (p) => p.name.toLowerCase() === playlist.toLowerCase(),
          ) ?? null;
        }

        if (!resolved) {
          console.log(chalk.red(`Playlist not found: "${playlist}"`));
          console.log(chalk.dim("Use `crate-sync playlists list` to see available playlists."));
          return;
        }

        console.log(chalk.bold(`Matching "${resolved.name}" against Lexicon library...`));
        console.log();

        const pipeline = SyncPipeline.fromConfig(config);
        const result = await pipeline.matchPlaylist(resolved.id);

        console.log(chalk.bold("Match results"));
        console.log();
        console.log(`  Total tracks    ${chalk.cyan(String(result.total))}`);
        console.log(`  Confirmed       ${chalk.green(String(result.confirmed.length))}`);
        console.log(`  Pending review  ${chalk.yellow(String(result.pending.length))}`);
        console.log(`  Not found       ${chalk.red(String(result.notFound.length))}`);

        if (result.pending.length > 0) {
          console.log();
          console.log(chalk.bold("Pending review:"));
          for (const item of result.pending) {
            const score = (item.score * 100).toFixed(0);
            console.log(
              `  ${chalk.yellow(`${score}%`)}  ${item.track.title} \u2014 ${chalk.dim(item.track.artist)}`,
            );
          }
        }

        if (result.notFound.length > 0) {
          console.log();
          console.log(chalk.bold("Not found:"));
          for (const item of result.notFound) {
            console.log(
              `  ${chalk.red("x")}  ${item.track.title} \u2014 ${chalk.dim(item.track.artist)}`,
            );
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(chalk.red(`Match failed: ${message}`));
      }
    });
}
