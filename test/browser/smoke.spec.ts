import { expect, test } from "@playwright/test";

import { startApp, type RunningApp } from "../harness";

let app: RunningApp;

test.beforeAll(async () => {
  app = await startApp();
});

test.afterAll(async () => {
  await app?.stop();
});

test("loads the built SPA served by workerd and reports live health", async ({ page }) => {
  const externalRequests: string[] = [];
  const failedRequests: string[] = [];
  const consoleErrors: string[] = [];

  page.on("request", (request) => {
    const url = request.url();
    if ((url.startsWith("http://") || url.startsWith("https://")) && !url.startsWith(`${app.baseUrl}/`)) {
      externalRequests.push(url);
    }
  });
  page.on("requestfailed", (request) => {
    failedRequests.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    consoleErrors.push(error.message);
  });

  await page.goto(app.baseUrl);

  await expect(page.getByRole("heading", { level: 1, name: "Team Chat" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Service status" })).toBeVisible();
  await expect(page.getByTestId("health-status")).toHaveText("All systems operational");
  await expect(page.getByTestId("health-checks")).toContainText("Worker");
  await expect(page.getByTestId("health-checks")).toContainText("Workspace");
  await expect(page.getByTestId("health-checks")).toContainText("Storage");

  expect(externalRequests, "SPA must make no third-party requests").toEqual([]);
  expect(failedRequests, "no requests should fail while loading the SPA").toEqual([]);
  expect(consoleErrors, "no console errors while loading the SPA").toEqual([]);
});

test("renders the SPA for a client-side route through fallback", async ({ page }) => {
  await page.goto(`${app.baseUrl}/channels/general/threads/42`);

  await expect(page.getByRole("heading", { level: 1, name: "Team Chat" })).toBeVisible();
  await expect(page.getByTestId("health-status")).toHaveText("All systems operational");
  expect(new URL(page.url()).pathname).toBe("/channels/general/threads/42");
});

test("renders usefully at a mobile viewport width", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(app.baseUrl);

  await expect(page.getByRole("heading", { level: 1, name: "Team Chat" })).toBeVisible();
  await expect(page.getByTestId("health-status")).toBeVisible();

  const horizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(horizontalOverflow).toBeLessThanOrEqual(0);
});
