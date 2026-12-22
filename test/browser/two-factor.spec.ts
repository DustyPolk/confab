import { expect, test, type Locator, type Page } from "@playwright/test";

import { completeFirstRunSetup, joinViaInvite, uniquePassword } from "../harness";
import { createAuthenticator, type Authenticator } from "../harness/authenticator";
import {
  horizontalOverflow,
  monitorPage,
  openProfileDialog,
  signInThroughUi,
  signOutThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/**
 * Two-factor sign-in on the screen: rule S15 of docs/security-model.md. It runs in
 * Chromium and, at the size of a phone, in Safari's engine.
 */

test.describe.configure({ timeout: 120_000 });

const EMAIL = "bea-codes@example.test";
const PASSWORD = uniquePassword("bea-codes");

async function openTwoFactor(page: Page): Promise<Locator> {
  const dialog = await openProfileDialog(page);
  await dialog.getByRole("tab", { name: "Password" }).click();
  const section = dialog.getByRole("region", { name: "Two-factor sign-in" });
  await expect(section).toBeVisible();
  return section;
}

/** Puts text in the field at once, as a paste does. */
async function paste(page: Page, field: Locator, text: string): Promise<void> {
  await field.focus();
  await page.keyboard.insertText(text);
}

async function enterPassword(page: Page): Promise<void> {
  await page.getByLabel("Email").fill(EMAIL);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Two-factor sign-in" })).toBeVisible();
}

const grouped = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`;

test("a Member turns two-factor sign-in on, signs in with codes, and turns it off", async ({
  page,
  browser,
}, testInfo) => {
  await withApp(async (app) => {
    const { client: admin } = await completeFirstRunSetup(app);
    await joinViaInvite(app, admin, {
      email: EMAIL,
      handle: "bea-codes",
      displayName: "Bea Codes",
      password: PASSWORD,
    });

    const monitor = monitorPage(page, app, [401]);
    const otherContext = await browser.newContext(testInfo.project.use);
    const other = await otherContext.newPage();
    await signInThroughUi(other, app, EMAIL, PASSWORD);
    await waitForRealtimeConnected(other);
    await signInThroughUi(page, app, EMAIL, PASSWORD);

    let authenticator: Authenticator;
    let recoveryCodes: string[];
    await test.step("set up: password, key as a picture and as text, one code", async () => {
      const section = await openTwoFactor(page);
      await section.getByLabel("Your password").fill(PASSWORD);
      await section.getByRole("button", { name: "Set up" }).click();
      await expect(section.getByRole("img", { name: "QR code with the key" })).toBeVisible();
      const key = (await section.getByTestId("two-factor-key").innerText()).replaceAll(" ", "");
      expect(key).toMatch(/^[A-Z2-7]{32}$/);
      expect(await horizontalOverflow(page)).toBe(0);

      authenticator = createAuthenticator(key);
      await paste(page, section.getByLabel("Code from the app"), grouped(await authenticator.next()));
      await section.getByRole("button", { name: "Turn on" }).click();

      const codes = section.getByRole("list", { name: "Recovery codes" }).getByRole("listitem");
      await expect(codes).toHaveCount(10);
      recoveryCodes = await codes.allInnerTexts();
      expect(await horizontalOverflow(page)).toBe(0);
      // They show only once, so a stray Escape must not lose them.
      await page.keyboard.press("Escape");
      await expect(codes).toHaveCount(10);
      await section.getByRole("button", { name: "I saved them" }).click();
      await expect(section).toContainText("You have 10 recovery codes left");
      await expect(section.getByRole("list", { name: "Recovery codes" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Your profile" })).toBeHidden();
    });

    await test.step("the other device is told, and this one is not", async () => {
      const notices = other.getByTestId("two-factor-notices");
      await expect(notices).toContainText("Two-factor sign-in was turned on for your account");
      expect(await horizontalOverflow(other)).toBe(0);
      await notices.getByRole("button", { name: "Got it" }).click();
      await expect(notices).toBeHidden();
      await other.reload();
      await waitForRealtimeConnected(other);
      await expect(notices).toBeHidden();
      await expect(page.getByTestId("two-factor-notices")).toBeHidden();
    });

    await test.step("sign in with a pasted code, after a wrong one", async () => {
      await signOutThroughUi(page);
      await enterPassword(page);
      const field = page.getByLabel("Code", { exact: true });
      await expect(field).toBeFocused();
      await expect(field).toHaveAttribute("autocomplete", "one-time-code");
      await expect(field).toHaveAttribute("inputmode", "numeric");
      expect(await horizontalOverflow(page)).toBe(0);

      const right = await authenticator.next();
      const wrong = String((Number(right) + 500_000) % 1_000_000).padStart(6, "0");
      await paste(page, field, wrong);
      await page.keyboard.press("Enter");
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(field).toHaveValue("");
      await paste(page, field, grouped(right));
      await page.keyboard.press("Enter");
      await expect(page.locator(".shell")).toBeVisible();
    });

    await test.step("sign in with a recovery code, which the other device shows", async () => {
      await signOutThroughUi(page);
      await enterPassword(page);
      await page.getByRole("button", { name: /recovery code/i }).click();
      await paste(page, page.getByLabel("Recovery code"), recoveryCodes[0]!);
      await page.keyboard.press("Enter");
      await expect(page.locator(".shell")).toBeVisible();
      await expect(other.getByTestId("two-factor-notices")).toContainText(
        "Someone signed in to your account with a recovery code",
      );
    });

    await test.step("turn it off with the password and a recovery code", async () => {
      const section = await openTwoFactor(page);
      await expect(section).toContainText("You have 9 recovery codes left");
      await section.getByLabel("Your password").fill(PASSWORD);
      await paste(page, section.getByLabel(/Code from the app/), recoveryCodes[1]!);
      await section.getByRole("button", { name: "Turn off" }).click();
      await expect(section.getByRole("status")).toHaveText("Two-factor sign-in is off.");
      await expect(section.getByRole("button", { name: "Set up" })).toBeVisible();
      await expect(other.getByTestId("two-factor-notices")).toContainText(
        "Two-factor sign-in was turned off for your account",
      );
    });

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    // WebKit reports a viewport setting that it doesn't know.
    expect(monitor.consoleErrors.filter((text) => !text.includes("interactive-widget"))).toEqual([]);
    await otherContext.close();
  });
});
