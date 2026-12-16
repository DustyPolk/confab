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
    // #general lists its Members, so identity assertions are scoped to the header.
    await expect(page.getByRole("banner").getByText(displayName)).toBeVisible();
    await expect(page.getByRole("banner").getByText(`@${handle}`)).toBeVisible();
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
    await expect(page.getByRole("banner").getByText(displayName)).toBeVisible();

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

test("edits display name and password from the profile surface and signs in with the new password", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "browser-profile@example.test";
    const handle = "browser-profile";
    const initialName = "Profile Person";
    const updatedName = "Ada Byron";
    const oldPassword = uniquePassword("browser-profile-old");
    const newPassword = uniquePassword("browser-profile-new");
    const workspaceName = "Profile Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email,
      handle,
      displayName: initialName,
      password: oldPassword,
    });
    expect(setup.response.status).toBe(201);

    // The initial session probe (401), the wrong current password (403), and
    // the rejected old-password sign-in (401) are expected HTTP errors.
    const monitor = monitorPage(page, app, [401, 403]);

    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(oldPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("banner").getByText(initialName)).toBeVisible();

    // Open the profile surface from the shell header.
    await page.getByRole("button", { name: /open profile/i }).click();
    const dialog = page.getByRole("dialog", { name: "Your profile" });
    await expect(dialog).toBeVisible();

    // Handle and email are shown read-only; only display name and passwords are editable.
    await expect(dialog.getByText(`@${handle}`)).toBeVisible();
    await expect(dialog.getByText(email)).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Handle" })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Email" })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toBeVisible();
    await expect(dialog.getByLabel("Current password")).toBeVisible();
    await expect(dialog.getByLabel("New password")).toBeVisible();

    // Invalid display names show inline errors without changing the shell.
    const displayNameInput = dialog.getByLabel("Display name");
    await displayNameInput.fill("");
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText("Display name is required.")).toBeVisible();
    await displayNameInput.fill("x".repeat(81));
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText(/80 characters or fewer/i)).toBeVisible();
    await expect(page.getByRole("banner").getByText(initialName)).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toHaveValue("x".repeat(81));

    // A valid display name updates the shell immediately (and the derived Avatar).
    await displayNameInput.fill(updatedName);
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText("Display name updated.")).toBeVisible();
    await expect(page.getByRole("banner").getByText(updatedName)).toBeVisible();
    await expect(page.getByTestId("avatar-initials")).toHaveText("AB");
    await expect(dialog.getByText(`@${handle}`)).toBeVisible();
    await expect(dialog.getByText(email)).toBeVisible();

    // A wrong current password shows a field error and changes nothing.
    await dialog.getByLabel("Current password").fill(uniquePassword("wrong-current"));
    await dialog.getByLabel("New password").fill(newPassword);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText("Current password is incorrect.")).toBeVisible();

    // A short new password is caught before any request.
    await dialog.getByLabel("Current password").fill(oldPassword);
    await dialog.getByLabel("New password").fill("short");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText("Password must be at least 12 characters.")).toBeVisible();

    // A valid password change succeeds, clears the fields, and keeps the session.
    await dialog.getByLabel("New password").fill(newPassword);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText(/password changed/i)).toBeVisible();
    await expect(dialog.getByLabel("Current password")).toHaveValue("");
    await expect(dialog.getByLabel("New password")).toHaveValue("");

    // Closing and reloading keeps the updated display name and signed-in session.
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("banner").getByText(updatedName)).toBeVisible();
    await expect(page.getByTestId("avatar-initials")).toHaveText("AB");

    // Sign out; the old password fails and the new password signs in.
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(oldPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toContainText(/email or password is incorrect/i);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Password").fill(newPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("banner").getByText(updatedName)).toBeVisible();
    await expect(page.getByRole("banner").getByText(`@${handle}`)).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail during profile editing").toEqual([]);
    expect(monitor.consoleErrors, "no console errors during profile editing").toEqual([]);
  });
});

test("renders sign-in and the profile surface without horizontal overflow at mobile width", async ({
  page,
}) => {
  await withApp(async (app) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const email = "mobile-profile@example.test";
    const password = uniquePassword("mobile-profile");
    const workspaceName = "Mobile Profile Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email,
      handle: "mobile-profile",
      displayName: "Mobile Person",
      password,
    });
    expect(setup.response.status).toBe(201);
    const monitor = monitorPage(page, app, [401]);
    const horizontalOverflow = (): Promise<number> =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

    await page.goto(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page.getByLabel("Email")).toBeVisible();
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("banner").getByText("Mobile Person")).toBeVisible();
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    await page.getByRole("button", { name: /open profile/i }).click();
    const dialog = page.getByRole("dialog", { name: "Your profile" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Change password" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
