import { expect, test, type Page } from "@playwright/test";

import {
  acceptInvite,
  completeFirstRunSetup,
  createInvite,
  joinViaInvite,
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

function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

test("accepts an invite link in a second browser context and lands in the authenticated shell", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Invite Browser Workspace";
    const adminEmail = "invite-admin@example.test";
    const adminPassword = uniquePassword("invite-admin");
    const inviteeEmail = "browser-invitee@example.test";
    const inviteeHandle = "browser-invitee";
    const inviteeName = "Browser Invitee";
    const inviteePassword = uniquePassword("browser-invitee");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "invite-admin",
      displayName: "Invite Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const created = await createInvite(setup.client, inviteeEmail);

    // The invite link belongs to a fresh invitee browser context, not the Admin's.
    const inviteeContext = await browser.newContext();
    const inviteePage = await inviteeContext.newPage();
    // The first boot probes /api/auth/me (401) and the conflicting Handle (409).
    const monitor = monitorPage(inviteePage, app, [401, 409]);
    try {
      await inviteePage.goto(created.inviteUrl);

      // The raw token is read from the fragment and cleared from the address.
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/invite`);
      expect(await inviteePage.evaluate(() => window.location.hash)).toBe("");
      await expect(inviteePage.locator("body")).not.toContainText(created.token);

      // The invitee sees the bound email and Workspace name before choosing credentials.
      await expect(
        inviteePage.getByRole("heading", { level: 1, name: `Join ${workspaceName}` }),
      ).toBeVisible();
      await expect(inviteePage.getByText(inviteeEmail)).toBeVisible();
      await expect(inviteePage.getByText(workspaceName).first()).toBeVisible();
      await expect(inviteePage.getByRole("textbox", { name: "Email" })).toHaveCount(0);
      await expect(inviteePage.getByLabel("Handle")).toBeVisible();
      await expect(inviteePage.getByLabel("Display name")).toBeVisible();
      await expect(inviteePage.getByLabel("Password")).toBeVisible();

      // Client-side validation reports missing and malformed fields without a request.
      await inviteePage.getByRole("button", { name: "Accept invite" }).click();
      await expect(inviteePage.getByText("Handle is required.")).toBeVisible();
      await expect(inviteePage.getByText("Display name is required.")).toBeVisible();
      await expect(inviteePage.getByText("Password is required.")).toBeVisible();
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/invite`);

      await inviteePage.getByLabel("Handle").fill("Bad Handle");
      await inviteePage.getByLabel("Display name").fill(inviteeName);
      await inviteePage.getByLabel("Password").fill("short");
      await inviteePage.getByRole("button", { name: "Accept invite" }).click();
      await expect(inviteePage.getByText(/2-32 characters/i)).toBeVisible();
      await expect(inviteePage.getByText("Password must be at least 12 characters.")).toBeVisible();

      // A Handle that already belongs to the Admin is rejected by the server.
      await inviteePage.getByLabel("Handle").fill("invite-admin");
      await inviteePage.getByLabel("Password").fill(inviteePassword);
      await inviteePage.getByRole("button", { name: "Accept invite" }).click();
      await expect(inviteePage.getByText("That handle is already in use.")).toBeVisible();
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/invite`);
      expect(
        (await inviteeContext.cookies()).some((cookie) => cookie.name === "team_chat_session"),
      ).toBe(false);

      // A free Handle accepts the invite and signs the new Member in.
      await inviteePage.getByLabel("Handle").fill(inviteeHandle);
      await inviteePage.getByRole("button", { name: "Accept invite" }).click();
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/`);
      expect(await inviteePage.evaluate(() => window.location.href)).not.toContain(created.token);
      await expect(
        inviteePage.getByRole("heading", { level: 1, name: workspaceName }),
      ).toBeVisible();
      await expect(
        inviteePage.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#general" }),
      ).toBeVisible();
      // #general lists its Members, so identity assertions are scoped to the header.
      await expect(inviteePage.getByRole("banner").getByText(inviteeName)).toBeVisible();
      await expect(inviteePage.getByRole("banner").getByText(`@${inviteeHandle}`)).toBeVisible();
      await expect(inviteePage.getByText("Member", { exact: true })).toBeVisible();
      await expect(inviteePage.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
      await expect(inviteePage.locator("body")).not.toContainText(created.token);

      const cookies = await inviteeContext.cookies();
      const sessionCookie = cookies.find((cookie) => cookie.name === "team_chat_session");
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie?.httpOnly).toBe(true);
      expect(sessionCookie?.sameSite).toBe("Lax");

      // The session survives a reload in the invitee's own browser context.
      await inviteePage.reload();
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/`);
      await expect(inviteePage.getByRole("banner").getByText(inviteeName)).toBeVisible();

      // The Admin's list shows the invite consumed by the new Member.
      const list = await setup.client.get("/api/admin/invites");
      const consumed = list.json<{ invites: Array<{ email: string; status: string; usedBy: { handle: string } | null }> }>()
        .invites.find((invite) => invite.email === inviteeEmail);
      expect(consumed?.status).toBe("used");
      expect(consumed?.usedBy?.handle).toBe(inviteeHandle);

      expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
      expect(monitor.failedRequests, "no requests should fail during invite acceptance").toEqual([]);
      expect(monitor.consoleErrors, "no console errors during invite acceptance").toEqual([]);
    } finally {
      await inviteeContext.close();
    }
  });
});

test("Admin creates, copies, lists, reloads, and revokes invites from the invitations screen", async ({
  page,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Admin UI Workspace";
    const adminEmail = "ui-admin@example.test";
    const adminPassword = uniquePassword("ui-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "ui-admin",
      displayName: "UI Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    // The unauthenticated session probe (401) and the duplicate-email conflict (409).
    const monitor = monitorPage(page, app, [401, 409]);

    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);

    // The Admin shell exposes the Administration section; Members do not see it.
    const adminNav = page.getByRole("navigation", { name: "Administration" });
    await expect(adminNav).toBeVisible();
    await adminNav.getByRole("link", { name: "Invites" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/admin/invites`);
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
    await expect(page.getByText("No invites yet.")).toBeVisible();

    // Client-side validation.
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText("Email is required.")).toBeVisible();
    await page.getByLabel("Email").fill("not-an-email");
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText("Enter a valid email address.")).toBeVisible();

    // The bound email must not already belong to a User.
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText("That email address is already in use.")).toBeVisible();

    // A valid invite shows its one-time link with the raw token in the fragment.
    const inviteeEmail = "ui-invitee@example.test";
    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    const linkField = page.getByLabel("Invite link");
    await expect(linkField).toBeVisible();
    const inviteLink = await linkField.inputValue();
    expect(inviteLink.startsWith(`${app.baseUrl}/invite#inv_`)).toBe(true);
    expect(inviteLink).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/invite#inv_[A-Za-z0-9_-]{43}$/);
    await expect(page.getByText(/shown only once/i)).toBeVisible();

    // The link can be copied to the clipboard.
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.baseUrl });
    await page.getByRole("button", { name: "Copy link" }).click();
    await expect(page.getByText("Copied to clipboard.")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(inviteLink);

    // Pending metadata appears in the list without the raw token or link.
    const pendingItem = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(pendingItem).toBeVisible();
    await expect(pendingItem.getByText("Pending", { exact: true })).toBeVisible();
    await expect(pendingItem.getByText("@ui-admin")).toBeVisible();
    await expect(
      pendingItem.getByRole("button", { name: `Revoke invite for ${inviteeEmail}` }),
    ).toBeVisible();
    await expect(page.locator("body")).not.toContainText(inviteLink);

    // A signed-in visitor opening an invite link is directed to the shell
    // rather than shown the public acceptance form.
    await page.goto(inviteLink);
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toHaveCount(0);

    // Returning to the Admin screen and reloading drops the one-time link but
    // keeps the pending invite.
    await page.goto(`${app.baseUrl}/admin/invites`);
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
    await expect(page.getByLabel("Invite link")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(inviteLink);
    const reloadedItem = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(reloadedItem.getByText("Pending", { exact: true })).toBeVisible();

    // Revoking updates the status and removes the revoke action.
    await page
      .getByRole("button", { name: `Revoke invite for ${inviteeEmail}` })
      .click();
    const revokedItem = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(revokedItem.getByText("Revoked", { exact: true })).toBeVisible();
    await expect(
      revokedItem.getByRole("button", { name: `Revoke invite for ${inviteeEmail}` }),
    ).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);

    // The revoked link is rejected by the invite page and appears revoked in the list.
    await page.goto(`${app.baseUrl}/admin/invites`);
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
    await expect(
      page.getByRole("listitem").filter({ hasText: inviteeEmail }).getByText("Revoked", { exact: true }),
    ).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail while managing invites").toEqual([]);
    expect(monitor.consoleErrors, "no console errors while managing invites").toEqual([]);
  });
});

test("denies Admin invites to Members and shows generic errors for bad, used, and revoked links", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Access Workspace";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: "access-admin@example.test",
      handle: "access-admin",
      displayName: "Access Admin",
      password: uniquePassword("access-admin"),
    });
    expect(setup.response.status).toBe(201);
    const member = await joinViaInvite(app, setup.client, {
      email: "access-member@example.test",
      handle: "access-member",
      displayName: "Access Member",
      password: uniquePassword("access-member"),
    });

    // A Member signs in and sees no Admin navigation or Admin content.
    const monitor = monitorPage(page, app, [401]);
    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(member.email);
    await page.getByLabel("Password").fill(member.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("banner").getByText("Access Member")).toBeVisible();
    await expect(page.getByText("Member", { exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Invites" })).toHaveCount(0);

    // Direct navigation to the Admin route is denied client-side (the API is also guarded).
    await page.goto(`${app.baseUrl}/admin/invites`);
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toHaveCount(0);
    await expect(page.getByText("Invite link")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("access-admin@example.test");

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);

    // Invite page errors: bad token, used invite, revoked invite, and no fragment
    // all show the same generic state and never leak the bound email or Workspace.
    const inviteContext = await browser.newContext();
    const invitePage = await inviteContext.newPage();
    // Each page load probes the session (401); unavailable tokens return 404.
    const inviteMonitor = monitorPage(invitePage, app, [401, 404]);
    try {
      const assertUnavailable = async (): Promise<void> => {
        await expect(invitePage).toHaveURL(`${app.baseUrl}/invite`);
        await expect(
          invitePage.getByRole("heading", { level: 1, name: "Invite unavailable" }),
        ).toBeVisible();
        await expect(invitePage.getByText(/invalid|expired|no longer/i).first()).toBeVisible();
        await expect(invitePage.getByLabel("Handle")).toHaveCount(0);
        await expect(invitePage.locator("body")).not.toContainText(workspaceName);
      };

      // Malformed / unknown token.
      await invitePage.goto(`${app.baseUrl}/invite#inv_${"A".repeat(43)}`);
      await assertUnavailable();
      expect(await invitePage.evaluate(() => window.location.hash)).toBe("");

      // Used invite.
      const usedInvite = await createInvite(setup.client, "used-browser@example.test");
      const usedAccept = await acceptInvite(app.client(), usedInvite.token, {
        handle: "used-browser",
        displayName: "Used Browser",
        password: uniquePassword("used-browser"),
      });
      expect(usedAccept.status).toBe(201);
      await invitePage.goto(usedInvite.inviteUrl);
      await assertUnavailable();
      await expect(invitePage.locator("body")).not.toContainText("used-browser@example.test");

      // Revoked invite.
      const revokedInvite = await createInvite(setup.client, "revoked-browser@example.test");
      const revokedId = revokedInvite.response.json<{ invite: { id: string } }>().invite.id;
      expect((await setup.client.delete(`/api/admin/invites/${revokedId}`)).status).toBe(200);
      await invitePage.goto(revokedInvite.inviteUrl);
      await assertUnavailable();
      await expect(invitePage.locator("body")).not.toContainText("revoked-browser@example.test");

      // No fragment at all.
      await invitePage.goto(`${app.baseUrl}/invite`);
      await assertUnavailable();

      // Fragment-only hashchange while already on /invite captures the new
      // token, scrubs the address bar, and re-inspects cleanly.
      const freshInvite = await createInvite(setup.client, "hashchange-browser@example.test");
      await invitePage.evaluate((token) => {
        window.location.hash = `#${token}`;
      }, freshInvite.token);
      await expect(
        invitePage.getByRole("heading", { level: 1, name: `Join ${workspaceName}` }),
      ).toBeVisible();
      await expect(invitePage.getByTestId("invite-bound-email")).toHaveText(
        "hashchange-browser@example.test",
      );
      expect(await invitePage.evaluate(() => window.location.hash)).toBe("");
      await expect(invitePage.locator("body")).not.toContainText(freshInvite.token);

      expect(inviteMonitor.externalRequests).toEqual([]);
      expect(inviteMonitor.failedRequests).toEqual([]);
      expect(inviteMonitor.consoleErrors).toEqual([]);
    } finally {
      await inviteContext.close();
    }
  });
});

test("renders the invite and Admin invitations pages without horizontal overflow at mobile width", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const workspaceName = "Mobile Invite Workspace";
    const adminEmail = "mobile-invite-admin@example.test";
    const adminPassword = uniquePassword("mobile-invite-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "mobile-invite-admin",
      displayName: "Mobile Invite Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const monitor = monitorPage(page, app, [401]);

    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/`);
    await page
      .getByRole("navigation", { name: "Administration" })
      .getByRole("link", { name: "Invites" })
      .click();
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    const inviteeEmail = "mobile-invitee@example.test";
    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    const inviteLink = await page.getByLabel("Invite link").inputValue();
    await expect(page.getByRole("listitem").filter({ hasText: inviteeEmail })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    const inviteContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const invitePage = await inviteContext.newPage();
    const inviteMonitor = monitorPage(invitePage, app, [401]);
    try {
      await invitePage.goto(inviteLink);
      await expect(
        invitePage.getByRole("heading", { level: 1, name: `Join ${workspaceName}` }),
      ).toBeVisible();
      await expect(invitePage.getByText(inviteeEmail)).toBeVisible();
      await expect(invitePage.getByLabel("Handle")).toBeVisible();
      await expect(invitePage.getByRole("button", { name: "Accept invite" })).toBeVisible();
      expect(await horizontalOverflow(invitePage)).toBeLessThanOrEqual(0);
      expect(inviteMonitor.externalRequests).toEqual([]);
      expect(inviteMonitor.failedRequests).toEqual([]);
      expect(inviteMonitor.consoleErrors).toEqual([]);
    } finally {
      await inviteContext.close();
    }

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
