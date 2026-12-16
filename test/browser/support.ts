import { expect, type Page } from "@playwright/test";

import { startApp, type RunningApp } from "../harness";

export interface BrowserMonitor {
  externalRequests: string[];
  failedRequests: string[];
  consoleErrors: string[];
}

/**
 * Monitors a browser page for third-party requests, failed requests, and
 * console errors. Expected HTTP error responses (for example an unauthenticated
 * session probe or an intentional 409) must be listed so only unexpected errors
 * fail a test.
 */
export function monitorPage(
  page: Page,
  app: RunningApp,
  expectedHttpErrorStatuses: readonly number[] = [],
): BrowserMonitor {
  const monitor: BrowserMonitor = { externalRequests: [], failedRequests: [], consoleErrors: [] };
  page.on("request", (request) => {
    const url = request.url();
    if ((url.startsWith("http://") || url.startsWith("https://")) && !url.startsWith(`${app.baseUrl}/`)) {
      monitor.externalRequests.push(url);
    }
  });
  page.on("requestfailed", (request) => {
    monitor.failedRequests.push(
      `${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`,
    );
  });
  page.on("console", (message) => {
    if (message.type() !== "error") {
      return;
    }
    const text = message.text();
    const resourceStatus = /^Failed to load resource: the server responded with a status of (\d+) /.exec(
      text,
    );
    if (resourceStatus !== null && expectedHttpErrorStatuses.includes(Number(resourceStatus[1]))) {
      return;
    }
    monitor.consoleErrors.push(text);
  });
  page.on("pageerror", (error) => {
    monitor.consoleErrors.push(error.message);
  });
  return monitor;
}

export async function withApp(fn: (app: RunningApp) => Promise<void>): Promise<void> {
  const app = await startApp();
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

export function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** Waits until the shell's realtime WebSocket reports an open connection. */
export async function waitForRealtimeConnected(page: Page): Promise<void> {
  await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open");
}

/** Signs a browser page in through the real /signin form and waits for the shell. */
export async function signInThroughUi(
  page: Page,
  app: RunningApp,
  email: string,
  password: string,
): Promise<void> {
  await page.goto(`${app.baseUrl}/signin`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(`${app.baseUrl}/`);
}
