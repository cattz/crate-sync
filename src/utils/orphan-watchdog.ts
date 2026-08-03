import { execFile } from "node:child_process";
import { createLogger } from "./logger.js";

const log = createLogger("orphan-watchdog");

const DEFAULT_POLL_MS = 15_000;
const MAX_ANCESTOR_HOPS = 8;

/**
 * Process names that are pure launch plumbing between a terminal/supervisor
 * and this server: node itself (tsx's child-process runner and pnpm are all
 * node), package-manager shims, and non-interactive shells. Reaching PID 1
 * through ONLY these means whatever launched us is gone.
 */
const WRAPPER_COMMANDS = new Set(["node", "tsx", "pnpm", "npm", "sh", "bash", "dash"]);

interface ProcessInfo {
  ppid: number;
  command: string;
}

/** ps lookup for one pid. Null when the pid is gone or ps fails. */
function lookupProcess(pid: number): Promise<ProcessInfo | null> {
  return new Promise((resolve) => {
    execFile("ps", ["-o", "ppid=,comm=", "-p", String(pid)], (err, stdout) => {
      if (err) return resolve(null);
      const line = stdout.trim();
      const match = line.match(/^(\d+)\s+(.*)$/);
      if (!match) return resolve(null);
      const command = match[2].split("/").pop() ?? match[2];
      resolve({ ppid: Number(match[1]), command: command.trim() });
    });
  });
}

export type PsLookup = (pid: number) => Promise<ProcessInfo | null>;

/**
 * Whether this process has been orphaned: its ancestor chain reaches PID 1
 * through nothing but launch-wrapper processes (node/tsx/pnpm/sh…).
 *
 * A direct `process.ppid === 1` check is not enough in dev: tsx keeps a
 * runner process between the wrapper and us, so when mise/pnpm/the terminal
 * dies, it's the *tsx runner* that gets reparented to PID 1 while our own
 * ppid still points at the (equally orphaned) runner. Walking upward and
 * classifying each hop catches the whole family. Hitting a non-wrapper
 * ancestor (an interactive shell, mise, a supervisor like pm2) means someone
 * is still responsible for us → healthy. Any ps failure → assume healthy
 * (never kill the server on flaky evidence).
 */
export async function isOrphaned(
  startPpid: number,
  lookup: PsLookup = lookupProcess,
): Promise<boolean> {
  let pid = startPpid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop++) {
    if (pid === 1) return true;
    if (pid <= 0) return false;
    const info = await lookup(pid);
    if (!info) return false; // flaky/exited mid-walk — don't act on it
    const command = (info.command.split("/").pop() ?? info.command).trim();
    if (!WRAPPER_COMMANDS.has(command)) return false;
    pid = info.ppid;
  }
  return false;
}

export interface OrphanWatchdogOptions {
  /** Poll interval in ms. Default 15s. */
  pollMs?: number;
  /** What to do when orphaned. Default: graceful self-SIGINT (runs onShutdown cleanups). */
  onOrphaned?: () => void;
  /** Injected for tests. Default: read process.ppid. */
  getPpid?: () => number;
  /** Injected for tests. Default: ps-based lookup. */
  lookup?: PsLookup;
  /** Injected for tests. Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Shut the server down when whatever launched it dies.
 *
 * Orphaned dev servers twice held :3100 invisibly — and ran stale schema
 * code against a migrated DB for weeks (bg70/bg71). Signal forwarding can't
 * prevent this (the wrapper may be SIGKILLed or miss a HUP), so this is a
 * poll: every pollMs, walk the ancestor chain and gracefully exit if we've
 * been orphaned (see isOrphaned).
 *
 * Escape hatches for intentional daemonizing: CRATE_SYNC_NO_ORPHAN_EXIT=1,
 * or starting with ppid already 1 (nohup/launchd) — both disable it.
 *
 * Returns a stop function.
 */
export function startOrphanWatchdog(options: OrphanWatchdogOptions = {}): () => void {
  const env = options.env ?? process.env;
  const getPpid = options.getPpid ?? (() => process.ppid);
  const lookup = options.lookup ?? lookupProcess;

  if (env.CRATE_SYNC_NO_ORPHAN_EXIT) {
    log.info("Orphan watchdog disabled (CRATE_SYNC_NO_ORPHAN_EXIT)");
    return () => {};
  }

  if (getPpid() === 1) {
    log.info("Started with ppid 1 (daemonized) — orphan watchdog disabled");
    return () => {};
  }

  const onOrphaned =
    options.onOrphaned ??
    (() => {
      log.warn(
        "Launcher process died — shutting down orphaned server (set CRATE_SYNC_NO_ORPHAN_EXIT=1 to disable)",
      );
      // Reuse the normal graceful shutdown path (SIGINT handler runs
      // registered cleanups, e.g. stopping the job runner).
      process.kill(process.pid, "SIGINT");
    });

  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return; // don't overlap slow ps walks
    checking = true;
    try {
      if (await isOrphaned(getPpid(), lookup)) {
        stop();
        onOrphaned();
      }
    } finally {
      checking = false;
    }
  }, options.pollMs ?? DEFAULT_POLL_MS);
  // Never keep an otherwise-finished process alive just for the watchdog
  timer.unref();

  const stop = () => clearInterval(timer);
  return stop;
}
