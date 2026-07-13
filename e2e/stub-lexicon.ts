/**
 * Minimal Lexicon API stub for the E2E suite. Serves the two seeded review
 * targets so the review queue's dead-target filter keeps them visible, and
 * answers instantly — without it, every /api/review call burns ~9s in
 * LexiconService retries against a dead port.
 */
import { createServer } from "node:http";
import { resolve } from "node:path";

const PORT = Number(process.env.STUB_LEXICON_PORT ?? 3106);
const wavPath = resolve("e2e/.tmp/files/playback-fixture.wav");

const tracks = [
  {
    id: "e2e-lex-confirm",
    title: "Confirm Me Song (Radio Edit)",
    artist: "DJ Alpha",
    albumTitle: "E2E Album",
    duration: 201,
    location: wavPath,
  },
  {
    id: "e2e-lex-reject",
    title: "Reject Me Song (Live)",
    artist: "DJ Beta",
    albumTitle: "E2E Album",
    duration: 201,
    location: wavPath,
  },
];

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  if (url.pathname === "/v1/tracks") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ tracks }));
    return;
  }

  if (url.pathname === "/v1/track") {
    const track = tracks.find((t) => t.id === url.searchParams.get("id"));
    if (!track) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ track }));
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: `stub-lexicon: no handler for ${url.pathname}` }));
}).listen(PORT, "127.0.0.1", () => {
  console.log(`[e2e] stub Lexicon listening on http://127.0.0.1:${PORT}`);
});
