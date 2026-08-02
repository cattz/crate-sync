import { eq } from "drizzle-orm";
import type { Config } from "../../config.js";
import type { Job } from "../../db/schema.js";
import { getDb } from "../../db/client.js";
import * as schema from "../../db/schema.js";
import { SpotifyService } from "../../services/spotify-service.js";
import { PlaylistService } from "../../services/playlist-service.js";
import { completeJob, createJob } from "../runner.js";

interface SpotifySyncPayload {
  playlistId: string;
}

/**
 * Fetch playlist from Spotify API, upsert tracks to DB, then create a match job.
 */
export async function handleSpotifySync(job: Job, config: Config): Promise<void> {
  const payload: SpotifySyncPayload = JSON.parse(job.payload ?? "{}");
  const db = getDb();

  const playlist = await db.query.playlists.findFirst({
    where: eq(schema.playlists.id, payload.playlistId),
  });

  if (!playlist) {
    throw new Error(`Playlist not found: ${payload.playlistId}`);
  }

  // If the playlist has a Spotify ID, refresh from Spotify
  if (playlist.spotifyId) {
    const spotify = new SpotifyService(config.spotify);
    const playlistService = PlaylistService.fromDb(db);
    try {
      const apiTracks = await spotify.getPlaylistTracks(playlist.spotifyId);
      playlistService.syncPlaylistTracksFromApi(playlist.spotifyId, apiTracks);
      playlistService.recordSyncResult(playlist.id, null);
    } catch (err) {
      // Record the failure (bg69) before re-throwing — the job itself still
      // fails/retries as before, this just makes the failure visible on the
      // playlist row too, not just in job history that eventually purges.
      playlistService.recordSyncResult(playlist.id, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  const playlistName = playlist.name;

  // Create a match job for this playlist
  createJob({
    type: "lexicon_match",
    status: "queued",
    priority: 5,
    payload: JSON.stringify({ playlistId: payload.playlistId, playlistName }),
    parentJobId: job.id,
  });

  completeJob(job.id, { playlistId: payload.playlistId, playlistName });
}
