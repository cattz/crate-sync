/**
 * playlist_tracks.added_at holds the date a song was added on Spotify, not
 * the time crate-sync synced it (2fnb).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "../../db/schema.js";
import { PlaylistService } from "../playlist-service.js";
import { SpotifyApiClient } from "../spotify-api-client.js";
import type { SpotifyTrack } from "../../types/spotify.js";

const D2024 = Date.parse("2024-05-01T10:00:00Z");
const D2025 = Date.parse("2025-06-02T11:00:00Z");

function track(id: string, addedAt?: number | null, extra: Partial<SpotifyTrack> = {}): SpotifyTrack {
  return {
    id, title: id, artist: "A", artists: ["A"], album: "", durationMs: 1000,
    uri: `spotify:track:${id}`, addedAt, ...extra,
  };
}

describe("Spotify added date in playlist_tracks (2fnb)", () => {
  let sqlite: InstanceType<typeof Database>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let svc: PlaylistService;

  beforeEach(() => {
    sqlite = new Database(":memory:");
    db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: "src/db/migrations" });
    svc = PlaylistService.fromDb(db as never);
    db.insert(schema.playlists).values({ id: "pl", spotifyId: "sp", name: "DJP/Jazz" }).run();
  });

  afterEach(() => sqlite.close());

  function dates(): Record<string, number | null> {
    const rows = sqlite
      .prepare("select t.title, pt.added_at from playlist_tracks pt join tracks t on t.id = pt.track_id")
      .all() as Array<{ title: string; added_at: number | null }>;
    return Object.fromEntries(rows.map((r) => [r.title, r.added_at]));
  }

  it("stores the date on a new row", () => {
    svc.syncPlaylistTracksFromApi("sp", [track("a", D2024), track("b", D2025)]);
    expect(dates()).toEqual({ a: D2024, b: D2025 });
  });

  it("corrects a row that holds the sync time", () => {
    svc.syncPlaylistTracksFromApi("sp", [track("a")]);
    expect(dates().a).toBeGreaterThan(D2025);
    svc.syncPlaylistTracksFromApi("sp", [track("a", D2024)]);
    expect(dates()).toEqual({ a: D2024 });
  });

  it("stores null when Spotify has no date, also over a sync time", () => {
    svc.syncPlaylistTracksFromApi("sp", [track("a")]);
    svc.syncPlaylistTracksFromApi("sp", [track("a", null), track("b", null)]);
    expect(dates()).toEqual({ a: null, b: null });
  });

  it("stores the date of a local file", () => {
    svc.syncPlaylistTracksFromApi("sp", [
      track("spotify:local:x", D2024, { uri: "spotify:local:x", isLocal: true }),
    ]);
    expect(dates()).toEqual({ "spotify:local:x": D2024 });
  });

  it("keeps the earliest date of a song listed twice", () => {
    svc.syncPlaylistTracksFromApi("sp", [track("a", D2025), track("a", D2024), track("a", null)]);
    expect(dates()).toEqual({ a: D2024 });
  });

  it("rewriting the list keeps the dates of the songs that stay", () => {
    svc.syncPlaylistTracksFromApi("sp", [track("a", D2024), track("b", D2025)]);
    const ids = svc.getPlaylistTracks("pl").map((t) => t.id);
    const other = db.insert(schema.tracks).values({ title: "c", artist: "A", durationMs: 1 }).returning().get();
    svc.setPlaylistTracks("pl", [ids[1], other.id]);
    expect(dates()).toEqual({ b: D2025, c: null });
  });
});

describe("SpotifyApiClient.getPlaylistTracks added date (2fnb)", () => {
  it("reads added_at; missing, invalid or 1970 means unknown", async () => {
    const client = Object.create(SpotifyApiClient.prototype) as SpotifyApiClient;
    const item = (id: string, added_at?: string | null) => ({ added_at, track: { id, name: id, uri: `spotify:track:${id}` } });
    (client as unknown as { fetchApi: unknown }).fetchApi = vi.fn().mockResolvedValue({
      items: [
        item("a", "2024-05-01T10:00:00Z"),
        item("b", null),
        item("c"),
        item("d", "1970-01-01T00:00:00Z"),
        item("e", "nonsense"),
      ],
      next: null,
    });
    const tracks = await client.getPlaylistTracks("sp");
    expect(tracks.map((t) => t.addedAt)).toEqual([D2024, null, null, null, null]);
  });
});
