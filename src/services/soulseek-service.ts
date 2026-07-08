import type { SoulseekConfig } from "../config.js";
import type {
  SlskdFile,
  SlskdSearchResult,
  SlskdTransfer,
} from "../types/soulseek.js";
import { withRetry } from "../utils/retry.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("soulseek");

// slskd (0.22+) hardcodes outbound search concurrency to 2 and queues the
// rest. Under load a search can sit "Queued" well past 30s before its ~15s
// response window even starts, so the wait must cover queue time + window.
const DEFAULT_SEARCH_TIMEOUT_MS = 90_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const POLL_INTERVAL_MS = 2_000;
const MIN_SEARCH_WAIT_MS = 10_000;
const DEFAULT_SEARCH_CONCURRENCY = 2;

interface SlskdSearchResponse {
  id: string;
  searchText: string;
  state: string;
  responses: Array<{
    username: string;
    hasFreeUploadSlot?: boolean;
    queueLength?: number;
    uploadSpeed?: number;
    files: Array<{
      filename: string;
      size: number;
      bitRate?: number;
      sampleRate?: number;
      bitDepth?: number;
      length?: number;
      code: string;
    }>;
  }>;
}

interface SlskdTransferFile {
  id: string;
  username: string;
  filename: string;
  state: string;
  bytesTransferred: number;
  size: number;
  percentComplete: number;
}

/** Per-user response: { username, directories: [{ directory, files: [...] }] } */
interface SlskdUserTransfers {
  username: string;
  directories: Array<{
    directory: string;
    files: SlskdTransferFile[];
  }>;
}

// Global search gate, shared across all SoulseekService instances in the
// process. Two mechanisms:
// 1. A slot semaphore capping searches IN FLIGHT (POST → results read).
//    slskd executes at most 2 outbound searches concurrently and queues the
//    rest, so exceeding its capacity only grows slskd's internal queue until
//    searches sit "Queued" past our poll timeout and read as 0 results.
// 2. A minimum delay between POSTs (network etiquette / ban avoidance).
let globalLastSearchTime = 0;
let searchLock: Promise<void> = Promise.resolve();

function acquireSearchLock(delayMs: number): Promise<void> {
  const prev = searchLock;
  let resolve: () => void;
  searchLock = new Promise<void>((r) => { resolve = r; });
  return prev.then(async () => {
    const now = Date.now();
    const remaining = delayMs - (now - globalLastSearchTime);
    if (remaining > 0) {
      await new Promise<void>((r) => setTimeout(r, remaining));
    }
    globalLastSearchTime = Date.now();
    resolve!();
  });
}

let activeSearchSlots = 0;
const searchSlotWaiters: Array<() => void> = [];

/**
 * Acquire an in-flight search slot; returns a release function.
 * On release, a waiting acquirer inherits the slot directly (the count is
 * transferred, not decremented) to avoid overshooting the cap.
 */
async function acquireSearchSlot(maxConcurrent: number): Promise<() => void> {
  if (activeSearchSlots < maxConcurrent) {
    activeSearchSlots++;
  } else {
    await new Promise<void>((resolve) => searchSlotWaiters.push(resolve));
    // Slot was transferred to us by the releaser — already counted
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = searchSlotWaiters.shift();
    if (next) {
      next(); // transfer the slot, count unchanged
    } else {
      activeSearchSlots--;
    }
  };
}

export class SoulseekService {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly searchDelayMs: number;

  constructor(private config: SoulseekConfig) {
    this.baseUrl = config.slskdUrl.replace(/\/+$/, "");
    this.apiKey = config.slskdApiKey;
    this.searchDelayMs = config.searchDelayMs;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    return withRetry(async () => {
      const url = `${this.baseUrl}/api/v0${path}`;
      const headers: Record<string, string> = {
        "X-API-Key": this.apiKey,
        "Content-Type": "application/json",
      };

      const response = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(
          `slskd API error: ${response.status} ${response.statusText} — ${method} ${path}${text ? ` — ${text}` : ""}`,
        );
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        return (await response.json()) as T;
      }

      return undefined as T;
    });
  }

  /** Test connection to slskd. */
  async ping(): Promise<boolean> {
    try {
      await fetch(`${this.baseUrl}/api/v0/application`, {
        headers: { "X-API-Key": this.apiKey },
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Check if slskd is connected and logged into the Soulseek network. */
  async isConnected(): Promise<boolean> {
    try {
      const data = await this.request<{ state?: string; isLoggedIn?: boolean }>("GET", "/server");
      return data.isLoggedIn === true;
    } catch {
      return false;
    }
  }

  /** Wait for slskd to be connected, checking every 5s up to maxWaitMs. */
  async waitForConnection(maxWaitMs = 60_000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      if (await this.isConnected()) return true;
      await this.sleep(5000);
    }
    return false;
  }

  /**
   * Search for a track. Waits for search to complete (polls).
   * Returns flat list of files from all users.
   */
  async search(query: string): Promise<SlskdFile[]> {
    const searchId = await this.startSearch(query);
    return this.waitForSearch(searchId);
  }

  /** Start a search without waiting. Returns the search ID. */
  async startSearch(query: string): Promise<string> {
    const result = await this.request<{ id: string }>("POST", "/searches", {
      searchText: query,
    });
    return result.id;
  }

  /** Poll search results. */
  async getSearchResults(searchId: string): Promise<SlskdSearchResult> {
    const raw = await this.request<SlskdSearchResponse>(
      "GET",
      `/searches/${searchId}?includeResponses=true`,
    );
    const files = this.flattenSearchResponse(raw);
    return {
      id: raw.id,
      searchText: raw.searchText,
      state: raw.state,
      fileCount: files.length,
      files,
    };
  }

  /**
   * Wait for a search to complete by polling. Results are accepted as soon
   * as slskd reports the search Completed — responses cannot change after
   * completion, so no stabilization wait is needed. Never accepts 0 results
   * before MIN_SEARCH_WAIT_MS as a safety margin.
   */
  async waitForSearch(
    searchId: string,
    timeoutMs: number = DEFAULT_SEARCH_TIMEOUT_MS,
  ): Promise<SlskdFile[]> {
    const startTime = Date.now();
    const deadline = startTime + timeoutMs;

    while (Date.now() < deadline) {
      const result = await this.getSearchResults(searchId);
      const elapsed = Date.now() - startTime;

      log.debug(`Poll search`, {
        searchId,
        state: result.state,
        fileCount: result.files.length,
        elapsedMs: elapsed,
      });

      const isCompleted = (result.state ?? "")
        .toLowerCase()
        .includes("completed");

      // Completed with results: final — accept immediately
      if (isCompleted && result.files.length > 0) {
        log.debug(`Search done`, {
          searchId,
          fileCount: result.files.length,
          elapsedMs: elapsed,
        });
        return result.files;
      }

      // Accept 0 results only after MIN_SEARCH_WAIT_MS (safety margin)
      if (isCompleted && result.files.length === 0 && elapsed >= MIN_SEARCH_WAIT_MS) {
        log.debug(`Search done (no results after min wait)`, {
          searchId,
          elapsedMs: elapsed,
        });
        return result.files;
      }

      await this.sleep(POLL_INTERVAL_MS);
    }

    // Timeout — clean up and return whatever we have
    const finalResult = await this.getSearchResults(searchId);
    log.debug(`Search timeout`, {
      searchId,
      fileCount: finalResult.files.length,
    });
    await this.cancelSearch(searchId);
    return finalResult.files;
  }

  /** Initiate a download from a specific user. Optionally specify destination path. */
  async download(
    username: string,
    filename: string,
    size?: number,
    destination?: string,
  ): Promise<void> {
    const item: Record<string, unknown> = { filename };
    if (size !== undefined) {
      item.size = size;
    }
    if (destination) {
      item.destination = destination;
    }
    log.info("Initiating slskd download", { username, filename: filename.slice(-60), destination: destination ?? "(none)" });
    await this.request(
      "POST",
      `/transfers/downloads/${encodeURIComponent(username)}`,
      [item],
    );
  }

  /** Get all current transfers. */
  async getTransfers(): Promise<SlskdTransfer[]> {
    const raw = await this.request<SlskdUserTransfers[]>(
      "GET",
      "/transfers/downloads",
    );
    return this.flattenTransfers(raw);
  }

  /** Get transfer status for a specific file. Returns null if not found. */
  async getTransfer(
    username: string,
    filename: string,
  ): Promise<SlskdTransfer | null> {
    try {
      const raw = await this.request<SlskdUserTransfers>(
        "GET",
        `/transfers/downloads/${encodeURIComponent(username)}`,
      );
      const files = this.flattenUserTransfers(raw);
      const match = files.find((t) => t.filename === filename);
      return match ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Wait for a download to complete by polling.
   * Throws if the download enters an error state or times out.
   */
  async waitForDownload(
    username: string,
    filename: string,
    timeoutMs: number = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  ): Promise<SlskdTransfer> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const transfer = await this.getTransfer(username, filename);

      if (!transfer) {
        throw new Error(
          `Transfer not found: ${username} / ${filename}`,
        );
      }

      const state = transfer.state.toLowerCase();

      if (state.includes("completed") || state.includes("succeeded")) {
        return transfer;
      }

      if (
        state.includes("errored") ||
        state.includes("cancelled") ||
        state.includes("rejected")
      ) {
        throw new Error(
          `Download failed with state "${transfer.state}": ${username} / ${filename}`,
        );
      }

      await this.sleep(POLL_INTERVAL_MS);
    }

    throw new Error(
      `Download timed out after ${timeoutMs}ms: ${username} / ${filename}`,
    );
  }

  /**
   * Cancel a pending/active download in slskd so it stops consuming the
   * remote user's queue slots. Best-effort: returns false if the transfer
   * is not found or the cancel request fails.
   */
  async cancelDownload(
    username: string,
    filename: string,
    remove = false,
  ): Promise<boolean> {
    const transfer = await this.getTransfer(username, filename);
    if (!transfer) return false;

    try {
      await this.request(
        "DELETE",
        `/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(transfer.id)}?remove=${remove}`,
      );
      log.info("Cancelled slskd download", { username, filename: filename.slice(-60) });
      return true;
    } catch (err) {
      log.warn("Failed to cancel slskd download", {
        username,
        filename: filename.slice(-60),
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * Rate-limited search — holds an in-flight slot (bounded by
   * searchConcurrency) for the search's whole lifetime and enforces the
   * minimum delay between POSTs.
   */
  async rateLimitedSearch(query: string): Promise<SlskdFile[]> {
    const release = await acquireSearchSlot(
      this.config.searchConcurrency ?? DEFAULT_SEARCH_CONCURRENCY,
    );
    try {
      await acquireSearchLock(this.searchDelayMs);
      return await this.search(query);
    } finally {
      release();
    }
  }

  // --- Private helpers ---

  private async cancelSearch(searchId: string): Promise<void> {
    try {
      await this.request("DELETE", `/searches/${searchId}`);
    } catch {
      // Best-effort cleanup
    }
  }

  private flattenSearchResponse(raw: SlskdSearchResponse): SlskdFile[] {
    const files: SlskdFile[] = [];
    for (const response of raw.responses ?? []) {
      for (const file of response.files ?? []) {
        files.push({
          filename: file.filename,
          size: file.size,
          bitRate: file.bitRate,
          sampleRate: file.sampleRate,
          bitDepth: file.bitDepth,
          length: file.length,
          username: response.username,
          code: file.code,
          hasFreeUploadSlot: response.hasFreeUploadSlot,
          queueLength: response.queueLength,
          uploadSpeed: response.uploadSpeed,
        });
      }
    }
    return files;
  }

  private flattenUserTransfers(raw: SlskdUserTransfers): SlskdTransfer[] {
    const result: SlskdTransfer[] = [];
    for (const dir of raw.directories ?? []) {
      for (const file of dir.files ?? []) {
        result.push({
          id: file.id,
          username: file.username ?? raw.username,
          filename: file.filename,
          state: file.state,
          bytesTransferred: file.bytesTransferred,
          size: file.size,
          percentComplete: file.percentComplete,
        });
      }
    }
    return result;
  }

  private flattenTransfers(raw: SlskdUserTransfers[]): SlskdTransfer[] {
    return raw.flatMap((u) => this.flattenUserTransfers(u));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
