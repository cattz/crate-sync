let shutdownRequested = false;
const cleanupFns: (() => void | Promise<void>)[] = [];

export function isShutdownRequested(): boolean {
  return shutdownRequested;
}

export function onShutdown(fn: () => void | Promise<void>): void {
  cleanupFns.push(fn);
}

export function setupShutdownHandler(): void {
  process.on("SIGINT", async () => {
    if (shutdownRequested) {
      console.log("\nForce quitting...");
      process.exit(1);
    }
    shutdownRequested = true;
    console.log("\nGracefully shutting down... (press Ctrl+C again to force)");
    // A cleanup that never resolves (e.g. waiting on a wedged job) must not
    // leave a half-dead process holding the port forever — that's one way
    // the orphaned dev servers of bg70/bg71 came to be.
    const force = setTimeout(() => {
      console.error("Graceful shutdown timed out after 10s, forcing exit");
      process.exit(1);
    }, 10_000);
    force.unref();
    for (const fn of cleanupFns) {
      try {
        await fn();
      } catch {
        // Ignore cleanup errors during shutdown
      }
    }
    process.exit(0);
  });
}
