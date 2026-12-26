/**
 * Seeds e2e/.tmp with everything the E2E suite needs:
 *  - config.json pointing every external service at dead localhost ports so
 *    the API can never touch the real Spotify/Lexicon/slskd
 *  - a fresh SQLite DB (migrations run by getDb) with deterministic ids
 *  - a small generated WAV file so local playback really plays in the browser
 *
 * Run via Playwright globalSetup; safe to run by hand: pnpm exec tsx e2e/seed.ts
 */
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";

const TMP = resolve("e2e/.tmp");

rmSync(TMP, { recursive: true, force: true });
mkdirSync(join(TMP, "config"), { recursive: true });
mkdirSync(join(TMP, "files"), { recursive: true });

// --- Config: all external services point at dead ports (connection refused) ---
writeFileSync(
  join(TMP, "config", "config.json"),
  JSON.stringify(
    {
      spotify: { clientId: "", clientSecret: "", redirectUri: "http://127.0.0.1:1/cb" },
      lexicon: { url: "http://127.0.0.1:3106", downloadRoot: join(TMP, "files") }, // e2e/stub-lexicon.ts
      soulseek: { slskdUrl: "http://127.0.0.1:1", slskdApiKey: "e2e", downloadDir: join(TMP, "files") },
      logging: { level: "error", file: false },
    },
    null,
    2,
  ),
);

// --- Audio fixture: 2s of 440Hz sine, 16-bit PCM mono 8kHz WAV ---
function makeWav(seconds: number, sampleRate = 8000): Buffer {
  const numSamples = seconds * sampleRate;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}
// 30s so the file cannot finish (and clear the player) mid-test
const wavPath = join(TMP, "files", "playback-fixture.wav");
writeFileSync(wavPath, makeWav(30));

// --- Database ---
process.env.CRATE_SYNC_DB = join(TMP, "e2e.db");
const { getDb } = await import("../src/db/client.js");
const schema = await import("../src/db/schema.js");

const db = getDb();
const now = Date.now();

db.insert(schema.playlists)
  .values({
    id: "e2e-playlist-1",
    spotifyId: "e2e-sp-playlist-1",
    name: "E2E Crate",
    isOwned: 1,
    source: "spotify",
  })
  .run();

const trackRows = [
  { id: "e2e-track-confirm", title: "Confirm Me Song", artist: "DJ Alpha" },
  { id: "e2e-track-reject", title: "Reject Me Song", artist: "DJ Beta" },
  { id: "e2e-track-playback", title: "Playback Song", artist: "DJ Gamma" },
  { id: "e2e-track-plain", title: "Plain Filter Song", artist: "DJ Delta" },
];

trackRows.forEach((t, i) => {
  db.insert(schema.tracks)
    .values({
      id: t.id,
      spotifyId: `e2e-sp-${t.id}`,
      title: t.title,
      artist: t.artist,
      album: "E2E Album",
      durationMs: 200000 + i * 1000,
      spotifyUri: `spotify:track:e2e${i}`,
    })
    .run();
  db.insert(schema.playlistTracks)
    .values({ id: `e2e-pt-${i}`, playlistId: "e2e-playlist-1", trackId: t.id, position: i })
    .run();
});

// Two pending Lexicon proposals for the confirm/reject tests
for (const [suffix, trackId] of [
  ["confirm", "e2e-track-confirm"],
  ["reject", "e2e-track-reject"],
] as const) {
  db.insert(schema.matches)
    .values({
      id: `e2e-match-${suffix}`,
      sourceType: "spotify",
      sourceId: trackId,
      targetType: "lexicon",
      targetId: `e2e-lex-${suffix}`,
      score: 0.8,
      confidence: "review",
      method: "fuzzy",
      status: "pending",
      targetMeta: JSON.stringify({
        title: suffix === "confirm" ? "Confirm Me Song (Radio Edit)" : "Reject Me Song (Live)",
        artist: suffix === "confirm" ? "DJ Alpha" : "DJ Beta",
        album: "E2E Album",
        durationMs: 201000,
      }),
      parkedAt: now,
    })
    .run();
}

// Placed-file verification whose targetMeta carries a real playable WAV —
// exercises the local player without needing a live Lexicon
db.insert(schema.matches)
  .values({
    id: "e2e-match-playback",
    sourceType: "spotify",
    sourceId: "e2e-track-playback",
    targetType: "soulseek",
    targetId: "e2e-user:playback-fixture.wav",
    score: 0.9,
    confidence: "review",
    method: "placed",
    status: "pending",
    targetMeta: JSON.stringify({
      title: "Playback Song",
      artist: "DJ Gamma",
      durationMs: 2000,
      filePath: wavPath,
    }),
    parkedAt: now,
  })
  .run();

// A download whose playlist folder is gone, held by the last sweep (bg91)
const heldPath = join(TMP, "files", "Gone Crate", "DJ Epsilon - Held Song.flac");
db.insert(schema.playlists).values({ id: "e2e-playlist-held", name: "Gone Crate", source: "file" }).run();
db.insert(schema.tracks)
  .values({ id: "e2e-track-held", title: "Held Song", artist: "DJ Epsilon", durationMs: 200000 })
  .run();
db.insert(schema.downloads)
  .values({ id: "e2e-dl-held", trackId: "e2e-track-held", playlistId: "e2e-playlist-held", status: "done", filePath: heldPath })
  .run();
db.insert(schema.jobs)
  .values({
    type: "wishlist_run",
    status: "done",
    completedAt: now,
    result: JSON.stringify({
      reconcileHeld: [
        { playlistId: "e2e-playlist-held", playlistName: "Gone Crate", overCap: 0, storageUnavailable: 1, samplePath: heldPath },
      ],
      reconcileNeedsReview: 2,
    }),
  })
  .run();

console.log(`[e2e] seeded ${TMP}`);
