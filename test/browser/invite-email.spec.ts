import { expect, test, type Page, type Request } from "@playwright/test";

import { completeFirstRunSetup, startApp, uniquePassword, type HttpClient, type RunningApp } from "../harness";
import { SMTP_PASSWORD, startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import { linkInMail, mailTo, waitForMailTo } from "../harness/received-mail";
import { horizontalOverflow, monitorPage, signInThroughUi } from "./support";

// The tests share what beforeAll starts, so they run in one worker.
test.describe.configure({ mode: "default" });

const ADMIN = {
  workspaceName: "Mailroom",
  email: "mail-admin@example.test",
  handle: "mail-admin",
  displayName: "Mail Admin",
  password: uniquePassword("mail-admin"),
} as const;

let fixtures: MailFixtures;

test.beforeAll(async () => {
  fixtures = await startMailFixtures();
});

test.afterAll(async () => {
  await fixtures?.stop();
});

async function withMailApp(
  fn: (app: RunningApp, admin: HttpClient) => Promise<void>,
  envOverrides: Record<string, string> = {},
): Promise<void> {
  const app = await startApp({
    env: fixtures.env(undefined, envOverrides),
    mail: { trustedCaPem: fixtures.pki.caPem },
  });
  try {
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    await fn(app, setup.client);
  } finally {
    await app.stop();
  }
}

async function openInvites(page: Page, app: RunningApp): Promise<void> {
  await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
  await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Invites" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();
}

test("Admin invites someone by email, and the invitee follows the emailed link to join", async ({
  page,
  browser,
}) => {
  await withMailApp(async (app) => {
    const monitor = monitorPage(page, app, [401]);
    await openInvites(page, app);
    await expect(page.getByText(/Each invite is emailed to the address it is bound to/)).toBeVisible();

    const inviteeEmail = "emailed-invitee@example.test";
    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByRole("status").filter({ hasText: `Emailed to ${inviteeEmail}.` })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Invite created" })).toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("invite-created-heading");
    const shownLink = await page.getByLabel("Invite link").inputValue();
    await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
    const pending = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(pending.getByText("Pending", { exact: true })).toBeVisible();
    await expect(pending.getByRole("button", { name: `Resend invite to ${inviteeEmail}` })).toBeVisible();

    const [mail] = await waitForMailTo(fixtures.smtp, inviteeEmail);
    if (mail === undefined) {
      throw new Error("no mail was received");
    }
    expect(mail.subject).toBe("You are invited to join Mailroom on Confab");
    const emailedLink = linkInMail(mail);
    expect(emailedLink).toBe(shownLink);
    expect(new URL(emailedLink).origin).toBe(app.baseUrl);
    const token = new URL(emailedLink).hash.slice(1);

    const inviteeContext = await browser.newContext();
    const inviteePage = await inviteeContext.newPage();
    const requests: Request[] = [];
    inviteePage.on("request", (request) => requests.push(request));
    const inviteeMonitor = monitorPage(inviteePage, app, [401]);
    try {
      await inviteePage.goto(emailedLink);
      await expect(inviteePage.getByRole("heading", { level: 1, name: "Join Mailroom" })).toBeVisible();
      await expect(inviteePage.getByText(inviteeEmail)).toBeVisible();
      await inviteePage.getByLabel("Handle").fill("emailed-invitee");
      await inviteePage.getByLabel("Display name").fill("Emailed Invitee");
      await inviteePage.getByLabel("Password").fill(uniquePassword("emailed"));
      await inviteePage.getByRole("button", { name: "Accept invite" }).click();
      await expect(inviteePage).toHaveURL(`${app.baseUrl}/`);
      await expect(inviteePage.getByRole("heading", { level: 1, name: "Mailroom" })).toBeVisible();

      await expect.poll(() => requests.length).toBeGreaterThan(0);
      expect(requests.map((request) => request.url()).filter((url) => url.includes(token))).toEqual([]);
      // Asked for only here: an answer still awaited when the page closes fails the test.
      const headers = await Promise.all(requests.map((request) => request.allHeaders()));
      expect(headers.filter(({ referer }) => referer?.includes(token))).toEqual([]);
      expect(app.logs.combined.text).not.toContain(token);
      expect(inviteeMonitor.externalRequests).toEqual([]);
      expect(inviteeMonitor.consoleErrors).toEqual([]);
    } finally {
      await inviteeContext.close();
    }

    await page.reload();
    await expect(
      page.getByRole("listitem").filter({ hasText: inviteeEmail }).getByText("Used", { exact: false }).first(),
    ).toBeVisible();

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("Admin resends a pending invite: the old emailed link stops working and the new one works", async ({
  page,
  browser,
}) => {
  await withMailApp(async (app) => {
    await openInvites(page, app);
    const inviteeEmail = "resent-invitee@example.test";
    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByRole("status").filter({ hasText: `Emailed to ${inviteeEmail}.` })).toBeVisible();
    await page.getByRole("button", { name: "Dismiss" }).click();

    await page.getByRole("button", { name: `Resend invite to ${inviteeEmail}` }).click();
    await expect(page.getByRole("heading", { name: "Invite resent" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Invite resent" })).toBeFocused();
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("invite-created-heading");
    await expect(page.getByText(/The previous link no longer works/)).toBeVisible();
    const mails = await waitForMailTo(fixtures.smtp, inviteeEmail, { count: 2 });
    expect(mails).toHaveLength(2);
    const [oldMail, newMail] = mails;
    if (oldMail === undefined || newMail === undefined) {
      throw new Error("missing mail");
    }

    const items = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(items.getByText("Pending", { exact: true })).toHaveCount(1);
    await expect(items.getByText("Revoked", { exact: true })).toHaveCount(1);

    const context = await browser.newContext();
    try {
      const old = await context.newPage();
      await old.goto(linkInMail(oldMail));
      await expect(old.getByRole("heading", { level: 1, name: "Invite unavailable" })).toBeVisible();
      const fresh = await context.newPage();
      await fresh.goto(linkInMail(newMail));
      await expect(fresh.getByRole("heading", { level: 1, name: "Join Mailroom" })).toBeVisible();
    } finally {
      await context.close();
    }
  });
});

test("a link that was not emailed cannot be replaced: Create and Resend wait until it is copied or dismissed", async ({
  page,
}) => {
  await withMailApp(
    async (app, admin) => {
      const other = "other-pending@example.test";
      expect((await admin.post("/api/admin/invites", { json: { email: other } })).status).toBe(201);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.baseUrl });
      await openInvites(page, app);

      await page.getByLabel("Email").fill("first-link@example.test");
      await page.getByRole("button", { name: "Create invite" }).click();
      await expect(page.getByRole("heading", { name: "Invite created, but the email was not sent" })).toBeVisible();
      const firstLink = await page.getByLabel("Invite link").inputValue();

      await page.getByRole("textbox", { name: "Email", exact: true }).fill("second-link@example.test");
      await expect(page.getByRole("button", { name: "Create invite" })).toBeDisabled();
      await expect(page.getByRole("button", { name: `Resend invite to ${other}` })).toBeDisabled();
      await expect(page.getByText(/until you copy or dismiss this link/)).toBeVisible();
      expect(await page.getByLabel("Invite link").inputValue()).toBe(firstLink);

      await page.getByRole("button", { name: "Copy link" }).click();
      await expect(page.getByText("Copied to clipboard.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Create invite" })).toBeEnabled();
      await expect(page.getByRole("button", { name: `Resend invite to ${other}` })).toBeEnabled();

      await page.getByRole("button", { name: `Resend invite to ${other}` }).click();
      await expect(page.getByRole("heading", { name: "Invite resent, but the email was not sent" })).toBeVisible();
      expect(await page.getByLabel("Invite link").inputValue()).not.toBe(firstLink);

      await expect(page.getByRole("button", { name: "Create invite" })).toBeDisabled();
      await page.getByRole("button", { name: "Dismiss" }).click();
      await expect(page.getByRole("button", { name: "Create invite" })).toBeEnabled();
    },
    { SMTP_PASSWORD: "not-the-password" },
  );
});

test("after an invite is emailed the Admin can invite the next person without dismissing anything", async ({
  page,
}) => {
  await withMailApp(async (app) => {
    await openInvites(page, app);

    await page.getByLabel("Email").fill("batch-one@example.test");
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText("Emailed to batch-one@example.test.")).toBeVisible();
    await expect(page.getByText(/until you copy or dismiss this link/)).toHaveCount(0);

    await page.getByLabel("Email").fill("batch-two@example.test");
    await expect(page.getByRole("button", { name: "Create invite" })).toBeEnabled();
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText("Emailed to batch-two@example.test.")).toBeVisible();
    await expect.poll(() => mailTo(fixtures.smtp, "batch-two@example.test").length).toBe(1);
  });
});

test("while one send is in flight no other send can start", async ({ page }) => {
  await withMailApp(async (app, admin) => {
    const other = "in-flight-other@example.test";
    expect((await admin.post("/api/admin/invites", { json: { email: other } })).status).toBe(201);
    await openInvites(page, app);

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/admin/invites", async (route) => {
      if (route.request().method() === "POST") {
        await held;
      }
      await route.continue();
    });

    await page.getByLabel("Email").fill("in-flight-new@example.test");
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByRole("button", { name: "Creating…" })).toBeDisabled();
    await expect(page.getByRole("button", { name: `Resend invite to ${other}` })).toBeDisabled();
    release();
    await expect(page.getByRole("heading", { name: "Invite created" })).toBeVisible();
  });
});

test("when the create request fails after the server made the invite, the page says so and shows the invite", async ({
  page,
}) => {
  await withMailApp(async (app) => {
    await openInvites(page, app);
    const inviteeEmail = "dropped-response@example.test";
    await page.route("**/api/admin/invites", async (route) => {
      if (route.request().method() === "POST") {
        await route.fetch();
        await route.abort("connectionreset");
        return;
      }
      await route.continue();
    });

    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();

    await expect(page.getByRole("alert").filter({ hasText: "the invite may have been created and emailed" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Check it before trying again" })).toBeVisible();
    await expect(page.getByText("Could not create the invite")).toHaveCount(0);
    await expect(page.getByText("Could not reach the server")).toHaveCount(0);
    const created = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(created.getByText("Pending", { exact: true })).toBeVisible();
    await expect(created.getByRole("button", { name: `Resend invite to ${inviteeEmail}` })).toBeVisible();
    expect(mailTo(fixtures.smtp, inviteeEmail)).toHaveLength(1);
  });
});

test("when the resend request fails after the server replaced the link, the page says so and shows the new list", async ({
  page,
}) => {
  await withMailApp(async (app) => {
    await openInvites(page, app);
    const inviteeEmail = "dropped-resend@example.test";
    await page.getByLabel("Email").fill(inviteeEmail);
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByRole("status").filter({ hasText: `Emailed to ${inviteeEmail}.` })).toBeVisible();
    await page.getByRole("button", { name: "Dismiss" }).click();

    await page.route("**/api/admin/invites/*/resend", async (route) => {
      await route.fetch();
      await route.abort("connectionreset");
    });
    await page.getByRole("button", { name: `Resend invite to ${inviteeEmail}` }).click();

    await expect(page.getByRole("alert").filter({ hasText: "the invite may have been resent" })).toBeVisible();
    const items = page.getByRole("listitem").filter({ hasText: inviteeEmail });
    await expect(items.getByText("Revoked", { exact: true })).toHaveCount(1);
    await expect(items.getByText("Pending", { exact: true })).toHaveCount(1);
  });
});

test("when the email cannot be sent the invite still exists and the Admin is told to copy the link", async ({
  page,
}) => {
  await withMailApp(
    async (app) => {
      const monitor = monitorPage(page, app, [401]);
      await openInvites(page, app);
      const inviteeEmail = "unlucky-invitee@example.test";
      await page.getByLabel("Email").fill(inviteeEmail);
      await page.getByRole("button", { name: "Create invite" }).click();

      await expect(page.getByRole("heading", { name: "Invite created, but the email was not sent" })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "The mail server rejected the sign-in." })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "SMTP_USERNAME" })).toBeVisible();
      const link = await page.getByLabel("Invite link").inputValue();
      expect(link.startsWith(`${app.baseUrl}/invite#inv_`)).toBe(true);
      await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
      await expect(
        page.getByRole("listitem").filter({ hasText: inviteeEmail }).getByText("Pending", { exact: true }),
      ).toBeVisible();
      expect(mailTo(fixtures.smtp, inviteeEmail)).toEqual([]);
      await expect(page.locator("body")).not.toContainText(SMTP_PASSWORD);
      expect(monitor.consoleErrors).toEqual([]);

      await page.setViewportSize({ width: 375, height: 800 });
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      await page.setViewportSize({ width: 1280, height: 720 });

      await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Workspace" }).click();
      await page.getByRole("button", { name: "Send test email" }).click();
      await expect(page.getByRole("alert").filter({ hasText: "Test email not sent." })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "SMTP_PASSWORD" })).toBeVisible();
    },
    { SMTP_PASSWORD: "not-the-password" },
  );
});

test("Admin sends a test email to their own address from the Workspace page", async ({ page }) => {
  await withMailApp(async (app) => {
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Workspace" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Workspace settings" })).toBeVisible();
    await expect(page.getByText(`to your own address, ${ADMIN.email}`)).toBeVisible();

    await page.getByRole("button", { name: "Send test email" }).click();
    await expect(page.getByRole("status").filter({ hasText: `Test email sent to ${ADMIN.email}.` })).toBeVisible();
    const [mail] = await waitForMailTo(fixtures.smtp, ADMIN.email);
    expect(mail?.subject).toBe("Confab test email");
    expect(mail?.envelopeTo).toEqual([`<${ADMIN.email}>`]);
  });
});

test("with email off the Invites and Workspace pages offer nothing about email", async ({ page }) => {
  const app = await startApp();
  try {
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    await openInvites(page, app);
    await expect(page.getByText(/deliver it out of band/)).toBeVisible();
    await page.getByLabel("Email").fill("off-invitee@example.test");
    await page.getByRole("button", { name: "Create invite" }).click();
    await expect(page.getByText(/Copy it now and share it out of band with off-invitee@example.test/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Resend/ })).toHaveCount(0);
    await expect(page.getByText(/emailed/i)).toHaveCount(0);

    await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Workspace" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Workspace settings" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Send test email" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Email" })).toHaveCount(0);
  } finally {
    await app.stop();
  }
});
