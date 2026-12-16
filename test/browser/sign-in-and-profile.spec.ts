import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  startApp,
  uniquePassword,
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

test("routes /signin to setup when the deployment is not configured", async ({ page }) => {
  await withApp(async (app) => {
    const monitor = monitorPage(page, app);

    await page.goto(`${app.baseUrl}/signin`);
    await expect(page).toHaveURL(`${app.baseUrl}/setup`);
    await expect(page.getByRole("heading", { level: 1, name: "Set up your Workspace" })).toBeVisible();
    await expect(page.getByLabel("Setup token")).toBeVisible();

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("signs in with email and password, keeps the session across reload, and signs out", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "browser-signin@example.test";
    const handle = "browser-signin";
    const displayName = "Signin User";
    const password = uniquePassword("browser-signin");
    const workspaceName = "Sign-in Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email,
      handle,
      displayName,
      password,
    });
    expect(setup.response.status).toBe(201);

    // The initial session probe and the failed sign-in below return 401.
    const monitor = monitorPage(page, app, [401]);

    // Unauthenticated visitors to protected routes land on the sign-in screen,
    // which never leaks Workspace details.
    await page.goto(`${app.baseUrl}/channels/general/threads/42`);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByLabel("Password")).toBeVisible();
    await expect(page.locator("body")).not.toContainText(workspaceName);
    await expect(page.locator("body")).not.toContainText(email);

    // Client-side validation reports missing and malformed fields without a request.
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Email is required.")).toBeVisible();
    await expect(page.getByText("Password is required.")).toBeVisible();
    await page.getByLabel("Email").fill("not-an-email");
    await page.getByLabel("Password").fill("some-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Enter a valid email address.")).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);

    // Bad credentials get the generic failure and leave no session cookie.
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(uniquePassword("wrong"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toContainText(/email or password is incorrect/i);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    expect(
      (await page.context().cookies()).some((cookie) => cookie.name === "team_chat_session"),
    ).toBe(false);
    await expect(page.locator("body")).not.toContainText(workspaceName);

    // Correct credentials land in the authenticated shell.
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" })).toBeVisible();
    await expect(page.getByText(displayName)).toBeVisible();
    await expect(page.getByText(`@${handle}`)).toBeVisible();
    await expect(page.getByTestId("avatar-initials")).toHaveText("SU");

    // The session lives in the HttpOnly/SameSite cookie and survives a reload.
    const cookie = (await page.context().cookies()).find(
      (candidate) => candidate.name === "team_chat_session",
    );
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");

    await page.reload();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByText(displayName)).toBeVisible();

    // Already signed-in visitors to /signin are sent to the application.
    await page.goto(`${app.baseUrl}/signin`);
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();

    // Signing out clears the cookie and returns to sign-in; protected routes stay closed.
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    expect(
      (await page.context().cookies()).some((cookie) => cookie.name === "team_chat_session"),
    ).toBe(false);

    await page.goto(app.baseUrl);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(workspaceName);

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during sign-in").toEqual([]);
    expect(monitor.consoleErrors, "no console errors during sign-in").toEqual([]);
  });
});
