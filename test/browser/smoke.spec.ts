import { expect, test, type Page } from "@playwright/test";

import { startApp, type RunningApp } from "../harness";
import { recordFailedRequests } from "./support";

// The tests share what beforeAll starts, so they run in one worker.
test.describe.configure({ mode: "default" });

let app: RunningApp;

test.beforeAll(async () => {
  app = await startApp();
});

test.afterAll(async () => {
  await app?.stop();
});

/** Collects same-origin violations, failed requests, and browser errors for a page. */
function monitorPage(page: Page): {
  externalRequests: string[];
  failedRequests: string[];
  consoleErrors: string[];
} {
  const externalRequests: string[] = [];
  const failedRequests: string[] = [];
  const consoleErrors: string[] = [];

  page.on("request", (request) => {
    const url = request.url();
    if ((url.startsWith("http://") || url.startsWith("https://")) && !url.startsWith(`${app.baseUrl}/`)) {
      externalRequests.push(url);
    }
  });
  recordFailedRequests(page, failedRequests);
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    consoleErrors.push(error.message);
  });

  return { externalRequests, failedRequests, consoleErrors };
}

test("loads the built SPA and routes an unconfigured deployment to first-run setup", async ({ page }) => {
  const monitor = monitorPage(page);

  await page.goto(app.baseUrl);

  await expect(page).toHaveURL(`${app.baseUrl}/setup`);
  await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();
  await expect(page.getByText("startup logs").first()).toBeVisible();
  await expect(page.getByLabel("Setup token")).toBeVisible();
  await expect(page.getByLabel("Workspace name")).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Handle")).toBeVisible();
  await expect(page.getByLabel("Display name")).toBeVisible();
  await expect(page.getByLabel("Password")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create Workspace" })).toBeVisible();

  expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
  expect(monitor.failedRequests, "no requests should fail while loading the SPA").toEqual([]);
  expect(monitor.consoleErrors, "no console errors while loading the SPA").toEqual([]);
});

test("renders the SPA for a client-side route through fallback", async ({ page }) => {
  await page.goto(`${app.baseUrl}/channels/general/threads/42`);

  // workerd serves index.html for the route; the SPA then redirects an
  // unconfigured deployment to the setup screen.
  await expect(page).toHaveURL(`${app.baseUrl}/setup`);
  await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();
});

test("renders the setup page usefully at a mobile viewport width", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(app.baseUrl);

  await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();
  await expect(page.getByLabel("Setup token")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create Workspace" })).toBeVisible();

  const horizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(horizontalOverflow).toBeLessThanOrEqual(0);
});
