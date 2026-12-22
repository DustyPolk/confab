import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  acceptPasswordReset,
  completeFirstRunSetup,
  createInvite,
  createPasswordReset,
  joinViaInvite,
  uniquePassword,
} from "../harness";
import {
  controlRealtime,
  openAccountMenu,
  expectSignedInIdentity,
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

test("Admin uses the MemberPicker to generate a reset link and a signed-in Member completes it", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Members Browser Workspace";
    const adminEmail = "members-admin@example.test";
    const adminPassword = uniquePassword("members-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "members-admin",
      displayName: "Members Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const aliceEmail = "alice-browser@example.test";
    const aliceHandle = "alice-browser";
    const aliceOldPassword = uniquePassword("alice-browser-old");
    const aliceNewPassword = uniquePassword("alice-browser-new");
    await joinViaInvite(app, setup.client, {
      email: aliceEmail,
      handle: aliceHandle,
      displayName: "Alice Browser",
      password: aliceOldPassword,
    });
    await joinViaInvite(app, setup.client, {
      email: "bob-browser@example.test",
      handle: "bob-browser",
      displayName: "Bob Browser",
    });
    await createInvite(setup.client, "pending-browser@example.test");

    const monitor = monitorPage(page, app, [401, 409]);
    await signInThroughUi(page, app, adminEmail, adminPassword);

    // The Administration section exposes Members, Invites, and Workspace.
    const adminNav = page.getByRole("navigation", { name: "Administration" });
    await expect(adminNav).toBeVisible();
    await expect(adminNav.getByRole("link")).toHaveText(["Members", "Invites", "Workspace"]);

    // Invitations remain reachable from the shell.
    await adminNav.getByRole("link", { name: "Invites" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/admin/invites`);
    await expect(page.getByRole("heading", { level: 2, name: "Invitations" })).toBeVisible();

    await adminNav.getByRole("link", { name: "Members" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/admin/members`);
    await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();
    await expect(page).toHaveTitle(`Members · ${workspaceName} · Confab`);

    const aliceRow = page.getByRole("listitem").filter({ hasText: aliceEmail });
    await expect(aliceRow).toBeVisible();
    await expect(aliceRow.getByText("Alice Browser", { exact: true })).toBeVisible();
    await expect(aliceRow.getByText(`@${aliceHandle}`)).toBeVisible();
    await expect(aliceRow.getByText(aliceEmail, { exact: true })).toBeVisible();
    await expect(aliceRow.getByText("Member", { exact: true })).toBeVisible();
    await expect(aliceRow.getByText("Active", { exact: true })).toBeVisible();
    await expect(aliceRow).toContainText("Password reset: None yet");

    // Pending invite metadata is visible to the Admin on the Members screen.
    await expect(page.getByRole("heading", { level: 3, name: "Pending invitations" })).toBeVisible();
    const pendingInviteRow = page
      .getByRole("listitem")
      .filter({ hasText: "pending-browser@example.test" });
    await expect(pendingInviteRow).toBeVisible();
    await expect(pendingInviteRow.getByText("Pending", { exact: true })).toBeVisible();
    await expect(pendingInviteRow).toContainText("expires");
    await expect(page.getByRole("link", { name: "Manage invitations" })).toBeVisible();

    // MemberPicker: search by Handle, choose, then clear; results show Avatar,
    // display name, and Handle but never emails.
    const picker = page.getByRole("combobox", { name: "Find a Member" });
    const generateButton = page.getByRole("button", { name: "Generate reset link" });
    await expect(picker).toBeVisible();
    await expect(generateButton).toBeDisabled();

    await picker.fill("@bob");
    const bobOption = page.getByRole("option", { name: /Bob Browser/ });
    await expect(bobOption).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(bobOption).toContainText("@bob-browser");
    await expect(bobOption).toContainText("BB");
    expect(await bobOption.textContent()).not.toContain("bob-browser@example.test");
    await bobOption.click();
    const selectedChip = page.getByTestId("reset-member-picker-selected");
    await expect(selectedChip).toContainText("Bob Browser");
    await expect(selectedChip).toContainText("@bob-browser");
    expect(await selectedChip.textContent()).not.toContain("bob-browser@example.test");
    await expect(generateButton).toBeEnabled();

    // Clearing the selection disables generation again.
    await page.getByRole("button", { name: "Clear selected Member" }).click();
    await expect(page.getByTestId("reset-member-picker-selected")).toHaveCount(0);
    await expect(generateButton).toBeDisabled();

    // Search by display name and select with the keyboard (ArrowDown/Enter).
    await picker.fill("Alice Browser");
    await expect(page.getByRole("option")).toHaveCount(1);
    await expect(page.getByRole("option", { name: /Alice Browser/ })).toBeVisible();
    await picker.press("Enter");
    await expect(page.getByTestId("reset-member-picker-selected")).toContainText("Alice Browser");
    await expect(page.getByTestId("reset-member-picker-selected")).toContainText(`@${aliceHandle}`);
    await expect(generateButton).toBeEnabled();

    // Generate, copy, and verify the one-time link shape.
    await generateButton.click();
    await expect(
      page.getByRole("heading", { level: 3, name: "Password reset link created" }),
    ).toBeVisible();
    const linkField = page.getByRole("textbox", { name: "Password reset link" });
    await expect(linkField).toBeVisible();
    const resetLink = await linkField.inputValue();
    expect(resetLink.startsWith(`${app.baseUrl}/reset#rst_`)).toBe(true);
    expect(resetLink).toMatch(/\/reset#rst_[A-Za-z0-9_-]{43}$/);
    expect(resetLink).not.toContain(aliceEmail);
    await expect(
      page
        .getByRole("region", { name: "Password reset link created" })
        .getByText(/shown only once/i),
    ).toBeVisible();
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.baseUrl });
    await page.getByRole("button", { name: "Copy link" }).click();
    await expect(page.getByText("Copied to clipboard.")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(resetLink);
    await expect(aliceRow.getByText("Pending", { exact: true })).toBeVisible();
    await expect(aliceRow).toContainText("issued by Members Admin (@members-admin)");
    await expect(aliceRow).toContainText("expires");
    const token = resetLink.slice(resetLink.indexOf("#") + 1);
    expect(token).toMatch(/^rst_[A-Za-z0-9_-]{43}$/);

    // The signed-in Member opens the reset link in their own browser context,
    // completes the reset, is sent to sign-in, and signs in with the new password.
    const aliceContext = await browser.newContext();
    const alicePage = await aliceContext.newPage();
    const aliceMonitor = monitorPage(alicePage, app, [401]);
    try {
      await signInThroughUi(alicePage, app, aliceEmail, aliceOldPassword);
      await expect(
        alicePage.getByRole("heading", { level: 1, name: workspaceName }),
      ).toBeVisible();

      await alicePage.goto(resetLink);
      await expect(alicePage).toHaveURL(`${app.baseUrl}/reset`);
      expect(await alicePage.evaluate(() => window.location.hash)).toBe("");
      await expect(
        alicePage.getByRole("heading", { level: 1, name: "Reset your password" }),
      ).toBeVisible();
      await expect(alicePage.getByTestId("reset-bound-email")).toHaveText(aliceEmail);
      await expect(alicePage.locator("body")).not.toContainText(token);

      // Client-side validation on the new password.
      await alicePage.getByRole("button", { name: "Set new password" }).click();
      await expect(alicePage.getByText("Password is required.")).toBeVisible();
      await alicePage.getByLabel("New password").fill("short");
      await alicePage.getByRole("button", { name: "Set new password" }).click();
      await expect(alicePage.getByText("Password must be at least 12 characters.")).toBeVisible();
      await expect(alicePage).toHaveURL(`${app.baseUrl}/reset`);

      // A valid reset revokes all sessions, clears the cookie, and sends the
      // User to sign-in with a notice.
      await alicePage.getByLabel("New password").fill(aliceNewPassword);
      await alicePage.getByRole("button", { name: "Set new password" }).click();
      await expect(alicePage).toHaveURL(`${app.baseUrl}/signin`);
      await expect(
        alicePage.getByText("Your password has been updated. Sign in with your new password."),
      ).toBeVisible();
      expect(
        (await aliceContext.cookies()).some((cookie) => cookie.name === "confab_session"),
      ).toBe(false);

      await alicePage.getByLabel("Email").fill(aliceEmail);
      await alicePage.getByLabel("Password").fill(aliceNewPassword);
      await alicePage.getByRole("button", { name: "Sign in" }).click();
      await expect(alicePage).toHaveURL(`${app.baseUrl}/`);
      await expect(
        alicePage.getByRole("heading", { level: 1, name: workspaceName }),
      ).toBeVisible();
      await expectSignedInIdentity(alicePage, "Alice Browser", "alice-browser", "Member");
      await expect(alicePage.getByRole("navigation", { name: "Administration" })).toHaveCount(0);

      expect(aliceMonitor.externalRequests).toEqual([]);
      expect(aliceMonitor.failedRequests).toEqual([]);
      expect(aliceMonitor.consoleErrors).toEqual([]);
    } finally {
      await aliceContext.close();
    }

    // The old password no longer signs in.
    const oldContext = await browser.newContext();
    const oldPage = await oldContext.newPage();
    const oldMonitor = monitorPage(oldPage, app, [401]);
    try {
      await oldPage.goto(`${app.baseUrl}/signin`);
      await oldPage.getByLabel("Email").fill(aliceEmail);
      await oldPage.getByLabel("Password").fill(aliceOldPassword);
      await oldPage.getByRole("button", { name: "Sign in" }).click();
      await expect(oldPage.getByRole("alert")).toContainText("Email or password is incorrect.");
      await expect(oldPage).toHaveURL(`${app.baseUrl}/signin`);
      expect(
        (await oldContext.cookies()).some((cookie) => cookie.name === "confab_session"),
      ).toBe(false);
      expect(oldMonitor.externalRequests).toEqual([]);
      expect(oldMonitor.failedRequests).toEqual([]);
      expect(oldMonitor.consoleErrors).toEqual([]);
    } finally {
      await oldContext.close();
    }

    // The Admin reloads the Members screen: the reset link is now Used and the
    // one-time URL is gone.
    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();
    const aliceRowAfter = page.getByRole("listitem").filter({ hasText: aliceEmail });
    await expect(aliceRowAfter.getByText("Used", { exact: true })).toBeVisible();
    await expect(aliceRowAfter).toContainText("issued by Members Admin (@members-admin)");
    await expect(aliceRowAfter).toContainText("used");
    await expect(page.getByRole("textbox", { name: "Password reset link" })).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(resetLink);

    await expect(page.getByRole("region", { name: "All Members" })).toContainText(
      "Deactivating a Member removes them from every private Channel. Public Channels and DMs are kept.",
    );

    // Last-Admin protection returns a clear error and changes nothing.
    const adminRow = page.getByRole("listitem").filter({ hasText: adminEmail });
    await adminRow.getByRole("button", { name: "Demote Members Admin to Member" }).click();
    await expect(page.getByTestId("member-action-error")).toContainText(
      "At least one active Admin must remain in the Workspace.",
    );
    await expect(adminRow.getByText("Admin", { exact: true })).toBeVisible();
    await expect(adminRow).toContainText("Last active Admin");
    await adminRow.getByRole("button", { name: "Deactivate Members Admin" }).click();
    await page.getByTestId("deactivate-member-dialog").getByRole("button", { name: "Deactivate", exact: true }).click();
    await expect(page.getByTestId("member-action-error")).toContainText(
      "At least one active Admin must remain in the Workspace.",
    );
    await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail while managing Members").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors while managing Members").toEqual([]);
  });
});

test("Admin deactivates and reactivates a Member, promotes and demotes with immediate effect, and sees revoked reset links", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Role Browser Workspace";
    const adminEmail = "roles-admin@example.test";
    const adminPassword = uniquePassword("roles-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "roles-admin",
      displayName: "Roles Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const alice = await joinViaInvite(app, setup.client, {
      email: "alice-roles-browser@example.test",
      handle: "alice-roles-browser",
      displayName: "Alice Roles Browser",
    });
    const bobEmail = "bob-roles-browser@example.test";
    const bobPassword = uniquePassword("bob-roles-browser");
    const bob = await joinViaInvite(app, setup.client, {
      email: bobEmail,
      handle: "bob-roles-browser",
      displayName: "Bob Roles Browser",
      password: bobPassword,
    });
    expect(alice.response.status).toBe(201);
    expect(bob.response.status).toBe(201);

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    const adminNav = page.getByRole("navigation", { name: "Administration" });
    await adminNav.getByRole("link", { name: "Members" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();

    const aliceRow = page
      .getByRole("listitem")
      .filter({ hasText: "alice-roles-browser@example.test" });
    const bobRow = page.getByRole("listitem").filter({ hasText: bobEmail });
    await expect(aliceRow).toBeVisible();
    await expect(bobRow).toBeVisible();

    // Generate a reset link for Bob through the picker (click selection), then
    // deactivate him: the pending reset link is revoked and the dead link is
    // removed from the screen.
    const picker = page.getByRole("combobox", { name: "Find a Member" });
    await picker.fill("Bob Roles Browser");
    await page.getByRole("option", { name: /Bob Roles Browser/ }).click();
    await page.getByRole("button", { name: "Generate reset link" }).click();
    const resetLink = await page.getByRole("textbox", { name: "Password reset link" }).inputValue();
    expect(resetLink).toMatch(/\/reset#rst_[A-Za-z0-9_-]{43}$/);
    const bobResetToken = resetLink.slice(resetLink.indexOf("#") + 1);
    await expect(bobRow.getByText("Pending", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 3, name: "Password reset link created" }),
    ).toBeVisible();

    await bobRow.getByRole("button", { name: "Deactivate Bob Roles Browser" }).click();
    const deactivateDialog = page.getByRole("alertdialog", { name: "Deactivate Bob Roles Browser?" });
    await expect(deactivateDialog).toBeVisible();
    await expect(deactivateDialog).toContainText("removed from every private Channel");
    await expect(deactivateDialog).toContainText("can never be opened again");
    await expect(deactivateDialog).toContainText("Public Channels and direct message history are kept");
    await expect(deactivateDialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(deactivateDialog).toHaveCount(0);
    await expect(bobRow.getByText("Active", { exact: true })).toBeVisible();
    await bobRow.getByRole("button", { name: "Deactivate Bob Roles Browser" }).click();
    await deactivateDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(deactivateDialog).toHaveCount(0);
    await expect(bobRow.getByText("Active", { exact: true })).toBeVisible();
    await bobRow.getByRole("button", { name: "Deactivate Bob Roles Browser" }).click();
    await deactivateDialog.getByRole("button", { name: "Deactivate", exact: true }).click();
    await expect(bobRow.getByText("Deactivated", { exact: true })).toBeVisible();
    await expect(bobRow.getByText("Revoked", { exact: true })).toBeVisible();
    await expect(bobRow).toContainText("revoked");
    await expect(
      bobRow.getByRole("button", { name: "Reactivate Bob Roles Browser" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 3, name: "Password reset link created" }),
    ).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(resetLink);

    // The revoked link is rejected generically.
    const revokedContext = await browser.newContext();
    const revokedPage = await revokedContext.newPage();
    const revokedMonitor = monitorPage(revokedPage, app, [401, 404]);
    try {
      await revokedPage.goto(resetLink);
      await expect(revokedPage).toHaveURL(`${app.baseUrl}/reset`);
      await expect(
        revokedPage.getByRole("heading", { level: 1, name: "Reset link unavailable" }),
      ).toBeVisible();
      await expect(revokedPage.getByLabel("New password")).toHaveCount(0);
      await expect(revokedPage.locator("body")).not.toContainText(bobEmail);
      await expect(revokedPage.locator("body")).not.toContainText(workspaceName);
      await expect(revokedPage.locator("body")).not.toContainText(bobResetToken);
      expect(revokedMonitor.externalRequests).toEqual([]);
      expect(revokedMonitor.failedRequests).toEqual([]);
      expect(revokedMonitor.consoleErrors).toEqual([]);
    } finally {
      await revokedContext.close();
    }

    // Reactivation restores Active status; the revoked link stays revoked.
    await bobRow.getByRole("button", { name: "Reactivate Bob Roles Browser" }).click();
    await expect(bobRow.getByText("Active", { exact: true })).toBeVisible();
    await expect(bobRow.getByText("Revoked", { exact: true })).toBeVisible();

    // Promote Bob; his browser session gains Admin access on sign-in.
    await bobRow.getByRole("button", { name: "Promote Bob Roles Browser to Admin" }).click();
    await expect(
      bobRow.getByRole("button", { name: "Demote Bob Roles Browser to Member" }),
    ).toBeVisible();
    await expect(bobRow.getByText("Admin", { exact: true })).toBeVisible();

    const bobContext = await browser.newContext();
    const bobPage = await bobContext.newPage();
    const bobMonitor = monitorPage(bobPage, app, [401, 409]);
    try {
      await signInThroughUi(bobPage, app, bobEmail, bobPassword);
      const bobNav = bobPage.getByRole("navigation", { name: "Administration" });
      await expect(bobNav).toBeVisible();
      await bobNav.getByRole("link", { name: "Members" }).click();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/admin/members`);
      await expect(bobPage.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();

      // Peer Admin Bob generates a reset link for Alice; the original Admin
      // reloads and immediately sees Bob as the issuer on Alice's active reset.
      const bobPicker = bobPage.getByRole("combobox", { name: "Find a Member" });
      await bobPicker.fill("Alice Roles Browser");
      await bobPage.getByRole("option", { name: /Alice Roles Browser/ }).click();
      await bobPage.getByRole("button", { name: "Generate reset link" }).click();
      await expect(
        bobPage.getByRole("heading", { level: 3, name: "Password reset link created" }),
      ).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();
      const aliceRowReloaded = page
        .getByRole("listitem")
        .filter({ hasText: "alice-roles-browser@example.test" });
      await expect(aliceRowReloaded.getByText("Pending", { exact: true })).toBeVisible();
      await expect(aliceRowReloaded).toContainText(
        "issued by Bob Roles Browser (@bob-roles-browser)",
      );

      // The original Admin demotes themselves while Bob is another active
      // Admin: the change takes effect immediately and the demoted Admin is
      // returned to the Member shell without Administration navigation.
      await page
        .getByRole("listitem")
        .filter({ hasText: adminEmail })
        .getByRole("button", { name: "Demote Roles Admin to Member" })
        .click();
      await expect(page).toHaveURL(`${app.baseUrl}/`);
      await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
      await expectSignedInIdentity(page, "Roles Admin", "roles-admin", "Member");

      // Bob reloads and sees the updated roles: he is now the last active Admin.
      await bobPage.reload();
      await expect(bobPage).toHaveURL(`${app.baseUrl}/admin/members`);
      await expect(bobPage.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();
      const bobRowOnBobPage = bobPage.getByRole("listitem").filter({ hasText: bobEmail });
      await expect(bobRowOnBobPage.getByText("Admin", { exact: true })).toBeVisible();
      const adminRowOnBobPage = bobPage.getByRole("listitem").filter({ hasText: adminEmail });
      await expect(adminRowOnBobPage.getByText("Member", { exact: true })).toBeVisible();
      await expect(bobRowOnBobPage).toContainText("Last active Admin");

      // The last active Admin cannot demote or deactivate themselves.
      await bobRowOnBobPage
        .getByRole("button", { name: "Demote Bob Roles Browser to Member" })
        .click();
      await expect(bobPage.getByTestId("member-action-error")).toContainText(
        "At least one active Admin must remain in the Workspace.",
      );
      await expect(bobRowOnBobPage.getByText("Admin", { exact: true })).toBeVisible();

      expect(bobMonitor.externalRequests).toEqual([]);
      expect(bobMonitor.failedRequests).toEqual([]);
      expect(bobMonitor.consoleErrors).toEqual([]);
    } finally {
      await bobContext.close();
    }

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail while managing roles").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors while managing roles").toEqual([]);
  });
});

test("Admin renames the Workspace and Members see the new name; non-Admins are denied Admin screens", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    const originalName = "Original Browser Workspace";
    const renamedName = "Renamed Browser Workspace";
    const adminEmail = "workspace-admin@example.test";
    const adminPassword = uniquePassword("workspace-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: originalName,
      email: adminEmail,
      handle: "workspace-admin",
      displayName: "Workspace Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const aliceEmail = "workspace-alice@example.test";
    const alicePassword = uniquePassword("workspace-alice");
    await joinViaInvite(app, setup.client, {
      email: aliceEmail,
      handle: "workspace-alice",
      displayName: "Workspace Alice",
      password: alicePassword,
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    const adminNav = page.getByRole("navigation", { name: "Administration" });
    await expect(adminNav.getByRole("link")).toHaveText(["Members", "Invites", "Workspace"]);

    await adminNav.getByRole("link", { name: "Workspace" }).click();
    await expect(page).toHaveURL(`${app.baseUrl}/admin/workspace`);
    await expect(page.getByRole("heading", { level: 2, name: "Workspace settings" })).toBeVisible();
    await expect(page).toHaveTitle(`Workspace · ${originalName} · Confab`);
    const nameInput = page.getByRole("textbox", { name: "Workspace name" });
    await expect(nameInput).toHaveValue(originalName);
    await expect(page.getByRole("heading", { level: 1, name: originalName })).toBeVisible();

    // Client validation: empty and overlong names.
    await nameInput.fill("");
    await page.getByRole("button", { name: "Save workspace name" }).click();
    await expect(page.getByText("Workspace name is required.")).toBeVisible();
    await nameInput.fill("x".repeat(81));
    await page.getByRole("button", { name: "Save workspace name" }).click();
    await expect(page.getByText("Workspace name must be 80 characters or fewer.")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: originalName })).toBeVisible();

    // A valid rename updates the header, title, and current session immediately.
    await nameInput.fill(`  ${renamedName}  `);
    await page.getByRole("button", { name: "Save workspace name" }).click();
    await expect(page.getByText("Workspace name updated.")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: renamedName })).toBeVisible();
    await expect(page).toHaveTitle(`Workspace · ${renamedName} · Confab`);
    await expect(nameInput).toHaveValue(renamedName);

    // Reloading keeps the renamed Workspace.
    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: "Workspace settings" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Workspace name" })).toHaveValue(renamedName);
    await expect(page.getByRole("heading", { level: 1, name: renamedName })).toBeVisible();

    // A Member sees the updated name and no Admin navigation or screens.
    const memberContext = await browser.newContext();
    const memberPage = await memberContext.newPage();
    const memberMonitor = monitorPage(memberPage, app, [401]);
    try {
      await signInThroughUi(memberPage, app, aliceEmail, alicePassword);
      await expect(memberPage.getByRole("heading", { level: 1, name: renamedName })).toBeVisible();
      await expect(memberPage.getByRole("navigation", { name: "Administration" })).toHaveCount(0);
      await expect(memberPage.locator("body")).not.toContainText(adminEmail);

      for (const adminPath of ["/admin/members", "/admin/invites", "/admin/workspace"]) {
        await memberPage.goto(`${app.baseUrl}${adminPath}`);
        await expect(memberPage, adminPath).toHaveURL(`${app.baseUrl}/`);
        await expect(memberPage.getByRole("heading", { level: 1, name: renamedName })).toBeVisible();
        await expect(memberPage.locator("body"), adminPath).not.toContainText("Workspace settings");
        await expect(memberPage.locator("body"), adminPath).not.toContainText("All Members");
      }
      expect(memberMonitor.externalRequests).toEqual([]);
      expect(memberMonitor.failedRequests).toEqual([]);
      expect(memberMonitor.consoleErrors).toEqual([]);
    } finally {
      await memberContext.close();
    }

    // Unauthenticated visitors are sent to sign-in for Admin routes.
    const guestContext = await browser.newContext();
    const guestPage = await guestContext.newPage();
    const guestMonitor = monitorPage(guestPage, app, [401]);
    try {
      for (const adminPath of ["/admin/members", "/admin/workspace"]) {
        await guestPage.goto(`${app.baseUrl}${adminPath}`);
        await expect(guestPage, adminPath).toHaveURL(`${app.baseUrl}/signin`);
        await expect(guestPage.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
        await expect(guestPage.locator("body"), adminPath).not.toContainText(renamedName);
      }
      expect(guestMonitor.externalRequests).toEqual([]);
      expect(guestMonitor.failedRequests).toEqual([]);
      expect(guestMonitor.consoleErrors).toEqual([]);
    } finally {
      await guestContext.close();
    }

    expect(monitor.externalRequests, "SPA must make no third-party requests").toEqual([]);
    expect(monitor.failedRequests, "no requests should fail while renaming the Workspace").toEqual([]);
    expect(monitor.consoleErrors, "no unexpected console errors while renaming the Workspace").toEqual([]);
  });
});

test("shows one generic unavailable state for forged, revoked, used, and missing reset links", async ({
  browser,
}) => {
  await withApp(async (app) => {
    const workspaceName = "Reset Generic Workspace";
    const aliceEmail = "alice-generic-reset@example.test";
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: "generic-admin@example.test",
      handle: "generic-admin",
      displayName: "Generic Admin",
      password: uniquePassword("generic-admin"),
    });
    expect(setup.response.status).toBe(201);
    const alice = await joinViaInvite(app, setup.client, {
      email: aliceEmail,
      handle: "alice-generic-reset",
      displayName: "Alice Generic Reset",
      password: uniquePassword("alice-generic-old"),
    });
    const aliceId = alice.response.json<{ user: { id: string } }>().user.id;

    // A revoked link (superseded by a newer one), a used link, and a forged link.
    const revokedReset = await createPasswordReset(setup.client, aliceId);
    const usedReset = await createPasswordReset(setup.client, aliceId);
    const acceptResponse = await acceptPasswordReset(
      app.client(),
      usedReset.token,
      uniquePassword("alice-generic-new"),
    );
    expect(acceptResponse.status).toBe(200);

    const context = await browser.newContext();
    const resetPage = await context.newPage();
    const monitor = monitorPage(resetPage, app, [401, 404]);
    const forgedToken = `rst_${"A".repeat(43)}`;
    try {
      const assertUnavailable = async (link: string): Promise<void> => {
        await resetPage.goto(link);
        await expect(resetPage).toHaveURL(`${app.baseUrl}/reset`);
        expect(await resetPage.evaluate(() => window.location.hash)).toBe("");
        await expect(
          resetPage.getByRole("heading", { level: 1, name: "Reset link unavailable" }),
        ).toBeVisible();
        await expect(resetPage.getByText(/invalid|expired|revoked|no longer/i).first()).toBeVisible();
        await expect(resetPage.getByLabel("New password")).toHaveCount(0);
        await expect(resetPage.locator("body")).not.toContainText(aliceEmail);
        await expect(resetPage.locator("body")).not.toContainText(workspaceName);
        await expect(resetPage.locator("body")).not.toContainText(forgedToken);
      };

      await assertUnavailable(`${app.baseUrl}/reset#${forgedToken}`);
      await assertUnavailable(revokedReset.resetUrl);
      await assertUnavailable(usedReset.resetUrl);
      await assertUnavailable(`${app.baseUrl}/reset`);

      // Fragment-only hashchange while already on /reset captures the new
      // token, scrubs the address bar, and re-inspects cleanly.
      const freshReset = await createPasswordReset(setup.client, aliceId);
      await resetPage.evaluate((token) => {
        window.location.hash = `#${token}`;
      }, freshReset.token);
      await expect(
        resetPage.getByRole("heading", { level: 1, name: "Reset your password" }),
      ).toBeVisible();
      await expect(resetPage.getByTestId("reset-bound-email")).toHaveText(aliceEmail);
      expect(await resetPage.evaluate(() => window.location.hash)).toBe("");
      await expect(resetPage.locator("body")).not.toContainText(freshReset.token);

      // No raw reset token or reset URL survives in the address or page.
      await expect(resetPage.locator("body")).not.toContainText(revokedReset.token);
      await expect(resetPage.locator("body")).not.toContainText(usedReset.token);

      expect(monitor.externalRequests).toEqual([]);
      expect(monitor.failedRequests).toEqual([]);
      expect(monitor.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

test("renders Admin Members, MemberPicker, Workspace settings, and reset pages without horizontal overflow at mobile width", async ({
  page,
  browser,
}) => {
  await withApp(async (app) => {
    await page.setViewportSize({ width: 375, height: 812 });
    const workspaceName = "Mobile Members Workspace";
    const adminEmail = "mobile-members-admin@example.test";
    const adminPassword = uniquePassword("mobile-members-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName,
      email: adminEmail,
      handle: "mobile-members-admin",
      displayName: "Mobile Members Admin",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const aliceEmail = "mobile-members-alice@example.test";
    await joinViaInvite(app, setup.client, {
      email: aliceEmail,
      handle: "mobile-members-alice",
      displayName: "Mobile Members Alice",
    });
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await (await openAccountMenu(page)).getByRole("menuitem", { name: "Members" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Members" })).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: aliceEmail })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    const picker = page.getByRole("combobox", { name: "Find a Member" });
    await picker.fill("Mobile Members Alice");
    await expect(page.getByRole("option", { name: /Mobile Members Alice/ })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("option", { name: /Mobile Members Alice/ }).click();
    await expect(page.getByTestId("reset-member-picker-selected")).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Generate reset link" }).click();
    await expect(
      page.getByRole("heading", { level: 3, name: "Password reset link created" }),
    ).toBeVisible();
    const resetLink = await page.getByRole("textbox", { name: "Password reset link" }).inputValue();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    await (await openAccountMenu(page)).getByRole("menuitem", { name: "Workspace settings" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Workspace settings" })).toBeVisible();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    const resetContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const resetPage = await resetContext.newPage();
    const resetMonitor = monitorPage(resetPage, app, [401]);
    try {
      await resetPage.goto(resetLink);
      await expect(
        resetPage.getByRole("heading", { level: 1, name: "Reset your password" }),
      ).toBeVisible();
      await expect(resetPage.getByTestId("reset-bound-email")).toHaveText(aliceEmail);
      await expect(resetPage.getByLabel("New password")).toBeVisible();
      expect(await horizontalOverflow(resetPage)).toBeLessThanOrEqual(0);
      expect(resetMonitor.externalRequests).toEqual([]);
      expect(resetMonitor.failedRequests).toEqual([]);
      expect(resetMonitor.consoleErrors).toEqual([]);
    } finally {
      await resetContext.close();
    }

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("the Member picker and the Members list recover after a failed load and a reconnect without losing the Admin's work", async ({
  page,
}) => {
  await withApp(async (app) => {
    const email = "members-live@example.test";
    const password = uniquePassword("members-live");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Members Live Workspace",
      email,
      handle: "members-live",
      displayName: "Live Admin",
      password,
    });
    expect(setup.response.status).toBe(201);
    await joinViaInvite(app, setup.client, {
      email: "live-bob@example.test",
      handle: "live-bob",
      displayName: "Live Bob",
    });

    const realtime = await controlRealtime(page);
    let failing = true;
    let refused = 0;
    await page.route(/\/api\/(admin\/)?members$/, async (route) => {
      if (!failing) {
        await route.fallback();
        return;
      }
      refused += 1;
      await route.fulfill({
        status: 500,
        json: { error: { code: "internal", message: "Members are resting." } },
      });
    });

    await signInThroughUi(page, app, email, password);
    await page.goto(`${app.baseUrl}/admin/members`);
    await waitForRealtimeConnected(page);
    const pickerForm = page.locator(".member-reset-form");
    const list = page.getByRole("region", { name: "All Members" });
    const picker = page.getByRole("combobox", { name: "Find a Member" });

    // A failed first load says so and can be tried again.
    await expect(pickerForm.getByRole("alert")).toHaveText("Members are resting.");
    await expect(list.getByRole("alert")).toHaveText("Members are resting.");
    failing = false;
    await pickerForm.getByRole("button", { name: "Try again" }).click();
    await list.getByRole("button", { name: "Try again" }).click();
    await expect(list.getByText("live-bob@example.test")).toBeVisible();

    // A refresh keeps the typed text, and brings a Member who joined meanwhile.
    await picker.fill("live-c");
    await expect(page.getByText("No active Members match your search.")).toBeVisible();
    await joinViaInvite(app, setup.client, {
      email: "live-carol@example.test",
      handle: "live-carol",
      displayName: "Live Carol",
    });
    await realtime.reconnect();
    await expect(page.getByRole("option", { name: /Live Carol/ })).toBeVisible();
    await expect(picker).toHaveValue("live-c");
    await expect(list.getByText("live-carol@example.test")).toBeVisible();
    await page.getByRole("option", { name: /Live Carol/ }).click();

    // A failed refresh keeps the last lists, the selection, and says nothing.
    failing = true;
    refused = 0;
    await realtime.reconnect();
    await expect.poll(() => refused).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId("reset-member-picker-selected")).toContainText("Live Carol");
    await expect(list.getByText("live-carol@example.test")).toBeVisible();
    await picker.press("ArrowDown");
    await expect(page.getByRole("option", { name: /Live Bob/ })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});

test("an Admin who loses the Admin role has the session refreshed when the Members list is refused", async ({
  page,
}) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Lost Role Workspace",
      email: "lost-role-owner@example.test",
      handle: "lost-role-owner",
      displayName: "Role Owner",
      password: uniquePassword("lost-role-owner"),
    });
    expect(setup.response.status).toBe(201);
    const second = await joinViaInvite(app, setup.client, {
      email: "lost-role@example.test",
      handle: "lost-role",
      displayName: "Second Admin",
    });
    const memberPath = `/api/admin/members/${second.response.json<AuthSessionResponse>().user.id}`;
    expect((await setup.client.patch(memberPath, { json: { role: "admin" } })).status).toBe(200);

    let failing = true;
    await page.route("**/api/admin/members", async (route) => {
      if (failing) {
        await route.abort();
        return;
      }
      await route.fallback();
    });
    await signInThroughUi(page, app, second.email, second.password);
    await page.goto(`${app.baseUrl}/admin/members`);
    const list = page.getByRole("region", { name: "All Members" });
    await expect(list.getByRole("alert")).toBeVisible();

    expect((await setup.client.patch(memberPath, { json: { role: "member" } })).status).toBe(200);
    failing = false;
    await list.getByRole("button", { name: "Try again" }).click();
    await expect(list).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Find a Member" })).toHaveCount(0);
  });
});
