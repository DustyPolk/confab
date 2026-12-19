import { defineConfig, devices } from "@playwright/test";

// Screenshot run for the UI polish pass: `pnpm exec playwright test -c scripts/ui-shots.config.ts`.
export default defineConfig({
  testDir: "./ui-shots",
  workers: 1,
  timeout: 90_000,
  reporter: [["list"]],
  outputDir: "../test-results/ui-polish/.artifacts",
  use: { ...devices["Desktop Chrome"], browserName: "chromium", headless: true },
});
