import { availableParallelism } from "node:os";

import { defineConfig, devices } from "@playwright/test";

const PHONE_TESTS = /phone\.spec\.ts$/;
// Safari keeps storage and service workers by rules of its own, codes are typed on a phone, and photos and the first
// pictures of videos are drawn and written by the engine.
const BOTH_ENGINES = /(device-copy|photo-previews|two-factor|video-picture)\.spec\.ts$/;

export default defineConfig({
  testDir: "./test/browser",
  fullyParallel: false,
  // Each spec file starts its own app on its own port, so files can run side by side. A CI runner has
  // few cores. Elsewhere, half the cores, because each worker runs a browser and a server, and 8 at
  // most, for memory.
  workers: process.env.CI ? 2 : Math.min(8, Math.max(2, Math.floor(availableParallelism() / 2))),
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: [["list"]],
  globalSetup: "./test/browser/global-setup.ts",
  use: {
    browserName: "chromium",
    headless: true,
    // Every test is traced, also those that pass, so what a trace records is paid for each time. The film of the
    // page took a quarter of the suite's CPU. A trace still has the page at every step, the network, and the console.
    trace: { mode: "retain-on-failure", screenshots: false },
    screenshot: "only-on-failure",
    // Playwright can miss a page's requests while the service worker takes the page over, and then
    // `page.route` doesn't see them. Tests that need the worker allow it.
    serviceWorkers: "block",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: PHONE_TESTS,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Safari's engine. Chromium's phone emulation has passed screens that failed on an iPhone.
      name: "phone",
      testMatch: [PHONE_TESTS, BOTH_ENGINES],
      use: { ...devices["iPhone 15 Pro"], browserName: "webkit" },
    },
  ],
});
