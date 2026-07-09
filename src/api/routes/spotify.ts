import { Hono } from "hono";
import { loadConfig } from "../../config.js";
import { SpotifyService } from "../../services/spotify-service.js";

export const spotifyRoutes = new Hono();

/** Map Spotify playback errors to actionable responses. */
function playbackErrorResponse(err: unknown): { status: 400 | 403 | 409 | 500; error: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("NO_ACTIVE_DEVICE") || msg.includes("Device not found")) {
    return { status: 409, error: "No active Spotify device — open Spotify on any device, play/pause once, then try again" };
  }
  if (msg.includes("PREMIUM_REQUIRED")) {
    return { status: 403, error: "Spotify Premium is required for remote playback" };
  }
  if (msg.includes("Insufficient client scope") || msg.includes("insufficient scope")) {
    return { status: 403, error: "Re-connect Spotify in Settings — playback permissions were added and need a fresh login" };
  }
  return { status: 500, error: msg };
}

// POST /api/spotify/play { uri } — play a track on the active Spotify device
spotifyRoutes.post("/play", async (c) => {
  const body = await c.req.json<{ uri?: string }>().catch(() => ({} as { uri?: string }));
  if (!body.uri || !body.uri.startsWith("spotify:track:")) {
    return c.json({ error: "uri (spotify:track:...) is required" }, 400);
  }

  const spotify = new SpotifyService(loadConfig().spotify);
  if (!(await spotify.isAuthenticated())) {
    return c.json({ error: "Spotify not authenticated" }, 401);
  }

  try {
    await spotify.playTrack(body.uri);
    return c.json({ ok: true });
  } catch (err) {
    const { status, error } = playbackErrorResponse(err);
    return c.json({ error }, status);
  }
});

// POST /api/spotify/pause — pause the active device
spotifyRoutes.post("/pause", async (c) => {
  const spotify = new SpotifyService(loadConfig().spotify);
  if (!(await spotify.isAuthenticated())) {
    return c.json({ error: "Spotify not authenticated" }, 401);
  }

  try {
    await spotify.pausePlayback();
    return c.json({ ok: true });
  } catch (err) {
    const { status, error } = playbackErrorResponse(err);
    return c.json({ error }, status);
  }
});
