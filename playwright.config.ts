import { defineConfig } from "@playwright/test";

// E2E smoke tests. Fully isolated from the dev stack and the real services:
// the API boots on its own port with CRATE_SYNC_CONFIG_DIR/CRATE_SYNC_DB
// pointing into e2e/.tmp (config targets dead localhost ports for
// Lexicon/slskd/Spotify), and Vite proxies to it via VITE_API_TARGET.
// e2e/seed.ts (globalSetup) rebuilds the DB + audio fixture on every run.

const API_PORT = 3105;
const WEB_PORT = 5175;
const TMP = "e2e/.tmp";

export default defineConfig({
  testDir: "e2e/tests",
  testMatch: "**/*.e2e.ts",
  globalSetup: "./e2e/global-setup.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  timeout: 30_000,
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: "retain-on-failure",
    launchOptions: {
      args: ["--autoplay-policy=no-user-gesture-required"],
    },
  },
  webServer: [
    {
      command: "pnpm exec tsx e2e/stub-lexicon.ts",
      url: "http://127.0.0.1:3106/v1/tracks",
      reuseExistingServer: false,
      timeout: 15_000,
    },
    {
      command: `pnpm exec tsx src/index.ts serve --port ${API_PORT} --no-jobs`,
      url: `http://127.0.0.1:${API_PORT}/api/playlists`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        CRATE_SYNC_CONFIG_DIR: `${TMP}/config`,
        CRATE_SYNC_DB: `${TMP}/e2e.db`,
      },
    },
    {
      command: `pnpm exec vite --port ${WEB_PORT} --strictPort --host 127.0.0.1`,
      cwd: "web",
      url: `http://127.0.0.1:${WEB_PORT}`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        VITE_API_TARGET: `http://127.0.0.1:${API_PORT}`,
      },
    },
  ],
});
