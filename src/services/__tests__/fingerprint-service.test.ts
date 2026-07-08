import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock fpcalc execution — the callback-style execFile is promisified by the
// service, so the mock must honour util.promisify.custom-compatible shape:
// vi.mock with a plain fn works because promisify wraps the mocked callback API.
const mockExecFile = vi.fn();
vi.mock("node:child_process", () => ({
  execFile: (...args: any[]) => {
    const cb = args[args.length - 1];
    mockExecFile(...args.slice(0, -1))
      .then((result: any) => cb(null, result))
      .catch((err: any) => cb(err));
  },
}));

import { FingerprintService } from "../fingerprint-service.js";

const CONFIG = { enabled: true, acoustidApiKey: "test-key", fpcalcPath: "fpcalc" };

const FP_OUTPUT = { stdout: JSON.stringify({ fingerprint: "AQAA_test", duration: 200.5 }) };

function mockFetchSequence(responses: Array<{ ok?: boolean; json: unknown }>) {
  const fn = vi.fn();
  for (const r of responses) {
    fn.mockResolvedValueOnce({ ok: r.ok ?? true, status: 200, json: async () => r.json });
  }
  vi.stubGlobal("fetch", fn);
  return fn;
}

const EXPECTED = {
  title: "One More Time",
  artist: "Daft Punk",
  durationMs: 200_000,
  isrc: "GBDUW0000059",
};

describe("FingerprintService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockResolvedValue(FP_OUTPUT);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is not configured without enabled flag or API key", async () => {
    expect(new FingerprintService({ enabled: false, acoustidApiKey: "k", fpcalcPath: "" }).isConfigured).toBe(false);
    expect(new FingerprintService({ enabled: true, acoustidApiKey: "", fpcalcPath: "" }).isConfigured).toBe(false);

    const svc = new FingerprintService({ enabled: false, acoustidApiKey: "", fpcalcPath: "" });
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("unavailable");
  });

  it("degrades to unavailable when fpcalc is missing", async () => {
    mockExecFile.mockRejectedValue(Object.assign(new Error("spawn fpcalc ENOENT"), { code: "ENOENT" }));
    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("unavailable");
  });

  it("confirms via ISRC when MusicBrainz reports the expected ISRC", async () => {
    mockFetchSequence([
      {
        json: {
          status: "ok",
          results: [
            {
              score: 0.95,
              recordings: [{ id: "mbid-1", title: "One More Time", artists: [{ name: "Daft Punk" }] }],
            },
          ],
        },
      },
      { json: { isrcs: ["GBDUW0000059"] } },
    ]);

    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("confirmed");
    expect(verdict.via).toBe("isrc");
    expect(verdict.recording?.id).toBe("mbid-1");
  });

  it("confirms via strings when ISRC is absent but the recording matches", async () => {
    mockFetchSequence([
      {
        json: {
          status: "ok",
          results: [
            {
              score: 0.92,
              recordings: [{ id: "mbid-1", title: "One More Time", artists: [{ name: "Daft Punk" }] }],
            },
          ],
        },
      },
      { json: { isrcs: [] } }, // MB has no ISRC for it
    ]);

    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("confirmed");
    expect(verdict.via).toBe("strings");
  });

  it("contradicts when the audio confidently identifies a different recording", async () => {
    mockFetchSequence([
      {
        json: {
          status: "ok",
          results: [
            {
              score: 0.97,
              recordings: [{ id: "mbid-x", title: "Never Gonna Give You Up", artists: [{ name: "Rick Astley" }] }],
            },
          ],
        },
      },
      { json: { isrcs: ["USRC17607839"] } },
    ]);

    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("contradicted");
    expect(verdict.recording?.title).toBe("Never Gonna Give You Up");
    expect(verdict.detail).toContain("Rick Astley");
  });

  it("is inconclusive when AcoustID has no confident results", async () => {
    mockFetchSequence([{ json: { status: "ok", results: [{ score: 0.3, recordings: [] }] } }]);

    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    expect(verdict.status).toBe("inconclusive");
  });

  it("is unavailable (not contradicted) when the AcoustID request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

    const svc = new FingerprintService(CONFIG);
    const verdict = await svc.verify("/tmp/f.flac", EXPECTED);
    // Lookup failure yields no results — inconclusive, never a contradiction
    expect(["inconclusive", "unavailable"]).toContain(verdict.status);
    expect(verdict.status).not.toBe("contradicted");
  });
});
