import { defineConfig, devices } from "@playwright/test";

// Demo video run: `pnpm demo:video`. The spec writes the raw recording to
// test-results/demo-video/raw.webm; encode.mjs turns it into docs/media/*.
export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  workers: 1,
  timeout: 240_000,
  reporter: [["list"]],
  outputDir: "../../test-results/demo-video/.artifacts",
  use: { ...devices["Desktop Chrome"], browserName: "chromium", headless: true },
});
