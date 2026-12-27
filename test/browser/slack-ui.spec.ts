import { expect, test } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
} from "../harness";
import { COLOR_THEMES } from "../../src/web/color-themes";
import {
  openPhoneHome,
  horizontalOverflow,
  monitorPage,
  openAccountMenu,
  openChannelMembers,
  signInThroughUi,
  withApp,
} from "./support";

test("delivers Slack UX: Quick Switcher, persisted theme switcher, formatting toolbar, grouping, quick-reacts, mutually exclusive right panes, and phone layout", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "slack-ui-admin@example.test";
    const adminPassword = uniquePassword("slack-ui-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Acme HQ",
      email: adminEmail,
      handle: "ada",
      displayName: "Ada Lovelace",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);

    await joinViaInvite(app, setup.client, {
      email: "bob-slack@example.test",
      handle: "bob",
      displayName: "Bob Builder",
    });

    const eng = await createChannel(setup.client, { slug: "engineering", visibility: "public" });
    const design = await createChannel(setup.client, { slug: "design", visibility: "private" });
    await sendMessage(setup.client, eng.channel.id, { body: "First update from Ada" });
    await sendMessage(setup.client, eng.channel.id, { body: "Follow-up within 5 minutes" });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);

    // 1. Quick Switcher (Ctrl/Cmd+K) filters Channels and navigates with keyboard.
    await page.getByTestId("quick-switcher-trigger").click();
    const switcher = page.getByTestId("quick-switcher");
    await expect(switcher).toBeVisible();
    const switcherInput = switcher.getByRole("combobox");
    await switcherInput.fill("eng");
    await expect(switcher.getByRole("option", { name: /#engineering/ })).toBeVisible();
    await expect(switcher.getByRole("option", { name: /#design/ })).toHaveCount(0);
    await switcherInput.press("Enter");
    await expect(page).toHaveURL(`${app.baseUrl}/channels/engineering`);
    await expect(switcher).toHaveCount(0);

    // 2. Date divider and 5-minute same-author grouping.
    const timeline = page.getByRole("region", { name: "#engineering Messages" });
    await expect(timeline.getByTestId("date-divider")).toHaveCount(1);
    await expect(timeline.getByTestId("date-divider")).toContainText("Today");
    const items = timeline.locator("li[data-message-id]");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).not.toHaveAttribute("data-compact", "true");
    await expect(items.nth(0).getByTestId("message-author-avatar")).toBeVisible();
    await expect(items.nth(1)).toHaveAttribute("data-compact", "true");
    await expect(items.nth(1).getByTestId("message-author-avatar")).toHaveCount(0);

    // 3. Floating hover bar one-click quick reaction (👍).
    const firstItem = items.nth(0);
    await firstItem.hover();
    await firstItem.locator('[data-testid="quick-react-button"][data-emoji="👍"]').click();
    await expect(
      firstItem.locator('[data-testid="reaction-chip"][data-emoji="👍"]'),
    ).toHaveAttribute("data-count", "1");

    // 4. Mutually exclusive right-hand docked panes (Members <-> Thread).
    const membersPane = await openChannelMembers(page);
    await expect(membersPane.getByRole("heading", { level: 3, name: "Members" })).toBeVisible();
    await firstItem.hover();
    await firstItem.getByTestId("thread-reply-button").click();
    await expect(page.getByTestId("thread-panel")).toBeVisible();
    await expect(page.getByTestId("channel-members-panel")).toHaveCount(0);

    await openChannelMembers(page);
    await expect(page.getByTestId("channel-members-panel")).toBeVisible();
    await expect(page.getByTestId("thread-panel")).toHaveCount(0);
    await page.getByRole("button", { name: "Close members" }).click();
    await expect(page.getByTestId("channel-members-panel")).toHaveCount(0);

    // 5. Slack Markdown formatting toolbar inserts exact supported syntax and sends.
    const composer = timeline.getByLabel("Message text");
    await composer.fill("ship it");
    await composer.selectText();
    await timeline.getByRole("button", { name: "Bold" }).click();
    await expect(composer).toHaveValue("**ship it**");
    await composer.press("Enter");
    const boldItem = items.filter({ hasText: "ship it" });
    await expect(boldItem.locator("strong")).toHaveText("ship it");

    // A list goes on with Shift+Enter and ends on an empty item. Enter always sends.
    await timeline.getByRole("button", { name: "Numbered list" }).click();
    await expect(composer).toBeFocused();
    await page.keyboard.type("write");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("ship");
    await expect(composer).toHaveValue("1. write\n2. ship");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("done");
    await expect(composer).toHaveValue("1. write\n2. ship\ndone");
    await page.keyboard.press("Enter");
    const listItem = items.filter({ hasText: "done" });
    await expect(listItem.locator("ol > li")).toHaveText(["write", "ship"]);

    // 6. Theme switching persists across reload.
    const accountMenu = await openAccountMenu(page);
    await accountMenu.getByRole("button", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    const accountMenuAfterReload = await openAccountMenu(page);
    await accountMenuAfterReload.getByRole("button", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    // A color theme applies in light and in dark, and also persists.
    const background = (): Promise<string> =>
      page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const colorThemes = accountMenuAfterReload.getByRole("group", { name: "Color theme" });
    await colorThemes.getByRole("button", { name: "Dracula" }).click();
    expect(await background()).toBe("rgb(255, 251, 235)");
    await accountMenuAfterReload.getByRole("button", { name: "Dark" }).click();
    expect(await background()).toBe("rgb(40, 42, 54)");
    await page.reload();
    await expect.poll(background).toBe("rgb(40, 42, 54)");
    const accountMenuWithTheme = await openAccountMenu(page);
    await expect(
      accountMenuWithTheme.getByRole("button", { name: "Dracula" }),
    ).toHaveAttribute("aria-pressed", "true");
    await accountMenuWithTheme.getByRole("button", { name: "Confab" }).click();
    await accountMenuWithTheme.getByRole("button", { name: "Light" }).click();
    expect(await background()).toBe("rgb(255, 255, 255)");
    // Behind the installed app, an iPhone shows the color in the manifest. It is that of the look in use.
    const installedBackground = async (): Promise<string[]> => {
      const href = await page.locator('link[rel="manifest"]').getAttribute("href");
      const response = await page.request.get(`${app.baseUrl}${href}`);
      expect(response.headers()["content-type"]).toContain("application/manifest+json");
      const manifest = (await response.json()) as {
        id: string;
        background_color: string;
        color_scheme_dark: { background_color: string };
      };
      expect(manifest.id).toBe("/");
      return [manifest.background_color, manifest.color_scheme_dark.background_color].map((hex) => {
        const [red, green, blue] = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
        return `rgb(${red}, ${green}, ${blue})`;
      });
    };
    for (const { name } of COLOR_THEMES) {
      await accountMenuWithTheme.getByRole("button", { name, exact: true }).click();
      const seen: string[] = [];
      for (const mode of ["Light", "Dark"]) {
        await accountMenuWithTheme.getByRole("button", { name: mode, exact: true }).click();
        seen.push(await background());
        expect(await installedBackground(), `${name} ${mode}`).toEqual([await background(), await background()]);
      }
      await accountMenuWithTheme.getByRole("button", { name: "System", exact: true }).click();
      expect(await installedBackground(), `${name} System`).toEqual(seen);
    }
    await page.reload();
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifests/tokyo-night-system.webmanifest");

    const accountMenuAtEnd = await openAccountMenu(page);
    await accountMenuAtEnd.getByRole("button", { name: "Confab", exact: true }).click();
    await accountMenuAtEnd.getByRole("button", { name: "Light", exact: true }).click();
    // The open menu covers the sidebar.
    await page.keyboard.press("Escape");
    await expect(accountMenuAtEnd).toBeHidden();

    // 7. Collapsible sidebar sections.
    const channelsToggle = page
      .getByRole("navigation", { name: "Channels" })
      .getByRole("button", { name: "Channels" });
    await channelsToggle.click();
    await expect(channelsToggle).toHaveAttribute("aria-expanded", "false");
    await expect(
      page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#design" }),
    ).toHaveCount(0);
    await channelsToggle.click();
    await expect(
      page.getByRole("navigation", { name: "Channels" }).getByRole("link", { name: "#design" }),
    ).toBeVisible();

    // 8. The phone layout goes Home and back into a Channel, with zero overflow.
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    await openPhoneHome(page);
    await page
      .getByRole("navigation", { name: "Channels" })
      .getByRole("link", { name: `#${design.channel.slug}` })
      .click();
    await expect(page).toHaveURL(`${app.baseUrl}/channels/design`);
    await expect(page.getByTestId("phone-back")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" })).toBeHidden();
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
