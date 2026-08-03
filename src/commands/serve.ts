import net from "node:net";
import { execFile } from "node:child_process";
import type { Command } from "commander";
import { startServer } from "../api/server.js";
import { loadConfig } from "../config.js";
import { startJobRunner, stopJobRunner } from "../jobs/runner.js";
import { onShutdown } from "../utils/shutdown.js";
import { writeBootMarker } from "../utils/boot-marker.js";
import { startOrphanWatchdog } from "../utils/orphan-watchdog.js";

/**
 * Probe whether something is already listening on the port. Binds the same
 * way the real server does (all interfaces), so a positive probe means the
 * real bind would fail with EADDRINUSE.
 */
export function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", (err) => {
      resolve((err as NodeJS.ErrnoException).code === "EADDRINUSE");
    });
    probe.once("listening", () => probe.close(() => resolve(false)));
    probe.listen(port);
  });
}

/** Best-effort PID of the process listening on the port (macOS/Linux lsof). */
export function findListenerPid(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"],
      (err, stdout) => {
        resolve(err ? null : stdout.trim().split("\n")[0] || null);
      },
    );
  });
}

export function registerServeCommand(program: Command): void {
  program
    .command("serve")
    .description("Start the web UI API server with job runner")
    .option("-p, --port <port>", "Port to listen on", "3100")
    .option("--no-jobs", "Disable the background job runner")
    .action(async (opts) => {
      const port = Number(opts.port);

      // Pre-flight: the real bind fails ASYNCHRONOUSLY, after the job
      // runner has already started — a doomed second instance would race
      // the live one for jobs until the EADDRINUSE event finally threw.
      // Check up front and exit with a useful message instead.
      if (await isPortInUse(port)) {
        const pid = await findListenerPid(port);
        console.error(
          `Another instance is already listening on port ${port}${pid ? ` (PID ${pid})` : ""}.`,
        );
        console.error(
          `Stop it first (${pid ? `kill ${pid}` : "find it with: lsof -nP -iTCP:" + port + " -sTCP:LISTEN"}) or start on a different port: serve --port <port>.`,
        );
        process.exitCode = 1;
        return;
      }

      const config = loadConfig();

      writeBootMarker();
      startServer(port);

      // If the wrapper that launched us dies without taking us along
      // (orphaned dev server — bg70/bg71), shut down gracefully instead of
      // holding the port and running stale code forever.
      startOrphanWatchdog();

      if (opts.jobs !== false) {
        startJobRunner(config);
        onShutdown(stopJobRunner);
      }
    });
}
