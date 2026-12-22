import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  startApp,
  uniquePassword,
  type RunningApp,
} from "../harness";
import {
  openPhoneHome,
  expectSignedInIdentity,
  openProfileDialog,
  signOutThroughUi,
  recordFailedRequests,
} from "./support";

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
  recordFailedRequests(page, monitor.failedRequests);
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
      (await page.context().cookies()).some((cookie) => cookie.name === "confab_session"),
    ).toBe(false);
    await expect(page.locator("body")).not.toContainText(workspaceName);

    // Correct credentials land in the authenticated shell.
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" })).toBeVisible();
    await expectSignedInIdentity(page, displayName, handle);
    await expect(page.getByTestId("avatar-initials")).toHaveText("SU");

    // The session lives in the HttpOnly/SameSite cookie and survives a reload.
    const cookie = (await page.context().cookies()).find(
      (candidate) => candidate.name === "confab_session",
    );
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");

    await page.reload();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expectSignedInIdentity(page, displayName, handle);

    // Already signed-in visitors to /signin are sent to the application.
    await page.goto(`${app.baseUrl}/signin`);
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();

    // Signing out clears the cookie and returns to sign-in; protected routes stay closed.
    await signOutThroughUi(page);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    expect(
      (await page.context().cookies()).some((cookie) => cookie.name === "confab_session"),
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
    await expectSignedInIdentity(page, initialName, handle);

    // Open the profile surface from the Account menu.
    const dialog = await openProfileDialog(page);

    // Handle and email are shown read-only; only display name is editable on the Profile tab,
    // and the password form lives cleanly under the Password tab.
    await expect(dialog.getByText(`@${handle}`)).toBeVisible();
    await expect(dialog.getByText(email)).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Handle" })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Email" })).toHaveCount(0);
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Profile", selected: true })).toBeVisible();
    await expect(dialog.getByRole("tab", { name: "Password", selected: false })).toBeVisible();

    // Invalid display names show inline errors without changing the shell.
    const displayNameInput = dialog.getByLabel("Display name");
    await displayNameInput.fill("");
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText("Display name is required.")).toBeVisible();
    await displayNameInput.fill("x".repeat(81));
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText(/80 characters or fewer/i)).toBeVisible();
    await expectSignedInIdentity(page, initialName, handle);
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toHaveValue("x".repeat(81));

    // A valid display name updates the shell immediately (and the derived Avatar).
    await displayNameInput.fill(updatedName);
    await dialog.getByRole("button", { name: "Save display name" }).click();
    await expect(dialog.getByText("Display name updated.")).toBeVisible();
    await expectSignedInIdentity(page, updatedName, handle);
    await expect(page.getByTestId("avatar-initials")).toHaveText("AB");
    await expect(dialog.getByText(`@${handle}`)).toBeVisible();
    await expect(dialog.getByText(email)).toBeVisible();

    // Switch to the Password tab to change password.
    await dialog.getByRole("tab", { name: "Password" }).click();
    await expect(dialog.getByLabel("Current password")).toBeVisible();
    await expect(dialog.getByLabel("New password")).toBeVisible();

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
    await expectSignedInIdentity(page, updatedName, handle);
    await expect(page.getByTestId("avatar-initials")).toHaveText("AB");

    // Sign out; the old password fails and the new password signs in.
    await signOutThroughUi(page);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(oldPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toContainText(/email or password is incorrect/i);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await page.getByLabel("Password").fill(newPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expectSignedInIdentity(page, updatedName, handle);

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
    await openPhoneHome(page);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expectSignedInIdentity(page, "Mobile Person", "mobile-profile");
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    const dialog = await openProfileDialog(page);
    await expect(dialog.getByRole("textbox", { name: "Display name" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Upload image" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    await dialog.getByRole("tab", { name: "Password" }).click();
    await expect(dialog.getByRole("button", { name: "Change password" })).toBeVisible();
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);

    await dialog.getByRole("tab", { name: "Devices" }).click();
    await expect(dialog.getByRole("button", { name: "Sign out this device" })).toBeVisible();
    for (const width of [375, 320]) {
      await page.setViewportSize({ width, height: 812 });
      expect(await horizontalOverflow()).toBeLessThanOrEqual(0);
      for (const tab of await dialog.getByRole("tab").all()) {
        await expect(tab).toBeInViewport({ ratio: 1 });
      }
      const [box, tabs] = [
        (await dialog.boundingBox())!,
        (await dialog.getByRole("tab", { name: "Notifications" }).boundingBox())!,
      ];
      expect(tabs.x + tabs.width).toBeLessThanOrEqual(box.x + box.width);
    }

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("uploads, crops, persists, and removes a custom User Avatar in the profile modal", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "avatar-e2e@example.test";
    const password = uniquePassword("avatar-e2e");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Avatar E2E Workspace",
      email,
      handle: "avatar-user",
      displayName: "Ada Lovelace",
      password,
    });
    expect(setup.response.status).toBe(201);

    // Seed one message by Ada so we can verify live Avatar reflection on open timeline messages.
    const adminBody = setup.response.json<{ generalChannel: { id: string } }>();
    const seedMsg = await setup.client.post(
      `/api/conversations/${encodeURIComponent(adminBody.generalChannel.id)}/messages`,
      { json: { body: "Hello with my Avatar!", clientMessageId: "seed-avatar-msg" } },
    );
    expect(seedMsg.status).toBe(201);

    const monitor = monitorPage(page, app, [401]);

    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByText("Hello with my Avatar!")).toBeVisible();
    await expect(page.getByTestId("avatar-initials")).toHaveAttribute("data-has-image", "false");

    const dialog = await openProfileDialog(page);

    // Reject an SVG candidate client-side before opening the cropper.
    await dialog.getByTestId("avatar-file-input").setInputFiles({
      name: "bad.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    });
    await expect(dialog.getByRole("alert")).toContainText(/PNG, JPEG, or WebP/i);
    await expect(dialog.getByTestId("avatar-cropper")).toHaveCount(0);

    // Generate a real 32x32 PNG buffer in the browser via canvas, then feed it to the file input.
    const pngBase64 = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 48;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#1d9bd1";
      ctx.fillRect(0, 0, 64, 48);
      ctx.fillStyle = "#f2c744";
      ctx.fillRect(16, 12, 32, 24);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });

    await dialog.getByTestId("avatar-file-input").setInputFiles({
      name: "portrait.png",
      mimeType: "image/png",
      buffer: Buffer.from(pngBase64, "base64"),
    });

    // Interactive cropper opens with zoom slider and Save avatar button.
    const cropper = dialog.getByTestId("avatar-cropper");
    await expect(cropper).toBeVisible();
    await cropper.getByLabel("Zoom").fill("1.5");
    await cropper.getByRole("button", { name: "Save avatar" }).click();

    await expect(cropper).toHaveCount(0);
    await expect(dialog.getByText("Avatar updated.")).toBeVisible();
    await expect(dialog.getByTestId("profile-avatar")).toHaveAttribute("data-has-image", "true");
    await expect(dialog.getByTestId("remove-avatar-button")).toBeVisible();

    // Live reflection immediately updates both the rail Avatar and Ada's existing Message behind the modal.
    await expect(page.getByTestId("avatar-initials")).toHaveAttribute("data-has-image", "true");
    await expect(
      page.getByTestId("message-author-avatar").first(),
    ).toHaveAttribute("data-has-image", "true");

    // Close modal and reload — uploaded Avatar persists and loads cleanly.
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.reload();
    await expect(page.getByTestId("avatar-initials")).toHaveAttribute("data-has-image", "true");
    const railImg = page.getByTestId("avatar-initials").locator("img");
    await expect(railImg).toBeVisible();
    const naturalWidth = await railImg.evaluate((el: HTMLImageElement) => el.naturalWidth);
    expect(naturalWidth).toBeGreaterThan(0);

    // Reopen modal and remove the Avatar -> reverts to initials across rail and timeline.
    const reopened = await openProfileDialog(page);
    await reopened.getByTestId("remove-avatar-button").click();
    await expect(reopened.getByText("Avatar removed.")).toBeVisible();
    await expect(reopened.getByTestId("profile-avatar")).toHaveAttribute("data-has-image", "false");
    await expect(reopened.getByTestId("profile-avatar")).toHaveText("AL");
    await expect(page.getByTestId("avatar-initials")).toHaveAttribute("data-has-image", "false");
    await expect(page.getByTestId("avatar-initials")).toHaveText("AL");

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("lists where a Member is signed in and signs a device out", async ({ page, browser }) => {
  await withApp(async (app) => {
    const email = "devices@example.test";
    const password = uniquePassword("devices");
    expect((await completeFirstRunSetup(app, { email, password })).response.status).toBe(201);
    const signIn = async (target: Page): Promise<void> => {
      await target.goto(`${app.baseUrl}/signin`);
      await target.getByLabel("Email").fill(email);
      await target.getByLabel("Password").fill(password);
      await target.getByRole("button", { name: "Sign in" }).click();
      await expect(target).toHaveURL(`${app.baseUrl}/`);
    };
    const otherContext = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
    });
    try {
      const other = await otherContext.newPage();
      await signIn(other);
      await signIn(page);

      const dialog = await openProfileDialog(page);
      await dialog.getByRole("tab", { name: "Devices" }).click();
      await expect(dialog.getByRole("heading", { name: "Where you're signed in" })).toBeVisible();
      const devices = dialog.getByRole("list", { name: "Signed-in devices" }).getByRole("listitem");
      // The setup session, the other browser, and this one, which comes first.
      await expect(devices).toHaveCount(3);
      await expect(devices.first()).toContainText("This device");
      await expect(devices.filter({ hasText: "This device" })).toHaveCount(1);

      // The other browser returns to the sign-in page by itself.
      await dialog.getByRole("button", { name: "Sign out Firefox on Windows" }).click();
      await expect(dialog.getByText("Signed out Firefox on Windows.")).toBeVisible();
      await expect(devices).toHaveCount(2);
      await expect(other).toHaveURL(`${app.baseUrl}/signin`);

      await dialog.getByRole("button", { name: "Sign out this device" }).click();
      await expect(page).toHaveURL(`${app.baseUrl}/signin`);
      expect((await page.context().cookies()).some(({ name }) => name === "confab_session")).toBe(false);
    } finally {
      await otherContext.close();
    }
  });
});
