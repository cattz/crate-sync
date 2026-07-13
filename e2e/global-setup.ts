import { execSync } from "node:child_process";

// Rebuild the isolated e2e environment (config, DB, audio fixture) before the
// servers boot. Runs in a subprocess so the seed uses the app's own tsx/ESM
// setup rather than Playwright's transform.
export default function globalSetup(): void {
  execSync("pnpm exec tsx e2e/seed.ts", { stdio: "inherit" });
}
