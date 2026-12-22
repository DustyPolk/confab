import { defineConfig, devices } from "@playwright/test";

// The speed check of docs/performance.md. Kept out of `pnpm test:e2e`, because
// tests running beside it would slow it down.
//   pnpm check:speed                    one run against the limits
//   pnpm check:speed --repeat-each=10   ten runs on this machine
export default defineConfig({
  testDir: ".",
  testMatch: "*.speed.ts",
  outputDir: "../../../test-results/speed",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 5 * 60_000,
  reporter: process.env.GITHUB_ACTIONS === "true" ? [["list"], ["github"]] : [["list"]],
  globalSetup: "../global-setup.ts",
  use: { browserName: "chromium", headless: true, ...devices["Desktop Chrome"] },
});
