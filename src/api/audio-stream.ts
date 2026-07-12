import { existsSync, statSync, createReadStream } from "node:fs";
import { extname } from "node:path";
import { Readable } from "node:stream";

const AUDIO_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".aiff": "audio/aiff",
};

/**
 * Stream a local audio file with Range support for seeking. Returns null when
 * the path is missing, not a known audio type, or not on disk — the caller
 * decides the error response. Paths must come from our own DB / the Lexicon
 * API, never from the request.
 */
export function streamAudioFile(filePath: string | null, rangeHeader: string | undefined): Response | null {
  const contentType = filePath ? AUDIO_TYPES[extname(filePath).toLowerCase()] : undefined;
  if (!filePath || !contentType || !existsSync(filePath)) {
    return null;
  }

  const size = statSync(filePath).size;

  if (rangeHeader) {
    const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    const start = m?.[1] ? parseInt(m[1], 10) : 0;
    const end = m?.[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
    const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
      },
    });
  }

  const stream = Readable.toWeb(createReadStream(filePath)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
    },
  });
}
