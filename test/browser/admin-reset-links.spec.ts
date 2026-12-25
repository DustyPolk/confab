import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createPasswordReset,
  inspectPasswordReset,
  joinViaInvite,
  uniquePassword,
  type HttpClient,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import { startMailFixtures, type MailFixtures } from "../harness/mail-fixtures";
import { holdRealtime, horizontalOverflow, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

// The tests share what beforeAll starts, so they run in one worker.
test.describe.configure({ mode: "default" });

/** What a Member and an Admin see of a password reset link that an Admin starts (ADR-0013). */

const ADMIN = {
  workspaceName: "Reset Links",
  email: "ada-links@example.test",
  handle: "ada-links",
  displayName: "Ada Admin",
  password: uniquePassword("ada-links"),
} as const;
const ALICE = {
  email: "alice-links@example.test",
  handle: "alice-links",
  displayName: "Alice Member",
  password: uniquePassword("alice-links"),
} as const;

interface World {
  readonly app: RunningApp;
  readonly admin: HttpClient;
  readonly aliceId: string;
}

async function withWorld(fn: (world: World) => Promise<void>, options?: StartAppOptions): Promise<void> {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, ADMIN);
    expect(setup.response.status).toBe(201);
    const alice = await joinViaInvite(app, setup.client, ALICE);
    await fn({ app, admin: setup.client, aliceId: alice.response.json<{ user: { id: string } }>().user.id });
  }, options);
}

const warningOn = (page: Page) => page.getByTestId("admin-reset-warning");

async function openMembers(page: Page, app: RunningApp): Promise<void> {
  await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
  await page.getByRole("navigation", { name: "Administration" }).getByRole("link", { name: "Members" }).click();
}

async function startResetForAlice(page: Page, button: string): Promise<void> {
  await page.getByRole("combobox", { name: "Find a Member" }).fill("@alice-links");
  await page.getByRole("option", { name: /Alice Member/ }).click();
  await page.getByRole("button", { name: button }).click();
}

test("a Member is warned on every device and cancels the link from one of them", async ({ page, browser }) => {
  await withWorld(async ({ app, admin, aliceId }) => {
    const phoneContext = await browser.newContext({ viewport: { width: 375, height: 667 } });
    try {
      const phone = await phoneContext.newPage();
      for (const device of [page, phone]) {
        await signInThroughUi(device, app, ALICE.email, ALICE.password);
        await waitForRealtimeConnected(device);
        await expect(warningOn(device)).toHaveCount(0);
      }

      const issued = await createPasswordReset(admin, aliceId);
      for (const device of [page, phone]) {
        await expect(warningOn(device)).toContainText(
          "Ada Admin (@ada-links) made a password reset link for your account on",
        );
        await expect(warningOn(device)).toContainText("Whoever has it can sign in as you.");
        await device.reload();
        await expect(warningOn(device)).toBeVisible();
      }

      // The warning takes its own room on a phone: the way back stays clear of it and works.
      expect(await horizontalOverflow(phone)).toBeLessThanOrEqual(0);
      const warningBox = await warningOn(phone).boundingBox();
      const backBox = await phone.getByTestId("phone-back").boundingBox();
      expect(backBox!.y).toBeGreaterThanOrEqual(warningBox!.y + warningBox!.height);
      await phone.getByTestId("phone-back").click();
      await expect(phone.getByRole("navigation", { name: "Main" })).toBeInViewport();

      await warningOn(phone).getByRole("button", { name: "Cancel link" }).click();
      for (const device of [phone, page]) {
        await expect(warningOn(device)).toHaveCount(0);
      }
      expect((await inspectPasswordReset(app.client(), issued.token)).status).toBe(404);
      await page.reload();
      await expect(page.getByRole("heading", { level: 1, name: ADMIN.workspaceName })).toBeVisible();
      await expect(warningOn(page)).toHaveCount(0);
    } finally {
      await phoneContext.close();
    }
  });
});

test("a link made after Confab opened and before its first connection is shown without a reload", async ({ page }) => {
  await withWorld(async ({ app, admin, aliceId }) => {
    await signInThroughUi(page, app, ALICE.email, ALICE.password);
    await waitForRealtimeConnected(page);

    const connection = await holdRealtime(page);
    await page.reload();
    // The opening answer is on screen, and said that there is no link.
    await connection.requested;
    await expect(page.getByRole("heading", { level: 1, name: ADMIN.workspaceName })).toBeVisible();
    await expect(warningOn(page)).toHaveCount(0);

    await createPasswordReset(admin, aliceId);
    connection.release();
    await expect(warningOn(page)).toBeVisible();
  });
});

test("the warning goes away when the link expires", async ({ page }) => {
  await withWorld(async ({ app, admin, aliceId }) => {
    await createPasswordReset(admin, aliceId);
    await page.clock.install();
    await signInThroughUi(page, app, ALICE.email, ALICE.password);
    await expect(warningOn(page)).toBeVisible();
    await page.clock.fastForward(6 * 24 * 60 * 60 * 1000);
    await expect(warningOn(page)).toBeVisible();
    await page.clock.fastForward(24 * 60 * 60 * 1000 + 60_000);
    await expect(warningOn(page)).toHaveCount(0);
  });
});

test("an Admin cancels a pending link from the Members screen", async ({ page }) => {
  await withWorld(async ({ app }) => {
    await openMembers(page, app);
    await startResetForAlice(page, "Generate reset link");
    const field = page.getByRole("textbox", { name: "Password reset link" });
    const token = (await field.inputValue()).split("#")[1]!;
    const row = page.getByRole("listitem").filter({ hasText: ALICE.email });
    await row.getByRole("button", { name: "Cancel reset link for Alice Member" }).click();
    await expect(row.getByText("Revoked", { exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Cancel reset link for Alice Member" })).toHaveCount(0);
    await expect(field).toHaveCount(0);
    expect((await inspectPasswordReset(app.client(), token)).status).toBe(404);
  });
});

test.describe("with email on", () => {
  let fixtures: MailFixtures;
  test.beforeAll(async () => {
    fixtures = await startMailFixtures();
  });
  test.afterAll(async () => {
    await fixtures?.stop();
  });

  test("the Admin emails a link without seeing it", async ({ page }) => {
    await withWorld(
      async ({ app }) => {
        await openMembers(page, app);
        await startResetForAlice(page, "Email reset link");
        await expect(page.getByRole("heading", { name: "Password reset link emailed" })).toBeVisible();
        await expect(page.getByText("Emailed to Alice Member. Only they can see the link.")).toBeVisible();
        await expect(page.getByRole("textbox", { name: "Password reset link" })).toHaveCount(0);
        expect(await page.content()).not.toContain("rst_");
      },
      { env: fixtures.env(), mail: { trustedCaPem: fixtures.pki.caPem } },
    );
  });

  test("the Member's warning says that the link goes to their address", async ({ page }) => {
    await withWorld(
      async ({ app, admin, aliceId }) => {
        expect((await admin.post(`/api/admin/members/${aliceId}/password-resets`)).status).toBe(201);
        await signInThroughUi(page, app, ALICE.email, ALICE.password);
        await expect(warningOn(page)).toContainText("New links are sent only to your email address");
        await expect(warningOn(page)).not.toContainText("Whoever has it can sign in as you");
      },
      { env: fixtures.env(), mail: { trustedCaPem: fixtures.pki.caPem } },
    );
  });

  test("a failed send says so, shows no link, and can be tried again", async ({ page }) => {
    await withWorld(
      async ({ app }) => {
        await openMembers(page, app);
        await startResetForAlice(page, "Email reset link");
        const failure = page.getByRole("region", { name: "The reset email was not sent" });
        await expect(failure).toContainText("Confab could not connect to the mail server.");
        expect(await page.content()).not.toContain("rst_");
        const [again] = await Promise.all([
          page.waitForResponse((response) => response.url().endsWith("/password-resets")),
          failure.getByRole("button", { name: "Try again" }).click(),
        ]);
        expect(again.status()).toBe(201);
        await expect(failure).toBeVisible();
      },
      { env: fixtures.env(1), mail: { trustedCaPem: fixtures.pki.caPem } },
    );
  });
});
