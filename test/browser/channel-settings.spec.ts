import { expect, test, type Browser, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import { clickMessageAction, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

interface Team {
  dana: HttpClient;
  danaId: string;
  alice: HttpClient;
  /** Opens Confab for Alice in a browser of their own. */
  openAsAlice: (browser: Browser) => Promise<Page>;
}

/** Dana signed in on `page`, and Alice, who is in every Channel that Dana adds them to. */
async function startTeam(page: Page, app: RunningApp): Promise<Team> {
  const password = uniquePassword("settings-dana");
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Channel settings",
    email: "settings-dana@example.test",
    handle: "dana",
    displayName: "Dana Admin",
    password,
  });
  const alicePassword = uniquePassword("settings-alice");
  const alice = await joinViaInvite(app, setup.client, {
    email: "settings-alice@example.test",
    handle: "alice",
    displayName: "Alice Member",
    password: alicePassword,
  });
  await signInThroughUi(page, app, "settings-dana@example.test", password);
  await waitForRealtimeConnected(page);
  return {
    dana: setup.client,
    danaId: setup.response.json<AuthSessionResponse>().user.id,
    alice: alice.client,
    openAsAlice: async (browser) => {
      const context = await browser.newContext();
      const other = await context.newPage();
      await signInThroughUi(other, app, "settings-alice@example.test", alicePassword);
      await waitForRealtimeConnected(other);
      return other;
    },
  };
}

function path(page: Page): string {
  return new URL(page.url()).pathname;
}

async function chooseOption(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Channel options" }).click();
  await page.getByRole("menuitem", { name }).click();
}

test("renaming a Channel moves nobody and keeps old links working", async ({ page, browser }) => {
  test.setTimeout(60_000);
  await withApp(async (app) => {
    const { dana, alice, openAsAlice } = await startTeam(page, app);
    const { channel } = await createChannel(alice, { slug: "plans" });
    await createChannel(alice, { slug: "taken" });
    await dana.post(`/api/channels/${channel.id}/join`);
    await sendMessage(alice, channel.id, { body: "Hello plans" });
    const created = async (kind: "notes" | "projects" | "whiteboards", key: string) =>
      (
        await alice.post(`/api/channels/${channel.id}/${kind}`, { json: { name: `My ${key}` } })
      ).json<Record<string, { id: string }>>()[key]!.id;
    const links = [
      `notes/${await created("notes", "note")}`,
      `projects/${await created("projects", "project")}`,
      `whiteboards/${await created("whiteboards", "whiteboard")}`,
    ];

    await page.goto(`${app.baseUrl}/channels/plans`);
    const composer = page.getByLabel("Message text");
    await composer.fill("Half a thou");
    await page.getByTestId("channel-members-toggle").click();
    await composer.click();
    await expect(page.getByTestId("channel-members-panel")).toBeVisible();

    const other = await openAsAlice(browser);
    await other.goto(`${app.baseUrl}/channels/plans`);
    await chooseOption(other, "Rename channel");
    const dialog = other.getByRole("dialog", { name: "Rename #plans" });
    const field = dialog.getByRole("textbox", { name: "Channel name" });
    await expect(field).toBeFocused();
    await field.fill("Not a name");
    await other.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toBeVisible();
    await field.fill("taken");
    await other.keyboard.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText(/taken|in use|already/i);
    await field.fill("ideas");
    await other.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => path(other)).toBe("/channels/ideas");

    // Dana is in the middle of a sentence, and can go on with it.
    await expect.poll(() => path(page)).toBe("/channels/ideas");
    await expect(page.getByRole("heading", { name: "#ideas" })).toBeVisible();
    await expect(composer).toBeFocused();
    await page.keyboard.type("ght");
    await expect(composer).toHaveValue("Half a thought");
    await expect(page.getByTestId("channel-members-panel")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("listitem").filter({ hasText: "Half a thought" })).toBeVisible();

    await page.goto(`${app.baseUrl}/channels/plans?message=1`);
    await expect(page.getByText("Hello plans")).toBeVisible();
    await expect.poll(() => path(page)).toBe("/channels/ideas");
    expect(new URL(page.url()).search).toBe("?message=1");
    for (const link of links) {
      await page.goto(`${app.baseUrl}/channels/plans/${link}`);
      await expect.poll(() => path(page)).toBe(`/channels/ideas/${link}`);
      await expect(page.getByRole("region", { name: /^(Note|Whiteboard|My project)$/ })).toBeVisible();
    }

    // The name goes to a new Channel, and so do its links.
    await createChannel(alice, { slug: "plans" });
    await page.goto(`${app.baseUrl}/channels/plans`);
    await expect(page.getByRole("heading", { name: "You are not a member of #plans" })).toBeVisible();
    await page.getByRole("button", { name: "Join #plans" }).click();
    await expect(page.getByPlaceholder("Message #plans")).toBeVisible();
    expect(path(page)).toBe("/channels/plans");
  });
});

test("an old name of a private Channel looks like no Channel to everyone else", async ({ page }) => {
  await withApp(async (app) => {
    const { alice } = await startTeam(page, app);
    const { channel } = await createChannel(alice, { slug: "secret", visibility: "private" });
    await alice.patch(`/api/channels/${channel.id}/name`, { json: { slug: "hidden" } });
    for (const slug of ["secret", "hidden", "never-was"]) {
      await page.goto(`${app.baseUrl}/channels/${slug}`);
      await expect(page.getByRole("heading", { name: "Channel unavailable" })).toBeVisible();
      expect(path(page)).toBe(`/channels/${slug}`);
    }
  });
});

test("an archived Channel is read-only until any member restores it", async ({ page, browser }) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    const { dana, danaId, alice, openAsAlice } = await startTeam(page, app);
    const { channel } = await createChannel(alice, { slug: "launch", visibility: "private" });
    await alice.post(`/api/channels/${channel.id}/members`, { json: { userId: danaId } });
    const mine = await sendMessage(dana, channel.id, { body: "Mine to delete" });
    const theirs = await sendMessage(alice, channel.id, { body: "We launch on Monday" });
    await alice.post(`/api/conversations/${channel.id}/pins`, {
      json: { messageId: theirs.message.id },
    });
    await alice.post(`/api/messages/${theirs.message.id}/reactions`, { json: { emoji: "👍" } });
    const project = (
      await alice.post(`/api/channels/${channel.id}/projects`, { json: { name: "Rollout" } })
    ).json<{ project: { id: string } }>().project;
    await alice.post(`/api/projects/${project.id}/tasks`, { json: { title: "Write copy" } });
    const note = (
      await alice.post(`/api/channels/${channel.id}/notes`, { json: { name: "Agenda" } })
    ).json<{ note: { id: string } }>().note;
    const board = (
      await alice.post(`/api/channels/${channel.id}/whiteboards`, { json: { name: "Sketch" } })
    ).json<{ whiteboard: { id: string } }>().whiteboard;

    // Dana writes in a note while Alice archives the Channel.
    await page.goto(`${app.baseUrl}/channels/launch/notes/${note.id}`);
    const text = page.getByRole("textbox", { name: "Note text" });
    await text.click();
    await page.keyboard.type("First point");
    await expect(page.getByTestId("note-status")).toHaveText("Saved");
    const other = await openAsAlice(browser);
    await other.goto(`${app.baseUrl}/channels/launch`);
    await chooseOption(other, "Archive channel");
    const dialog = other.getByRole("dialog", { name: "Archive #launch?" });
    await dialog.getByRole("button", { name: "Archive" }).click();
    await expect(dialog).toHaveCount(0);

    const notice = page.getByTestId("archived-notice");
    await expect(notice).toBeVisible();
    await expect(text).toHaveAttribute("contenteditable", "false");
    await expect(text).toContainText("First point");
    await expect(page.getByRole("button", { name: "Delete note" })).toHaveCount(0);
    const sidebar = page.getByRole("navigation", { name: "Channels" });
    await expect(sidebar.getByRole("link", { name: /general/ })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: /launch/ })).toHaveCount(0);

    // Messages: only Dana's own can still be deleted.
    await page.getByRole("link", { name: "Messages", exact: true }).click();
    await expect(page.getByLabel("Message text")).toHaveCount(0);
    await expect(page.getByTestId("channel-archived-badge")).toBeVisible();
    await expect(page.getByTestId("edit-channel-topic-button")).toHaveCount(0);
    const row = page.getByRole("listitem").filter({ hasText: "Mine to delete" });
    await row.hover();
    await expect(row.getByRole("button", { name: /Edit|React|Reply|Pin/ })).toHaveCount(0);
    await clickMessageAction(row, row.getByRole("button", { name: /Delete/ }));
    await row.getByRole("button", { name: "Confirm delete" }).click();
    await expect(page.getByTestId("message-tombstone")).toBeVisible();
    await expect(page.getByTestId("reaction-chip")).toBeDisabled();
    await page.getByTestId("conversation-pins-toggle").click();
    await expect(page.getByTestId("pin-item")).toBeVisible();
    await expect(page.getByTestId("pin-unpin-button")).toHaveCount(0);

    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "New project name" })).toHaveCount(0);
    await page.getByRole("link", { name: "Rollout" }).click();
    await expect(page.getByRole("button", { name: "Status of Write copy: To do" })).toBeDisabled();
    await expect(page.getByRole("button", { name: /^(New task|Rename project|Delete project)$/ })).toHaveCount(0);
    await page.getByRole("button", { name: "Write copy", exact: false }).first().click();
    const task = page.getByTestId("task-page");
    await expect(task.getByRole("textbox", { name: "Title" })).toHaveJSProperty("readOnly", true);
    await expect(task.getByRole("button", { name: "Delete task" })).toHaveCount(0);

    await task.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Board" }).click();
    await expect(page.getByTestId("task-card")).toHaveAttribute("draggable", "false");
    await expect(page.getByRole("textbox", { name: /Add a task/ })).toHaveCount(0);

    await page.goto(`${app.baseUrl}/channels/launch/whiteboards/${board.id}`);
    await expect(page.locator(".excalidraw canvas").first()).toBeVisible();
    await expect(page.locator(".excalidraw").getByRole("radio", { name: /Rectangle/ })).toHaveCount(0);

    // It can still be found, and any member brings it back.
    await page.goto(`${app.baseUrl}/search?q=Monday`);
    await expect(page.getByText("We launch on Monday").first()).toBeVisible();
    await page.goto(`${app.baseUrl}/channels`);
    const archived = page.getByRole("region", { name: "Archived" });
    await expect(archived.getByText("#launch")).toBeVisible();
    await archived.getByRole("link", { name: "Open #launch" }).click();
    await expect(notice).toBeVisible();
    await page.goto(`${app.baseUrl}/channels/launch/notes/${note.id}`);
    await notice.getByRole("button", { name: "Restore" }).click();
    await expect(notice).toHaveCount(0);
    await expect(sidebar.getByRole("link", { name: /launch/ })).toBeVisible();
    await expect(text).toHaveAttribute("contenteditable", "true");
    await text.click();
    await page.keyboard.press("End");
    await page.keyboard.type(", and more");
    await expect(page.getByTestId("note-status")).toHaveText("Saved");
    await expect(other.getByLabel("Message text")).toBeVisible();
  });
});

test("#general can be neither renamed nor archived", async ({ page }) => {
  await withApp(async (app) => {
    await startTeam(page, app);
    await expect(page.getByPlaceholder("Message #general")).toBeVisible();
    await page.getByRole("button", { name: "Channel options" }).click();
    await expect(page.getByRole("menuitem")).toHaveText(["Webhooks"]);
  });
});
