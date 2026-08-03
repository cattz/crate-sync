import { describe, it, expect, vi } from "vitest";
import { startOrphanWatchdog, isOrphaned, type PsLookup } from "../orphan-watchdog.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake ps table: pid → { ppid, command }. */
function tableLookup(table: Record<number, { ppid: number; command: string }>): PsLookup {
  return async (pid) => table[pid] ?? null;
}

describe("isOrphaned", () => {
  it("true when the chain reaches PID 1 through wrapper processes only (tsx dev shape)", async () => {
    // us(ppid=200) ← tsx runner(200, node) ← 1
    const lookup = tableLookup({ 200: { ppid: 1, command: "node" } });
    expect(await isOrphaned(200, lookup)).toBe(true);
  });

  it("true when the direct parent is already PID 1", async () => {
    expect(await isOrphaned(1, tableLookup({}))).toBe(true);
  });

  it("false while a non-wrapper ancestor is alive (mise/interactive shell)", async () => {
    // us ← tsx(node) ← pnpm(node) ← sh ← mise ← zsh ← 1
    const lookup = tableLookup({
      200: { ppid: 190, command: "node" },
      190: { ppid: 180, command: "node" },
      180: { ppid: 170, command: "sh" },
      170: { ppid: 160, command: "mise" },
      160: { ppid: 1, command: "zsh" },
    });
    expect(await isOrphaned(200, lookup)).toBe(false);
  });

  it("false when a lookup fails mid-walk (never act on flaky evidence)", async () => {
    const lookup = tableLookup({ 200: { ppid: 190, command: "node" } }); // 190 missing
    expect(await isOrphaned(200, lookup)).toBe(false);
  });

  it("strips paths from commands before classifying", async () => {
    const lookup = tableLookup({
      200: { ppid: 1, command: "/usr/local/bin/node" },
    });
    expect(await isOrphaned(200, lookup)).toBe(true);
  });
});

describe("startOrphanWatchdog", () => {
  it("fires onOrphaned once when the chain becomes orphaned", async () => {
    let orphanTable: Record<number, { ppid: number; command: string }> = {
      200: { ppid: 170, command: "node" },
      170: { ppid: 1, command: "mise" }, // healthy: mise alive
    };
    const onOrphaned = vi.fn();
    const stop = startOrphanWatchdog({
      pollMs: 5,
      getPpid: () => 200,
      lookup: async (pid) => orphanTable[pid] ?? null,
      onOrphaned,
      env: {},
    });

    await sleep(25);
    expect(onOrphaned).not.toHaveBeenCalled();

    // mise dies; tsx runner reparents to 1
    orphanTable = { 200: { ppid: 1, command: "node" } };
    await sleep(40);
    expect(onOrphaned).toHaveBeenCalledTimes(1);

    // Timer stopped itself — no repeat fires
    await sleep(25);
    expect(onOrphaned).toHaveBeenCalledTimes(1);
    stop();
  });

  it("is disabled by CRATE_SYNC_NO_ORPHAN_EXIT", async () => {
    const onOrphaned = vi.fn();
    startOrphanWatchdog({
      pollMs: 5,
      getPpid: () => 1,
      lookup: tableLookup({}),
      onOrphaned,
      env: { CRATE_SYNC_NO_ORPHAN_EXIT: "1" },
    });

    await sleep(25);
    expect(onOrphaned).not.toHaveBeenCalled();
  });

  it("is disabled when started with ppid already 1 (intentional daemon)", async () => {
    const onOrphaned = vi.fn();
    startOrphanWatchdog({
      pollMs: 5,
      getPpid: () => 1,
      lookup: tableLookup({}),
      onOrphaned,
      env: {},
    });

    await sleep(25);
    expect(onOrphaned).not.toHaveBeenCalled();
  });

  it("stop() prevents any future firing", async () => {
    const onOrphaned = vi.fn();
    const stop = startOrphanWatchdog({
      pollMs: 5,
      getPpid: () => 200,
      lookup: tableLookup({ 200: { ppid: 1, command: "node" } }),
      onOrphaned,
      env: {},
    });

    stop();
    await sleep(30);
    expect(onOrphaned).not.toHaveBeenCalled();
  });
});
