import { describe, it, expect, vi, beforeEach } from "vitest";
import { drizzle } from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";

import * as schema from "../../db/schema.js";

let testDb: ReturnType<typeof drizzle<typeof schema>>;

vi.mock("../../db/client.js", () => ({
  getDb: () => testDb,
}));

vi.mock("../../config.js", () => ({
  loadConfig: () => ({
    spotify: { clientId: "id", clientSecret: "secret", redirectUri: "" },
    lexicon: { url: "http://localhost:48624", downloadRoot: "/tmp" },
    soulseek: { slskdUrl: "http://localhost:5030", slskdApiKey: "k", searchDelayMs: 0, downloadDir: "/tmp" },
    matching: { autoAcceptThreshold: 0.9, reviewThreshold: 0.7 },
    download: { formats: ["mp3"], minBitrate: 320 },
    jobRunner: { pollIntervalMs: 1000 },
  }),
  saveConfig: vi.fn(),
}));

const mockIsAuthenticated = vi.fn().mockResolvedValue(true);
const mockPlayTrack = vi.fn().mockResolvedValue(undefined);
const mockPausePlayback = vi.fn().mockResolvedValue(undefined);
vi.mock("../../services/spotify-service.js", () => ({
  SpotifyService: vi.fn().mockImplementation(function () {
    return {
      isAuthenticated: mockIsAuthenticated,
      playTrack: mockPlayTrack,
      pausePlayback: mockPausePlayback,
    };
  }),
}));

import { createApp } from "../server.js";

describe("Spotify playback API", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsAuthenticated.mockResolvedValue(true);
    const sqlite = new Database(":memory:");
    testDb = drizzle(sqlite, { schema });
    app = createApp();
  });

  it("plays a track on the active device", async () => {
    const res = await app.request("/api/spotify/play", {
      method: "POST",
      body: JSON.stringify({ uri: "spotify:track:abc123" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(res.status).toBe(200);
    expect(mockPlayTrack).toHaveBeenCalledWith("spotify:track:abc123");
  });

  it("rejects missing or non-track uris", async () => {
    const res = await app.request("/api/spotify/play", {
      method: "POST",
      body: JSON.stringify({ uri: "spotify:album:xyz" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(400);
    expect(mockPlayTrack).not.toHaveBeenCalled();
  });

  it("maps NO_ACTIVE_DEVICE to an actionable 409", async () => {
    mockPlayTrack.mockRejectedValueOnce(
      new Error('Spotify API error: 404 Not Found — {"error":{"reason":"NO_ACTIVE_DEVICE"}}'),
    );
    const res = await app.request("/api/spotify/play", {
      method: "POST",
      body: JSON.stringify({ uri: "spotify:track:abc123" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("No active Spotify device");
  });

  it("maps insufficient scope to a re-login hint", async () => {
    mockPlayTrack.mockRejectedValueOnce(
      new Error('Spotify API error: 403 Forbidden — {"error":{"message":"Insufficient client scope"}}'),
    );
    const res = await app.request("/api/spotify/play", {
      method: "POST",
      body: JSON.stringify({ uri: "spotify:track:abc123" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain("Re-connect Spotify");
  });

  it("401s when not authenticated", async () => {
    mockIsAuthenticated.mockResolvedValue(false);
    const res = await app.request("/api/spotify/play", {
      method: "POST",
      body: JSON.stringify({ uri: "spotify:track:abc123" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(401);
  });

  it("pauses playback", async () => {
    const res = await app.request("/api/spotify/pause", { method: "POST" });
    expect(res.status).toBe(200);
    expect(mockPausePlayback).toHaveBeenCalled();
  });
});
