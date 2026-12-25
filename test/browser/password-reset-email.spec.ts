import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { completeFirstRunSetup, joinViaInvite, startApp, uniquePassword, type RunningApp, type HttpClient } from "../harness";
import { startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import { linkInMail, mailTo, type ReceivedMail } from "../harness/received-mail";
import { horizontalOverflow, monitorPage } from "./support";

// The tests share what beforeAll starts, so they run in one worker.
test.describe.configure({ mode: "default" });

const SHOTS = path.resolve(import.meta.dirname, "../../.scratch/outbound-email/phase3-screenshots");

const ADMIN = {
  workspaceName: "Mailroom",
  email: "reset-admin@example.test",
  handle: "reset-admin",
  displayName: "Reset Admin",
  password: uniquePassword("reset-admin"),
} as const;

const MEMBER = {
  email: "forgetful@example.test",
  handle: "forgetful",
  displayName: "Forgetful Member",
  password: uniquePassword("forgot-old"),
} as const;

const NEUTRAL = /If that address belongs to a Member of this Workspace, we have sent a link to choose a new password\./;

let fixtures: MailFixtures;
/** Messages the shared fake server held when the current test's app started; earlier tests' mail is not this test's. */
let mailBefore = 0;

test.beforeAll(async () => {
  fixtures = await startMailFixtures();
});

test.afterAll(async () => {
  await fixtures?.stop();
});

async function withMailApp(
  fn: (app: RunningApp, admin: HttpClient, memberId: string) => Promise<void>,
  envOverrides: Record<string, string> = {},
): Promise<void> {
  const app = await startApp({
    env: fixtures.env(undefined, { PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "100", ...envOverrides }),
    mail: { trustedCaPem: fixtures.pki.caPem },
  });
  mailBefore = fixtures.smtp.messages.length;
  try {
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    const member = await joinViaInvite(app, setup.client, MEMBER);
    await fn(app, setup.client, member.response.json<{ user: { id: string } }>().user.id);
  } finally {
    await app.stop();
  }
}

const isReset = (mail: ReceivedMail): boolean => mail.subject.startsWith("Reset your password");

/** Reset mails to `email` from the current test's app; it sends them up to half a second after answering. */
function resetMailsSoFar(email: string): ReceivedMail[] {
  return mailTo({ ...fixtures.smtp, messages: fixtures.smtp.messages.slice(mailBefore) }, email).filter(isReset);
}

async function resetMail(email: string, count = 1): Promise<ReceivedMail[]> {
  await expect.poll(() => resetMailsSoFar(email).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(count);
  return resetMailsSoFar(email);
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

async function openForgotPage(page: Page, app: RunningApp): Promise<void> {
  await page.goto(`${app.baseUrl}/signin`);
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await expect(page).toHaveURL(`${app.baseUrl}/forgot-password`);
  await expect(page.getByRole("heading", { level: 1, name: "Forgot your password?" })).toBeVisible();
}

test("a Member who forgot their password asks for a link on the sign-in page, follows the emailed link, and signs in again", async ({
  page,
  browser,
}) => {
  await withMailApp(async (app) => {
    const monitor = monitorPage(page, app, [401]);
    await page.goto(`${app.baseUrl}/signin`);
    await expect(page.getByTestId("password-help").getByRole("link", { name: "Forgot password?" })).toBeVisible();
    await shot(page, "01-sign-in-with-forgot-link");

    await openForgotPage(page, app);
    await expect(page).toHaveTitle("Forgot password · Confab");
    await expect(page.getByLabel("Email")).toBeFocused();
    await shot(page, "02-forgot-password-form");

    await page.getByLabel("Email").fill(MEMBER.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    const confirmation = page.getByRole("heading", { level: 1, name: "Check your email" });
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toBeFocused();
    await expect(page.getByRole("status")).toContainText(NEUTRAL);
    await expect(page.getByRole("status")).toContainText("expires in 1 hour");
    await shot(page, "03-confirmation");

    const [mail] = await resetMail(MEMBER.email);
    if (mail === undefined) {
      throw new Error("no mail was received");
    }
    const link = linkInMail(mail);
    expect(link.startsWith(`${app.baseUrl}/reset#rst_`)).toBe(true);
    const token = new URL(link).hash.slice(1);

    const context = await browser.newContext();
    try {
      const memberPage = await context.newPage();
      const requests: string[] = [];
      memberPage.on("request", (request) => requests.push(request.url()));
      await memberPage.goto(link);
      await expect(memberPage.getByRole("heading", { level: 1, name: "Reset your password" })).toBeVisible();
      await expect(memberPage.getByTestId("reset-bound-email")).toHaveText(MEMBER.email);
      await shot(memberPage, "04-reset-page-from-emailed-link");
      const newPassword = uniquePassword("forgot-new");
      await memberPage.getByLabel("New password").fill(newPassword);
      await memberPage.getByRole("button", { name: "Set new password" }).click();
      await expect(memberPage).toHaveURL(`${app.baseUrl}/signin`);
      await expect(memberPage.getByRole("status")).toContainText("Your password has been updated");

      await memberPage.getByLabel("Email").fill(MEMBER.email);
      await memberPage.getByLabel("Password").fill(newPassword);
      await memberPage.getByRole("button", { name: "Sign in" }).click();
      await expect(memberPage).toHaveURL(`${app.baseUrl}/`);
      expect(requests.filter((url) => url.includes(token))).toEqual([]);
    } finally {
      await context.close();
    }

    expect(app.logs.combined.text).not.toContain(token);
    expect(app.logs.combined.text).not.toContain(MEMBER.email);
    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("the page shows one neutral confirmation, so an unknown address looks exactly like a known one", async ({ page }) => {
  await withMailApp(async (app) => {
    await openForgotPage(page, app);
    const confirmationText = async (): Promise<string> => {
      await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeFocused();
      return (await page.locator("main").innerText()).replace(/\s+/g, " ");
    };

    await page.getByLabel("Email").fill("nobody-here@example.test");
    await page.getByRole("button", { name: "Send reset link" }).click();
    const unknown = await confirmationText();
    await shot(page, "05-confirmation-unknown-address");

    await page.getByRole("button", { name: "Use a different address" }).click();
    await expect(page.getByLabel("Email")).toBeFocused();
    await expect(page.getByLabel("Email")).toHaveValue("");
    await page.getByLabel("Email").fill(MEMBER.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    expect(await confirmationText()).toBe(unknown);

    await expect.poll(() => mailTo(fixtures.smtp, "nobody-here@example.test")).toEqual([]);
    expect(await resetMail(MEMBER.email)).toHaveLength(1);
  });
});

test("the form works from the keyboard alone and reports a badly typed address without sending anything", async ({ page }) => {
  await withMailApp(async (app) => {
    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").focus();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Password")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Don't keep Messages on this device")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Forgot password?" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Forgot your password?" })).toBeVisible();

    await expect(page.getByLabel("Email")).toBeFocused();
    await page.keyboard.type("not an address");
    await page.keyboard.press("Enter");
    const error = page.getByText("Enter a valid email address.");
    await expect(error).toBeVisible();
    await expect(page.getByLabel("Email")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByLabel("Email")).toHaveAccessibleDescription("Enter a valid email address.");
    await expect(page.getByLabel("Email")).toBeFocused();
    await shot(page, "06-forgot-password-field-error");

    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type(MEMBER.email);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Check your email" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Back to sign in" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await resetMail(MEMBER.email);
  });
});

test("a connection over the request limit is told so, in words about itself and not about any account", async ({ page }) => {
  await withMailApp(
    async (app) => {
      await openForgotPage(page, app);
      await page.getByLabel("Email").fill(MEMBER.email);
      await page.getByRole("button", { name: "Send reset link" }).click();
      await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
      await page.getByRole("button", { name: "Use a different address" }).click();
      await page.getByLabel("Email").fill("someone-else@example.test");
      await page.getByRole("button", { name: "Send reset link" }).click();
      const alert = page.getByRole("alert");
      await expect(alert).toHaveText("Too many password reset requests. Try again later.");
      await expect(page.getByRole("heading", { name: "Forgot your password?" })).toBeVisible();
      // Focus comes back to the field, which now points at the error, so a keyboard or screen reader user is not left on the page body.
      const field = page.getByLabel("Email");
      await expect(field).toBeFocused();
      await expect(field).toHaveAccessibleDescription("Too many password reset requests. Try again later.");
      await shot(page, "07-forgot-password-too-many-requests");

      // The same for a request that never reaches the server, sent from the keyboard.
      await page.route("**/api/password-resets/request", (route) => route.abort("internetdisconnected"));
      await page.keyboard.press("Enter");
      await expect(alert).toHaveText("Could not reach the server. Check your connection and try again.");
      await expect(field).toHaveAccessibleDescription("Could not reach the server. Check your connection and try again.");
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("someone-else@example.test");
    },
    { PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX: "1" },
  );
});

test("without email the sign-in page keeps the ask-an-Admin text and the forgot-password page is not reachable", async ({ page }) => {
  const app = await startApp({});
  mailBefore = fixtures.smtp.messages.length;
  try {
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    await page.goto(`${app.baseUrl}/signin`);
    await expect(page.getByRole("link", { name: "Forgot password?" })).toHaveCount(0);
    await expect(page.getByTestId("password-help")).toHaveText("Forgot your password? Ask an Admin for a reset link.");
    await shot(page, "08-sign-in-email-off");

    await page.goto(`${app.baseUrl}/forgot-password`);
    await expect(page).toHaveURL(`${app.baseUrl}/signin`);
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
  } finally {
    await app.stop();
  }
});

test("the Admin sees a link requested from the sign-in page, and still sees a pending link they issued", async ({ page }) => {
  await withMailApp(async (app, admin, memberId) => {
    expect((await admin.post(`/api/admin/members/${memberId}/password-resets`)).status).toBe(201);
    await openForgotPage(page, app);
    await page.getByLabel("Email").fill(MEMBER.email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await resetMail(MEMBER.email, 2);

    await page.goto(`${app.baseUrl}/signin`);
    await page.getByLabel("Email").fill(ADMIN.email);
    await page.getByLabel("Password").fill(ADMIN.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Members" }).click();
    const row = page.getByRole("listitem").filter({ hasText: MEMBER.email });
    await expect(row.getByText("Password reset:")).toContainText("Pending");
    await expect(row.getByText("Password reset:")).toContainText("requested from the sign-in page");
    await expect(row.getByText("Admin-issued link:")).toContainText("Pending");
    await expect(row.getByText("Admin-issued link:")).toContainText(`issued by ${ADMIN.displayName} (@${ADMIN.handle})`);
    await row.scrollIntoViewIfNeeded();
    await row.screenshot({ path: path.join(SHOTS, "09-admin-members-requested-by-the-member.png") });
  });
});

test.describe("at phone width", () => {
  test.use({ viewport: { width: 375, height: 667 } });

  test("sign-in, the form, and the confirmation fit without sideways scrolling", async ({ page }) => {
    await withMailApp(async (app) => {
      await page.goto(`${app.baseUrl}/signin`);
      await expect(page.getByRole("link", { name: "Forgot password?" })).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      // WCAG 2.2 target size: the link is at least 24 CSS pixels tall.
      const link = await page.getByRole("link", { name: "Forgot password?" }).boundingBox();
      expect(link?.height ?? 0).toBeGreaterThanOrEqual(24);
      await shot(page, "10-phone-sign-in");

      await page.getByRole("link", { name: "Forgot password?" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Forgot your password?" })).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      const button = await page.getByRole("button", { name: "Send reset link" }).boundingBox();
      expect(button?.height ?? 0).toBeGreaterThanOrEqual(32);
      expect((button?.x ?? 0) + (button?.width ?? 0)).toBeLessThanOrEqual(375);
      await shot(page, "11-phone-forgot-password");

      await page.getByLabel("Email").fill(MEMBER.email);
      await page.getByRole("button", { name: "Send reset link" }).click();
      await expect(page.getByRole("heading", { name: "Check your email" })).toBeFocused();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      await shot(page, "12-phone-confirmation");
    });
  });

  test("dark theme keeps the page readable", async ({ page }) => {
    await withMailApp(async (app) => {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.addInitScript(() => {
        window.localStorage.setItem("confab-theme", "dark");
      });
      await openForgotPage(page, app);
      await shot(page, "13-phone-forgot-password-dark");
    });
  });
});
