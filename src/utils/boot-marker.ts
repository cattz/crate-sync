import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const BOOT_MARKER_PATH = "./data/server-boot.json";

/**
 * Records when the long-running server process last booted. `tsx` runs
 * without hot-reload, so a process keeps whatever schema/code it loaded at
 * startup — if a migration lands on the DB after that (via a different
 * process), the running server silently queries stale column names forever
 * (bg70). Only the real `serve` boot should call this — a one-off script
 * calling it would make every health-check run look "fresh".
 */
export function writeBootMarker(): void {
  mkdirSync(dirname(BOOT_MARKER_PATH), { recursive: true });
  writeFileSync(BOOT_MARKER_PATH, JSON.stringify({ bootedAt: Date.now() }));
}

export function readBootMarker(): { bootedAt: number } | null {
  if (!existsSync(BOOT_MARKER_PATH)) return null;
  try {
    return JSON.parse(readFileSync(BOOT_MARKER_PATH, "utf8"));
  } catch {
    return null;
  }
}
