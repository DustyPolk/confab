import { expect, test } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
  uploadPendingAttachment,
} from "../harness";
import {
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("supports /search via top bar, Cmd/Ctrl+Shift+F, and Quick Switcher with filters, safe highlights, and anchored links", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "search-browser-admin@example.test";
    const adminPassword = uniquePassword("search-browser-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Search Browser Workspace",
      email: adminEmail,
      handle: "ada-search",
      displayName: "Ada Search",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const setupSession = setup.response.json<AuthSessionResponse>();

    const bob = await joinViaInvite(app, setup.client, {
      email: "bob-search-browser@example.test",
      handle: "bob-search",
      displayName: "Bob Search",
      password: uniquePassword("bob-search"),
    });

    const ops = await createChannel(setup.client, { slug: "ops", visibility: "public" });
    const joinRes = await bob.client.post(`/api/channels/${encodeURIComponent(ops.channel.id)}/join`);
    expect(joinRes.status).toBe(200);

    // Bob creates a private channel that Ada is NOT a member of (ADR-0003).
    const secret = await createChannel(bob.client, { slug: "vault", visibility: "private" });
    await sendMessage(bob.client, secret.channel.id, {
      body: "Private vault beacon secret",
    });

    const upload = await uploadPendingAttachment(setup.client, {
      filename: "deploy-runbook-2026.pdf",
      contentType: "application/pdf",
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]),
    });

    const generalRoot = await sendMessage(setup.client, setupSession.generalChannel.id, {
      body: '<b>not-html</b> Deployment beacon ready for review',
      attachmentIds: [upload.attachment.id],
    });
    await sleep(10);

    const opsRoot = await sendMessage(setup.client, ops.channel.id, {
      body: "Ops kickoff thread",
    });
    await sleep(10);

    const opsReply = await sendReply(bob.client, ops.channel.id, opsRoot.message.id, {
      body: "Staging beacon verified in ops reply",
    });
    await sleep(10);

    await sendDirectMessage(bob.client, setupSession.user.id, {
      body: "Direct message beacon note",
    });

    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await waitForRealtimeConnected(page);

    // 1. Open /search from the top bar button.
    await page.getByTestId("topbar-search-button").click();
    await expect(page).toHaveURL(`${app.baseUrl}/search`);
    const searchInput = page.getByTestId("search-query-input");
    await expect(searchInput).toBeFocused();

    // 2. Search "beacon": sees DM, ops Reply, and #general root — never Bob's private vault.
    await searchInput.fill("beacon");
    await page.getByTestId("search-submit-button").click();

    const items = page.getByTestId("search-result-item");
    await expect(items).toHaveCount(3);
    await expect(page.getByText("Private vault beacon secret")).toHaveCount(0);

    // Highlight uses <mark> text nodes and never renders <b>not-html</b> as HTML.
    const generalItem = items.filter({ hasText: "Deployment beacon ready for review" });
    await expect(generalItem.locator("mark.search-highlight")).toHaveText("beacon");
    await expect(generalItem.getByTestId("search-result-body")).toContainText("<b>not-html</b>");
    await expect(generalItem.locator("b")).toHaveCount(0);

    // Root Message link carries ?message=<seq>.
    await expect(generalItem.getByTestId("search-result-open")).toHaveAttribute(
      "href",
      `/?message=${generalRoot.message.sequence}`,
    );

    // Reply result carries Thread context and ?message=<rootSeq>&thread=<rootId>&reply=<replyId>.
    const replyItem = items.filter({ hasText: "Staging beacon verified in ops reply" });
    await expect(replyItem.getByTestId("search-result-thread-context")).toContainText(
      "Ops kickoff thread",
    );
    await expect(replyItem.getByTestId("search-result-open")).toHaveAttribute(
      "href",
      `/channels/ops?message=${opsRoot.message.sequence}&thread=${opsRoot.message.id}&reply=${opsReply.message.id}`,
    );

    // 3. Apply UI filter controls: channel, author, and has:attachment.
    await page.getByTestId("search-filter-channel").selectOption("ops");
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("Staging beacon verified in ops reply");

    await page.getByTestId("search-filter-channel").selectOption("");
    await page.getByTestId("search-filter-attachment").click();
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText("deploy-runbook-2026.pdf");

    await page.getByTestId("search-filter-reset").click();
    await expect(items).toHaveCount(3);

    // 4. Click Reply Search result -> navigates to #ops and opens the Thread panel directly.
    await replyItem.getByTestId("search-result-open").click();
    await expect(page).toHaveURL(
      `${app.baseUrl}/channels/ops?message=${opsRoot.message.sequence}&thread=${opsRoot.message.id}&reply=${opsReply.message.id}`,
    );
    const threadRegion = page.getByRole("region", { name: "Thread", exact: true });
    await expect(threadRegion).toBeVisible();
    await expect(threadRegion).toContainText("Staging beacon verified in ops reply");

    // 5. Open /search from Quick Switcher ("Search messages for …") for an Attachment filename.
    await page.getByTestId("quick-switcher-trigger").click();
    const switcher = page.getByTestId("quick-switcher");
    await expect(switcher).toBeVisible();
    const switcherInput = switcher.getByRole("combobox");
    await switcherInput.fill("runbook");
    const searchOption = switcher.getByTestId("quick-switcher-search-messages");
    await expect(searchOption).toBeVisible();
    await searchOption.click();

    await expect(page).toHaveURL(`${app.baseUrl}/search?q=runbook`);
    await expect(items).toHaveCount(1);
    await expect(
      items.first().getByTestId("search-result-attachments").locator("mark.search-highlight"),
    ).toHaveText("runbook");

    // 6. Global Cmd/Ctrl+Shift+F shortcut jumps to /search from another route.
    await page.goto(`${app.baseUrl}/channels/ops`);
    await waitForRealtimeConnected(page);
    await page.keyboard.press("Control+Shift+F");
    await expect(page).toHaveURL(`${app.baseUrl}/search`);
    await expect(page.getByTestId("search-query-input")).toBeFocused();

    // 7. Mobile viewport has zero horizontal overflow on /search.
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});

test("renders result snippets with the timeline's Markdown subset, keeps match highlights, and keeps hostile matches inert", async ({
  page,
}) => {
  await withApp(async (app) => {
    const adminEmail = "search-markdown-admin@example.test";
    const adminPassword = uniquePassword("search-markdown-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Search Markdown Workspace",
      email: adminEmail,
      handle: "ada-markdown",
      displayName: "Ada Markdown",
      password: adminPassword,
    });
    expect(setup.response.status).toBe(201);
    const general = setup.response.json<AuthSessionResponse>().generalChannel.id;

    await sendMessage(setup.client, general, { body: "**bold** needle with `inline code` and _soft_ words" });
    for (const body of [
      `needle <img src=x onerror="window.__xss='img'">`,
      `needle <script>window.__xss='script'</script>`,
      `needle [js](javascript:window.__xss='md')`,
      `needle <svg onload="window.__xss='svg'"></svg>`,
    ]) {
      await sendMessage(setup.client, general, { body });
      await sleep(5);
    }

    await page.addInitScript(() => {
      (window as unknown as { __xss?: unknown }).__xss = undefined;
    });
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, adminEmail, adminPassword);
    await waitForRealtimeConnected(page);
    await page.goto(`${app.baseUrl}/search?q=${encodeURIComponent("needle bold")}`);

    const items = page.getByTestId("search-result-item");
    await expect(items).toHaveCount(1);
    const body = items.first().getByTestId("search-result-body");
    // Bold renders as <strong>, not as literal asterisks, and the match inside
    // it is still highlighted.
    await expect(body.locator("strong")).toHaveText("bold");
    await expect(body.locator("strong mark.search-highlight")).toHaveText("bold");
    await expect(body.locator("mark.search-highlight")).toHaveText(["bold", "needle"]);
    await expect(body.locator("code")).toHaveText("inline code");
    await expect(body.locator("em")).toHaveText("soft");
    await expect(body).not.toContainText("**");

    await page.goto(`${app.baseUrl}/search?q=needle`);
    await expect(items).toHaveCount(5);
    const results = page.getByRole("list", { name: "Search results" });
    await expect(results.locator("img, script, svg, iframe")).toHaveCount(0);
    await expect(results.locator('a[href^="javascript:" i]')).toHaveCount(0);
    await expect(results).toContainText(`<img src=x onerror="window.__xss='img'">`);
    await expect(results).toContainText(`<script>window.__xss='script'</script>`);
    await expect(results.locator("mark.search-highlight")).toHaveCount(5);
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();

    expect(monitor.externalRequests).toEqual([]);
    expect(monitor.failedRequests).toEqual([]);
    expect(monitor.consoleErrors).toEqual([]);
  });
});
