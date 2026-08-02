import { createWriteStream, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

/**
 * Rotate once the active log crosses this size (bg65). Matches
 * `scripts/health-check.ts`'s own 200MB warning threshold, so a healthy
 * rotation cadence keeps the active file from ever tripping that check.
 */
export const MAX_LOG_BYTES = 200 * 1024 * 1024;

let currentLevel: number = LEVELS.info;
let fileStream: ReturnType<typeof createWriteStream> | null = null;
let currentLogPath: string | null = null;
let currentLogBytes = 0;

/** Set the minimum log level */
export function setLogLevel(level: LogLevel): void {
  currentLevel = LEVELS[level];
}

/** Enable file logging (appends to the given path) */
export function setLogFile(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  currentLogPath = path;
  currentLogBytes = statSyncSize(path);
  fileStream = createWriteStream(path, { flags: "a" });
}

/** Close the log file stream */
export function closeLog(): void {
  fileStream?.end();
  fileStream = null;
  currentLogPath = null;
  currentLogBytes = 0;
}

function statSyncSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Single-generation rotation: current file → `.1` (overwriting any prior
 * `.1`), then a fresh file at the original path. Errors are swallowed and
 * logged to stderr only — a failed rotation must not take down logging.
 */
function rotateLogFile(): void {
  if (!currentLogPath) return;
  const path = currentLogPath;

  // Reset unconditionally, success or failure — otherwise a persistently
  // failing rename would retry (and re-log the failure) on every single
  // write while oversized, the exact repeated-log-line pattern bg65 exists
  // to prevent.
  currentLogBytes = 0;

  try {
    fileStream?.end();
    renameSync(path, `${path}.1`);
  } catch (err) {
    process.stderr.write(`Log rotation failed for ${path}: ${(err as Error).message}\n`);
    // Best-effort: keep appending to the (now oversized) original file —
    // renameSync failing means nothing moved, so "a" resumes it untouched.
  }
  fileStream = createWriteStream(path, { flags: "a" });
}

function write(level: LogLevel, context: string, message: string, data?: Record<string, unknown>): void {
  if (LEVELS[level] < currentLevel) return;

  const ts = new Date().toISOString();
  const prefix = `${ts} [${level.toUpperCase().padEnd(5)}] [${context}]`;
  const line = data
    ? `${prefix} ${message} ${JSON.stringify(data)}`
    : `${prefix} ${message}`;

  // Always write to stderr so it's visible in terminal
  process.stderr.write(line + "\n");

  if (fileStream) {
    const bytes = Buffer.byteLength(line) + 1;
    fileStream.write(line + "\n");
    currentLogBytes += bytes;
    if (currentLogBytes >= MAX_LOG_BYTES) {
      rotateLogFile();
    }
  }
}

/** Create a scoped logger for a specific context (e.g. service name) */
export function createLogger(context: string) {
  return {
    debug: (msg: string, data?: Record<string, unknown>) => write("debug", context, msg, data),
    info: (msg: string, data?: Record<string, unknown>) => write("info", context, msg, data),
    warn: (msg: string, data?: Record<string, unknown>) => write("warn", context, msg, data),
    error: (msg: string, data?: Record<string, unknown>) => write("error", context, msg, data),
  };
}
