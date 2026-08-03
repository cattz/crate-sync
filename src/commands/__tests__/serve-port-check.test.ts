import net from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { isPortInUse, findListenerPid } from "../serve.js";

let blocker: net.Server | null = null;

function listenOnRandomPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    blocker = net.createServer();
    blocker.once("error", reject);
    blocker.listen(0, () => {
      resolve((blocker!.address() as net.AddressInfo).port);
    });
  });
}

afterEach(() => {
  blocker?.close();
  blocker = null;
});

describe("serve pre-flight port check", () => {
  it("reports an occupied port as in use", async () => {
    const port = await listenOnRandomPort();
    expect(await isPortInUse(port)).toBe(true);
  });

  it("reports a free port as not in use", async () => {
    const port = await listenOnRandomPort();
    blocker!.close();
    blocker = null;
    // Wait for the close to release the port
    await new Promise((r) => setTimeout(r, 50));
    expect(await isPortInUse(port)).toBe(false);
  });

  it("finds the PID of the listening process (this one)", async () => {
    const port = await listenOnRandomPort();
    const pid = await findListenerPid(port);
    // lsof may be unavailable in some environments — null is acceptable there,
    // but when it resolves it must name this process.
    if (pid !== null) {
      expect(pid).toBe(String(process.pid));
    }
  });

  it("returns null for a port nobody listens on", async () => {
    const port = await listenOnRandomPort();
    blocker!.close();
    blocker = null;
    await new Promise((r) => setTimeout(r, 50));
    expect(await findListenerPid(port)).toBeNull();
  });
});
