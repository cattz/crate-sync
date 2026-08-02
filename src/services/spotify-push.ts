import type { SpotifyService } from "./spotify-service.js";
import type { PlaylistService } from "./playlist-service.js";
import type { TrackInfo } from "../types/common.js";
import type { SpotifyTrack } from "../types/spotify.js";
import { createMatcher } from "../matching/index.js";

export interface PushOptions {
  dryRun?: boolean;
  includeDescription?: boolean;
  /** Skip confirmation for large removals. */
  confirmed?: boolean;
  /**
   * Confidence threshold for accepting a Spotify search result when matching
   * tracks for a playlist that has no Spotify ID yet (default 0.9).
   */
  autoAcceptThreshold?: number;
  /** Paired with autoAcceptThreshold — shapes the matcher's confidence bands (default 0.7). */
  reviewThreshold?: number;
}

export interface PushSummary {
  playlistId: string;
  playlistName: string;
  renamed: { from: string; to: string } | null;
  descriptionUpdated: boolean;
  tracksAdded: number;
  tracksRemoved: number;
  dryRun: boolean;
  /** Set when push requires confirmation before proceeding. */
  requiresConfirmation?: boolean;
  confirmationMessage?: string;
  /** True when this push created a brand-new Spotify playlist. */
  created?: boolean;
  /** Local tracks that couldn't be matched on Spotify and were skipped. */
  unmatched?: Array<{ title: string; artist: string }>;
}

/** Spotify rejects "/" in playlist names. */
function sanitizePlaylistName(name: string): string {
  return name.replace(/\//g, "-");
}

/**
 * Search Spotify for a single local track and return a high-confidence
 * match, or null if nothing qualifies. Never throws — a failed search is
 * treated the same as "not found" so one bad track doesn't abort the push.
 */
async function findSpotifyMatch(
  track: { title: string; artist: string; album?: string | null; durationMs?: number; isrc?: string | null },
  spotifyService: SpotifyService,
  autoAcceptThreshold: number,
  reviewThreshold: number,
): Promise<SpotifyTrack | null> {
  if (!track.title?.trim() || !track.artist?.trim()) return null;

  let candidates: SpotifyTrack[];
  try {
    candidates = await spotifyService.searchTracks(`${track.title} ${track.artist}`, 5);
  } catch {
    return null;
  }
  if (candidates.length === 0) return null;

  const source: TrackInfo = {
    title: track.title,
    artist: track.artist,
    album: track.album ?? undefined,
    durationMs: track.durationMs,
    isrc: track.isrc ?? undefined,
  };

  const matcher = createMatcher({ autoAcceptThreshold, reviewThreshold }, "lexicon");
  const [best] = matcher.match(source, candidates);
  return best && best.confidence === "high" ? (best.candidate as SpotifyTrack) : null;
}

/**
 * Match every track in a local-only playlist against Spotify search and,
 * unless dryRun, link the ones that qualify. Tracks that already carry a
 * usable spotifyUri are left alone — the diff step below picks them up.
 */
async function matchLocalPlaylistToSpotify(
  playlistId: string,
  spotifyService: SpotifyService,
  playlistService: PlaylistService,
  options: { dryRun: boolean; autoAcceptThreshold: number; reviewThreshold: number },
): Promise<{ matched: number; unmatched: Array<{ title: string; artist: string }> }> {
  const tracks = playlistService.getPlaylistTracks(playlistId);
  const unresolved = tracks.filter(
    (t) => !t.spotifyUri || t.spotifyUri.startsWith("spotify:local:"),
  );

  let matched = 0;
  const unmatched: Array<{ title: string; artist: string }> = [];

  for (const track of unresolved) {
    const match = await findSpotifyMatch(
      track,
      spotifyService,
      options.autoAcceptThreshold,
      options.reviewThreshold,
    );
    if (match) {
      matched++;
      if (!options.dryRun) {
        playlistService.attachSpotifyMatch(playlistId, track.id, track.position, match);
      }
    } else {
      unmatched.push({ title: track.title, artist: track.artist });
    }
  }

  return { matched, unmatched };
}

export async function pushPlaylist(
  playlistId: string,
  spotifyService: SpotifyService,
  playlistService: PlaylistService,
  options?: PushOptions,
): Promise<PushSummary> {
  const dryRun = options?.dryRun ?? false;
  const includeDescription = options?.includeDescription ?? true;
  const autoAcceptThreshold = options?.autoAcceptThreshold ?? 0.9;
  const reviewThreshold = options?.reviewThreshold ?? 0.7;

  const playlist = playlistService.getPlaylist(playlistId);
  if (!playlist) {
    throw new Error(`Playlist not found: ${playlistId}`);
  }

  const creatingNewSpotifyPlaylist = !playlist.spotifyId;
  let unmatched: Array<{ title: string; artist: string }> | undefined;

  if (!creatingNewSpotifyPlaylist) {
    // Safety: never push an already-linked playlist that has only local/broken tracks
    const tracks = playlistService.getPlaylistTracks(playlistId);
    const hasRealTracks = tracks.some(t => t.spotifyUri && !t.spotifyUri.startsWith("spotify:local:"));
    if (!hasRealTracks && tracks.length > 0) {
      throw new Error(
        `Safety: playlist "${playlist.name}" contains only local/broken tracks. ` +
        `Repair the playlist first, then push.`
      );
    }
  } else {
    // First push of a local/file playlist: match unresolved tracks against
    // Spotify search, then create the playlist. A dry run only previews —
    // it never writes to the DB or creates anything on Spotify.
    const tracks = playlistService.getPlaylistTracks(playlistId);
    if (tracks.length === 0) {
      throw new Error(`Safety: playlist "${playlist.name}" has no tracks to push.`);
    }

    const { matched, unmatched: skipped } = await matchLocalPlaylistToSpotify(
      playlistId,
      spotifyService,
      playlistService,
      { dryRun, autoAcceptThreshold, reviewThreshold },
    );
    unmatched = skipped;

    const alreadyLinked = tracks.filter(
      (t) => t.spotifyUri && !t.spotifyUri.startsWith("spotify:local:"),
    ).length;

    if (matched + alreadyLinked === 0) {
      throw new Error(
        `Safety: none of the tracks in "${playlist.name}" could be matched on Spotify. Nothing to push.`
      );
    }

    if (dryRun) {
      return {
        playlistId: playlist.id,
        playlistName: playlist.name,
        renamed: null,
        descriptionUpdated: false,
        tracksAdded: matched + alreadyLinked,
        tracksRemoved: 0,
        dryRun: true,
        created: true,
        unmatched,
      };
    }

    const composedDescription = includeDescription ? playlistService.composeDescription(playlistId) : undefined;
    const createdPlaylist = await spotifyService.createPlaylist(
      sanitizePlaylistName(playlist.name),
      composedDescription,
    );
    playlistService.linkToSpotify(playlist.id, createdPlaylist.id, createdPlaylist.snapshotId);
    playlist.spotifyId = createdPlaylist.id;
  }

  const spotifyId = playlist.spotifyId!;
  const targetName = sanitizePlaylistName(playlist.name);

  // Fetch current Spotify state
  const [spotifyDetails, spotifyTracks] = await Promise.all([
    spotifyService.getPlaylistDetails(spotifyId),
    spotifyService.getPlaylistTracks(spotifyId),
  ]);

  // Detect rename (compared against the sanitized target — Spotify never has the raw name)
  const nameChanged = spotifyDetails.name !== targetName;

  // Detect description change
  let descriptionChanged = false;
  let composedDescription = "";
  if (includeDescription) {
    composedDescription = playlistService.composeDescription(playlistId);
    descriptionChanged = spotifyDetails.description !== composedDescription;
  }

  // Detect track diff
  const diff = playlistService.getPlaylistDiff(playlistId, spotifyTracks);

  // Execute changes (skip if dry run)
  if (!dryRun) {
    if (nameChanged) {
      await spotifyService.renamePlaylist(spotifyId, targetName);
    }
    if (descriptionChanged) {
      await spotifyService.updatePlaylistDescription(spotifyId, composedDescription);
    }
    if (diff.toRemove.length > 0) {
      // Safety: refuse to remove all tracks — likely a sync/DB mismatch
      const spotifyTrackCount = spotifyDetails.tracks?.total ?? 0;
      if (diff.toRemove.length >= spotifyTrackCount && spotifyTrackCount > 0 && diff.toAdd.length === 0) {
        throw new Error(
          `Safety: push would remove all ${diff.toRemove.length} tracks from Spotify with nothing to add. ` +
          `This usually means the local DB is out of sync. Run "Pull from Spotify" first.`
        );
      }

      // Safety: require confirmation when removing more than 3 tracks
      if (diff.toRemove.length > 3 && !options?.confirmed) {
        return {
          playlistId: playlist.id,
          playlistName: playlist.name,
          renamed: nameChanged ? { from: spotifyDetails.name, to: targetName } : null,
          descriptionUpdated: false,
          tracksAdded: diff.toAdd.length,
          tracksRemoved: diff.toRemove.length,
          dryRun: false,
          requiresConfirmation: true,
          confirmationMessage: `This push will remove ${diff.toRemove.length} tracks from "${playlist.name}" on Spotify. Confirm?`,
        };
      }

      await spotifyService.removeTracksFromPlaylist(spotifyId, diff.toRemove);
    }
    if (diff.toAdd.length > 0) {
      await spotifyService.addTracksToPlaylist(spotifyId, diff.toAdd);
    }
  }

  return {
    playlistId: playlist.id,
    playlistName: playlist.name,
    renamed: nameChanged ? { from: spotifyDetails.name, to: targetName } : null,
    descriptionUpdated: descriptionChanged && !dryRun,
    tracksAdded: diff.toAdd.length,
    tracksRemoved: diff.toRemove.length,
    dryRun,
    created: creatingNewSpotifyPlaylist || undefined,
    unmatched,
  };
}
