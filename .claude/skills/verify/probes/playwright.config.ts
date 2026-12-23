import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

// The driver copies this folder to test/verify/ in a run's snapshot, so ../harness and
// ../browser/support are the repo's own helpers. Playwright empties outputDir, so each probe has its own.
export default defineConfig({
  testDir: ".",
  outputDir: path.join(process.env.VERIFY_EVIDENCE!, "failures", process.env.VERIFY_PROBE!),
  fullyParallel: true,
  workers: 3,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: { ...devices["Desktop Chrome"], headless: true, trace: "retain-on-failure" },
});
