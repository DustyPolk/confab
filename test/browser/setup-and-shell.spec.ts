import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  startApp,
  uniquePassword,
  waitForSetupInfo,
  type RunningApp,
} from "../harness";

interface BrowserMonitor {
  externalRequests: string[];
  failedRequests: string[];
  consoleErrors: string[];
}

function monitorPage(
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
    // Chromium logs expected HTTP error responses (such as a rejected setup
    // token or an unauthenticated session probe) as console errors. Only those
    // explicitly expected statuses are filtered; any other console error fails.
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

async function withApp(fn: (app: RunningApp) => Promise<void>): Promise<void> {
  const app = await startApp();
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

test("completes first-run setup in the browser and lands in the authenticated shell", async ({ page }) => {
  await withApp(async (app) => {
    const info = await waitForSetupInfo(app);
    const monitor = monitorPage(page, app, [403]);
    const workspaceName = "Browser Test Workspace";
    const displayName = "Ada Lovelace";
    const handle = "browser-admin";
    const email = "browser-admin@example.test";
    const password = uniquePassword("browser-password");

    // Visiting the root on a fresh deployment redirects to first-run setup.
    await page.goto(app.baseUrl);
    await expect(page).toHaveURL(`${app.baseUrl}/setup`);
    await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();

    // Client-side validation reports field errors without navigating away.
    await page.getByLabel("Setup token").fill(info.setupToken);
    await page.getByLabel("Workspace name").fill(workspaceName);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Handle").fill(handle);
    await page.getByLabel("Display name").fill(displayName);
    await page.getByLabel("Password").fill("short");
    await page.getByRole("button", { name: "Create Workspace" }).click();

    await expect(page.getByText("Password must be at least 12 characters.")).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/setup`);

    // A wrong setup token is rejected with a clear server error and no session.
    await page.getByLabel("Setup token").fill(`setup_${"A".repeat(43)}`);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Create Workspace" }).click();

    await expect(page.getByRole("alert")).toContainText(/invalid or has expired/i);
    await expect(page).toHaveURL(`${app.baseUrl}/setup`);
    expect((await page.context().cookies()).some((cookie) => cookie.name === "team_chat_session")).toBe(
      false,
    );

    // The current token completes setup and signs the Admin in.
    await page.getByLabel("Setup token").fill(info.setupToken);
    await page.getByRole("button", { name: "Create Workspace" }).click();

    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" })).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading", { name: "#general" })).toBeVisible();
    // #general lists its Members, so identity assertions are scoped to the header.
    await expect(page.getByRole("banner").getByText(displayName)).toBeVisible();
    await expect(page.getByRole("banner").getByText(`@${handle}`)).toBeVisible();
    await expect(page.getByText("Admin", { exact: true })).toBeVisible();
    await expect(page.getByTestId("avatar-initials")).toHaveText("AL");

    // The HttpOnly session cookie keeps the Admin signed in across a reload.
    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === "team_chat_session");
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe("Lax");

    await page.reload();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" })).toBeVisible();
    await expect(page.getByRole("banner").getByText(displayName)).toBeVisible();

    // The setup page is closed once a Workspace exists.
    await page.goto(`${app.baseUrl}/setup`);
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during setup and shell load").toEqual([]);
    expect(monitor.consoleErrors, "no console errors during setup and shell load").toEqual([]);
  });
});

test("directs unauthenticated visitors to setup or sign-in without leaking Workspace data", async ({
  page,
}) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Private Workspace Name",
      email: "signin-check@example.test",
      handle: "signin-check",
      displayName: "Signin Check",
      password: uniquePassword("browser-password"),
    });
    expect(setup.response.status).toBe(201);
    // The unauthenticated session probe intentionally returns 401.
    const monitor = monitorPage(page, app, [401]);

    // Configured deployment without a session: protected routes go to sign-in.
    await page.goto(app.baseUrl);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText("Private Workspace Name");

    await page.goto(`${app.baseUrl}/channels/general/threads/42`);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();

    // Setup is closed, so /setup also routes to sign-in.
    await page.goto(`${app.baseUrl}/setup`);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText("Private Workspace Name");

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("renders the setup page and authenticated shell without horizontal overflow at mobile width", async ({
  page,
}) => {
  await withApp(async (app) => {
    const info = await waitForSetupInfo(app);
    await page.setViewportSize({ width: 375, height: 812 });

    await page.goto(app.baseUrl);
    await expect(page).toHaveURL(`${app.baseUrl}/setup`);
    await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(0);

    const workspaceName = "Mobile Workspace";
    await page.getByLabel("Setup token").fill(info.setupToken);
    await page.getByLabel("Workspace name").fill(workspaceName);
    await page.getByLabel("Email").fill("mobile-admin@example.test");
    await page.getByLabel("Handle").fill("mobile-admin");
    await page.getByLabel("Display name").fill("Mobile Admin");
    await page.getByLabel("Password").fill(uniquePassword("mobile-password"));
    await page.getByRole("button", { name: "Create Workspace" }).click();

    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" })).toBeVisible();
    await expect(page.getByRole("banner").getByText("Mobile Admin")).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(0);
  });
});
