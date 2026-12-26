/**
 * Repair service — finds Spotify versions of local-file tracks.
 *
 * Three separate steps, so nothing is written or deleted by accident:
 *  1. planRepair            searches only, writes nothing
 *  2. createRepairedPlaylist adds a new "<name>-repaired" playlist
 *  3. replaceWithRepaired    deletes the original; only on explicit request,
 *                            because Spotify's API can't add local files back
 */
import type { Track } from "../db/schema.js";
import type { SpotifyApiClient } from "./spotify-api-client.js";
import type { PlaylistService } from "./playlist-service.js";
import type { RepairCache } from "./repair-cache.js";
import {
  compareRepairCandidates,
  pickRepairCandidate,
  repairQuery,
  repairReadings,
  type RepairCandidate,
} from "../matching/repair-match.js";

const SEARCH_LIMIT = 10;
const SAVE_EVERY = 50;

export interface RepairTrackRef {
  id: string;
  title: string;
  artist: string;
}

export interface RepairReplacedTrack {
  original: RepairTrackRef;
  replacement: { spotifyUri: string; title: string; artist: string; spotifyId: string };
  /** Seconds longer (+) or shorter (-) than the original; null when unknown. */
  durationDiff: number | null;
}

export interface RepairReviewTrack extends RepairReplacedTrack {
  reasons: string[];
}

export interface RepairPlan {
  playlistId: string;
  replaced: RepairReplacedTrack[];
  review: RepairReviewTrack[];
  notFound: RepairTrackRef[];
  /** Searches that errored. Not the same as "not found": run it again. */
  failed: Array<RepairTrackRef & { error: string }>;
  kept: number;
  total: number;
  /** Playlist order. `reviewId` marks entries added only when accepted. */
  entries: Array<{ uri: string; reviewId?: string }>;
}

export interface RepairedPlaylist {
  spotifyId: string;
  name: string;
  added: number;
  /** Tracks of the original that are not in the repaired playlist. */
  missing: number;
}

export function isBrokenTrack(track: Pick<Track, "isLocal" | "spotifyUri">): boolean {
  return track.isLocal === 1 || (track.spotifyUri?.startsWith("spotify:local:") ?? false);
}

async function findReplacement(
  track: Track,
  spotify: Pick<SpotifyApiClient, "searchTracks">,
  cache: RepairCache,
): Promise<RepairCandidate | null> {
  let best: RepairCandidate | null = null;
  for (const reading of repairReadings({ ...track, album: track.album ?? undefined, isrc: undefined })) {
    const query = repairQuery(reading);
    let results = cache.get(query);
    if (!results) {
      results = await spotify.searchTracks(query, SEARCH_LIMIT);
      cache.set(query, results);
    }
    const found = pickRepairCandidate(reading, results);
    if (found?.verdict === "match") return found;
    if (found && (!best || compareRepairCandidates(found, best) < 0)) best = found;
  }
  return best;
}

/** Search for replacements. Reads only: nothing changes on Spotify or in the DB. */
export async function planRepair(
  playlistId: string,
  playlistService: PlaylistService,
  spotify: Pick<SpotifyApiClient, "searchTracks">,
  cache: RepairCache,
): Promise<RepairPlan> {
  const playlist = playlistService.getPlaylist(playlistId);
  if (!playlist) throw new Error(`Playlist not found: ${playlistId}`);

  const tracks = playlistService.getPlaylistTracks(playlist.id);
  const plan: RepairPlan = {
    playlistId: playlist.id,
    replaced: [], review: [], notFound: [], failed: [],
    kept: 0, total: tracks.length, entries: [],
  };

  try {
    for (const [i, track] of tracks.entries()) {
      if (!isBrokenTrack(track)) {
        plan.kept++;
        if (track.spotifyUri) plan.entries.push({ uri: track.spotifyUri });
        continue;
      }

      const original = { id: track.id, title: track.title, artist: track.artist };
      let found: RepairCandidate | null;
      try {
        found = await findReplacement(track, spotify, cache);
      } catch (err) {
        plan.failed.push({ ...original, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (!found) {
        plan.notFound.push(original);
        continue;
      }

      const row: RepairReplacedTrack = {
        original,
        replacement: {
          spotifyUri: found.track.uri,
          title: found.track.title,
          artist: found.track.artist,
          spotifyId: found.track.id,
        },
        durationDiff: found.durationDiffMs === null ? null : Math.round(found.durationDiffMs / 1000),
      };
      if (found.verdict === "match") {
        plan.replaced.push(row);
        plan.entries.push({ uri: found.track.uri });
      } else {
        plan.review.push({ ...row, reasons: found.reasons });
        plan.entries.push({ uri: found.track.uri, reviewId: track.id });
      }
      if (i % SAVE_EVERY === SAVE_EVERY - 1) cache.save();
    }
  } finally {
    cache.save();
  }
  return plan;
}

/**
 * Create "<name>-repaired" on Spotify from a plan. The original is untouched.
 * Doubtful tracks go in only when their original track id is in `acceptReview`.
 */
export async function createRepairedPlaylist(
  plan: RepairPlan,
  playlistService: PlaylistService,
  spotify: Pick<SpotifyApiClient, "createPlaylist" | "addTracksToPlaylist">,
  acceptReview: Iterable<string> = [],
): Promise<RepairedPlaylist> {
  const playlist = playlistService.getPlaylist(plan.playlistId);
  if (!playlist) throw new Error(`Playlist not found: ${plan.playlistId}`);
  if (plan.failed.length > 0) {
    throw new Error(`${plan.failed.length} searches failed. Run the repair again before creating the playlist.`);
  }

  const accepted = new Set(acceptReview);
  const used = plan.entries.filter((e) => !e.reviewId || accepted.has(e.reviewId));
  const uris = [...new Set(used.map((e) => e.uri))].filter((u) => !u.startsWith("spotify:local:"));
  if (uris.length === 0) throw new Error("Nothing to add: no track has a Spotify version.");

  const name = `${playlist.name}-repaired`;
  const created = await spotify.createPlaylist(name, `Repaired version of ${playlist.name}`);
  await spotify.addTracksToPlaylist(created.id, uris);

  return { spotifyId: created.id, name, added: uris.length, missing: plan.total - used.length };
}

/**
 * Put the repaired playlist in the original's place and delete the original on
 * Spotify. The delete comes last, after everything that can fail, so an error
 * leaves both playlists on Spotify.
 */
export async function replaceWithRepaired(
  originalPlaylistId: string,
  repairedSpotifyId: string,
  playlistService: PlaylistService,
  spotify: Pick<SpotifyApiClient, "getPlaylistTracks" | "getPlaylistDetails" | "renamePlaylist" | "deletePlaylist">,
): Promise<void> {
  const playlist = playlistService.getPlaylist(originalPlaylistId);
  if (!playlist) throw new Error(`Playlist not found: ${originalPlaylistId}`);
  if (!playlist.spotifyId) throw new Error("Original playlist has no Spotify ID");
  if (playlist.spotifyId === repairedSpotifyId) throw new Error("The repaired playlist is the original");

  const originalSpotifyId = playlist.spotifyId;
  const details = await spotify.getPlaylistDetails(repairedSpotifyId);
  if (details.name !== `${playlist.name}-repaired`) {
    throw new Error(`"${details.name}" is not the repaired version of "${playlist.name}". Original kept.`);
  }
  const apiTracks = await spotify.getPlaylistTracks(repairedSpotifyId);
  if (apiTracks.length === 0) throw new Error("The repaired playlist is empty. Original kept.");

  await spotify.renamePlaylist(repairedSpotifyId, playlist.name);
  playlistService.relinkToSpotify(playlist.id, repairedSpotifyId);
  playlistService.syncPlaylistTracksFromApi(repairedSpotifyId, apiTracks);
  await spotify.deletePlaylist(originalSpotifyId);
}
