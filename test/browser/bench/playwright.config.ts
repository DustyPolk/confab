import { defineConfig, devices } from "@playwright/test";

// Render-cost benchmark for the Conversation timeline. Kept out of the default
// e2e run (`*.bench.ts` does not match the default spec pattern).
//   pnpm bench:timeline
export default defineConfig({
  testDir: ".",
  testMatch: "*.bench.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 15 * 60_000,
  reporter: [["list"]],
  globalSetup: "../global-setup.ts",
  use: {
    browserName: "chromium",
    headless: true,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
