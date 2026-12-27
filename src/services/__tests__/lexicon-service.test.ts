import { describe, it, expect, vi, beforeEach } from "vitest";
import { LexiconService } from "../lexicon-service.js";
import type { LexiconConfig } from "../../config.js";

// Mock withRetry to execute fn directly (no delays in tests)
vi.mock("../../utils/retry.js", () => ({
  withRetry: <T>(fn: () => Promise<T>) => fn(),
}));

const config: LexiconConfig = {
  url: "http://localhost:48624",
  downloadRoot: "/music",
};

function mockFetch(
  body: unknown,
  init: Partial<Response> = {},
): ReturnType<typeof vi.fn> {
  const response = {
    ok: true,
    status: 200,
    statusText: "OK",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers({ "content-type": "application/json" }),
    ...init,
  } as Response;
  const fn = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

function mockFetchError(status: number, statusText: string, body = "") {
  const response = {
    ok: false,
    status,
    statusText,
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(body),
    headers: new Headers(),
  } as unknown as Response;
  const fn = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("LexiconService", () => {
  let svc: LexiconService;

  beforeEach(() => {
    vi.restoreAllMocks();
    svc = new LexiconService(config);
  });

  // --- ping ---

  it("ping returns true when API responds", async () => {
    mockFetch([{ id: 1, title: "t", artist: "a", filePath: "/f" }]);
    expect(await svc.ping()).toBe(true);
  });

  it("ping returns false when fetch throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("connection refused")),
    );
    expect(await svc.ping()).toBe(false);
  });

  // --- getTracks ---

  it("getTracks normalizes numeric IDs to strings", async () => {
    mockFetch([
      { id: 42, title: "Song", artist: "Artist", filePath: "/song.mp3" },
    ]);
    const tracks = await svc.getTracks();
    expect(tracks).toHaveLength(1);
    expect(tracks[0].id).toBe("42");
    expect(tracks[0].title).toBe("Song");
  });

  it("getTracks unwraps { data: [...] } wrapper", async () => {
    mockFetch({
      data: [
        { id: "1", title: "A", artist: "B", filePath: "/a.mp3" },
      ],
    });
    const tracks = await svc.getTracks();
    expect(tracks).toHaveLength(1);
    expect(tracks[0].title).toBe("A");
  });

  it("getTracks unwraps { tracks: [...] } wrapper", async () => {
    mockFetch({
      tracks: [
        { id: "2", title: "C", artist: "D", file_path: "/c.flac" },
      ],
    });
    const tracks = await svc.getTracks();
    expect(tracks).toHaveLength(1);
    expect(tracks[0].filePath).toBe("/c.flac");
  });

  it("getTracks handles snake_case fields", async () => {
    mockFetch([
      {
        id: 5,
        title: "T",
        artist: "A",
        file_path: "/t.wav",
        duration_ms: 180000,
      },
    ]);
    const tracks = await svc.getTracks();
    expect(tracks[0].filePath).toBe("/t.wav");
    expect(tracks[0].durationMs).toBe(180000);
  });

  // --- searchTracks ---

  it("searchTracks filters client-side by artist and title", async () => {
    mockFetch([
      { id: 1, title: "Porcelain", artist: "Moby", filePath: "/a.mp3" },
      { id: 2, title: "Honey", artist: "Moby", filePath: "/b.mp3" },
      { id: 3, title: "Porcelain", artist: "Other", filePath: "/c.mp3" },
    ]);
    const tracks = await svc.searchTracks({ artist: "Moby", title: "Porcelain" });
    expect(tracks).toHaveLength(1);
    expect(tracks[0].id).toBe("1");
  });

  it("searchTracks with no params returns all tracks", async () => {
    mockFetch([
      { id: 1, title: "A", artist: "B", filePath: "/a.mp3" },
      { id: 2, title: "C", artist: "D", filePath: "/b.mp3" },
    ]);
    const tracks = await svc.searchTracks({});
    expect(tracks).toHaveLength(2);
  });

  // --- getTrack ---

  it("getTrack returns a track on 200", async () => {
    mockFetch({ id: "10", title: "X", artist: "Y", filePath: "/x.mp3" });
    const track = await svc.getTrack("10");
    expect(track).not.toBeNull();
    expect(track!.id).toBe("10");
  });

  it("getTrack returns null on 404", async () => {
    mockFetchError(404, "Not Found");
    const track = await svc.getTrack("999");
    expect(track).toBeNull();
  });

  // --- getTracks pagination ---

  it("getTracks paginates until a partial page", async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: i, title: `T${i}`, artist: "A", filePath: `/f${i}.mp3`,
    }));
    const page2 = [{ id: 2000, title: "Last", artist: "B", filePath: "/last.mp3" }];

    const fetchFn = vi.fn()
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve(page1),
        text: () => Promise.resolve(""),
        headers: new Headers({ "content-type": "application/json" }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: () => Promise.resolve(page2),
        text: () => Promise.resolve(""),
        headers: new Headers({ "content-type": "application/json" }),
      } as unknown as Response);
    vi.stubGlobal("fetch", fetchFn);

    const tracks = await svc.getTracks();
    expect(tracks).toHaveLength(1001);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  // --- getTracks duration conversion ---

  it("getTracks converts duration in seconds to milliseconds", async () => {
    mockFetch([{ id: 1, title: "T", artist: "A", location: "/t.mp3", duration: 245.5 }]);
    const tracks = await svc.getTracks();
    expect(tracks[0].durationMs).toBe(245500);
  });

  it("getTracks reads location field as filePath", async () => {
    mockFetch([{ id: 1, title: "T", artist: "A", location: "/music/track.flac" }]);
    const tracks = await svc.getTracks();
    expect(tracks[0].filePath).toBe("/music/track.flac");
  });

  it("getTracks reads albumTitle field as album", async () => {
    mockFetch([{ id: 1, title: "T", artist: "A", filePath: "/t.mp3", albumTitle: "My Album" }]);
    const tracks = await svc.getTracks();
    expect(tracks[0].album).toBe("My Album");
  });

  // --- error handling ---

  it("throws on non-2xx response", async () => {
    mockFetchError(500, "Internal Server Error", "oops");
    await expect(svc.getTracks()).rejects.toThrow(
      /Lexicon API error: 500/,
    );
  });

  it("throws on non-2xx for non-404 in getTrack", async () => {
    mockFetchError(500, "Internal Server Error", "fail");
    await expect(svc.getTrack("1")).rejects.toThrow(/500/);
  });

  // --- playlists (bg93) ---

  describe("getPlaylist", () => {
    it("returns null for Lexicon's 400 PlaylistNotExist", async () => {
      mockFetchError(400, "Bad Request", '{"message":"PlaylistNotExist","errorCode":101}');
      expect(await svc.getPlaylist("999999")).toBeNull();
    });

    it("still throws on other 400s", async () => {
      mockFetchError(400, "Bad Request", '{"message":"Invalid"}');
      await expect(svc.getPlaylist("1")).rejects.toThrow("400");
    });

    it("keeps type and parentId", async () => {
      mockFetch({ data: { playlist: { id: 171, name: "P", type: "2", parentId: 30, trackIds: [1, 2] } } });
      expect(await svc.getPlaylist("171")).toEqual({
        id: "171",
        name: "P",
        type: "2",
        parentId: "30",
        trackIds: ["1", "2"],
      });
    });
  });

  describe("getPlaylistTree", () => {
    it("flattens the tree with folder paths, leaving out ROOT", async () => {
      mockFetch({
        data: {
          playlists: [
            {
              id: 1, name: "ROOT", type: "1", parentId: null,
              playlists: [
                {
                  id: 30, name: "Spotify", type: "1", parentId: 1,
                  playlists: [{ id: 171, name: "DJP/Liked/2601-Back", type: "2", parentId: 30, playlists: [] }],
                },
                { id: 92, name: "Electronica", type: "3", parentId: 1 },
              ],
            },
          ],
        },
      });
      expect(await svc.getPlaylistTree()).toEqual([
        { id: "30", name: "Spotify", type: "1", parentId: "1", path: [] },
        { id: "171", name: "DJP/Liked/2601-Back", type: "2", parentId: "30", path: ["Spotify"] },
        { id: "92", name: "Electronica", type: "3", parentId: "1", path: [] },
      ]);
    });

    it("handles an empty tree", async () => {
      mockFetch({ data: { playlists: [] } });
      expect(await svc.getPlaylistTree()).toEqual([]);
    });
  });

  describe("createPlaylist", () => {
    it("without parentId only POSTs", async () => {
      const fetchFn = mockFetch({ data: { playlist: { id: 500, name: "New", type: "2", parentId: 1 } } });
      const p = await svc.createPlaylist("New");
      expect(p.id).toBe("500");
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({ name: "New" });
    });

    it("with parentId PATCHes the new playlist into the folder", async () => {
      const fetchFn = mockFetch({ data: { playlist: { id: 500, name: "New", type: "2", parentId: 1 } } });
      const p = await svc.createPlaylist("New", "30");
      expect(p.movedToParent).toBe(true);
      expect(p.parentId).toBe("30");
      const [url, init] = fetchFn.mock.calls[1];
      expect(url).toContain("/v1/playlist");
      expect(init.method).toBe("PATCH");
      expect(JSON.parse(init.body)).toEqual({ id: 500, parentId: 30 });
    });

    it("reports movedToParent=false when the move is refused", async () => {
      const ok = {
        ok: true, status: 200, statusText: "OK",
        json: () => Promise.resolve({ data: { playlist: { id: 500, name: "New", type: "2", parentId: 1 } } }),
        text: () => Promise.resolve(""), headers: new Headers(),
      } as unknown as Response;
      const bad = {
        ok: false, status: 400, statusText: "Bad Request",
        json: () => Promise.resolve({}), text: () => Promise.resolve("nope"), headers: new Headers(),
      } as unknown as Response;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok).mockResolvedValueOnce(bad));
      const p = await svc.createPlaylist("New", "30");
      expect(p.id).toBe("500");
      expect(p.movedToParent).toBe(false);
    });
  });
});
