import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse } from "../../src/shared/api";
import type { ProjectResponse } from "../../src/shared/projects";
import {
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_PROJECT_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const EMAIL = "create-task@example.test";

async function setUp(app: RunningApp) {
  const password = uniquePassword("create-task");
  const setup = await completeFirstRunSetup(app, {
    workspaceName: "Create Task",
    email: EMAIL,
    handle: "dana",
    displayName: "Dana Admin",
    password,
  });
  const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
  return { client: setup.client, generalId, password };
}

async function addProject(client: HttpClient, channelId: string, name: string): Promise<string> {
  const response = await client.post(`/api/channels/${channelId}/projects`, { json: { name } });
  expect(response.status).toBe(201);
  return response.json<ProjectResponse>().project.id;
}

const dialog = (page: Page) => page.getByTestId("create-task-dialog");
const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const menu = (page: Page) => page.getByTestId("context-menu");

async function openDialog(page: Page, messageId: string): Promise<void> {
  await row(page, messageId).click({ button: "right" });
  await menu(page).getByRole("menuitem", { name: "Create task" }).click();
  await expect(dialog(page)).toBeVisible();
}

test("a Message and a Reply become Tasks that lead back to them", async ({ page }) => {
  await withApp(async (app) => {
    const { client, generalId, password } = await setUp(app);
    const { message: root } = await sendMessage(client, generalId, {
      body: `**Fix** the login page\n\n${"details ".repeat(300)}`,
    });
    const { message: reply } = await sendReply(client, generalId, root.id, { body: "And logout" });
    const monitor = monitorPage(page, app, [401, 422]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);

    // There is no Project yet, so the dialog makes one. All with the keyboard.
    await openDialog(page, root.id);
    const title = dialog(page).getByLabel("Title");
    await expect(title).toHaveValue("Fix the login page");
    await expect(title).toBeFocused();
    await expect(dialog(page).getByLabel("Description")).toHaveValue(/^\*\*Fix\*\* the login page/);
    await expect(dialog(page).getByText("its end is missing here")).toBeVisible();
    const projectName = dialog(page).getByLabel("New project name");
    await title.press("Enter");
    await expect(dialog(page).getByText("Project name is required.")).toBeVisible();
    await expect(title).toHaveValue("Fix the login page");
    await projectName.fill("Website");
    await expect(dialog(page).getByRole("alert")).toHaveCount(0);
    await dialog(page).getByRole("button", { name: "Assignee" }).press("Enter");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole("button", { name: "Assignee" }).click();
    await page.getByRole("option", { name: "Dana Admin" }).click();
    await dialog(page).getByRole("button", { name: "Due" }).click();
    await page.getByLabel("Date", { exact: true }).fill("2030-01-02");
    await page.getByRole("button", { name: "January 3, 2030" }).click();
    await shot(page, "create-task");
    await projectName.press("Enter");
    await expect(dialog(page).getByText("Task created in Website.")).toBeVisible();
    await expect(dialog(page).getByRole("link", { name: "Open task" })).toBeFocused();
    await shot(page, "create-task-done");
    await dialog(page).getByRole("button", { name: "Done" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(row(page, root.id)).toBeVisible();

    // From a Reply in its Thread, with the Project last used chosen over the newest one.
    await addProject(client, generalId, "Newer");
    await row(page, root.id).click({ button: "right" });
    await menu(page).getByRole("menuitem", { name: "Reply in thread" }).click();
    await page
      .getByTestId("thread-panel")
      .locator(`[data-message-id="${reply.id}"]`)
      .click({ button: "right" });
    await menu(page).getByRole("menuitem", { name: "Create task" }).click();
    await expect(dialog(page).getByLabel("Project", { exact: true }).locator("option:checked")).toHaveText(
      "Website",
    );
    await expect(dialog(page).getByLabel("Title")).toHaveValue("And logout");
    await dialog(page).getByRole("button", { name: "Create task" }).click();
    await dialog(page).getByRole("link", { name: "Open task" }).click();

    // The Task leads back to the Reply, in its Thread, and Back returns to the Task.
    const taskPage = page.getByTestId("task-page");
    await expect(taskPage.getByLabel("Title")).toHaveValue("And logout");
    await shot(page, "task-from-message");
    await page.reload();
    await taskPage.getByRole("link", { name: "From a message" }).click();
    await expect(
      page.getByTestId("thread-panel").locator(`[data-message-id="${reply.id}"]`),
    ).toBeInViewport();
    await page.goBack();
    await expect(taskPage).toBeVisible();

    // The other Task has what was chosen. Its Message is deleted while it is open.
    await taskPage.getByRole("button", { name: "Close" }).click();
    await expect(page).not.toHaveURL(/task=/);
    await page.getByRole("button", { name: "Fix the login page", exact: true }).click();
    await expect(taskPage.getByRole("button", { name: "Assignee: Dana Admin" })).toBeVisible();
    await expect(taskPage.getByRole("button", { name: "Due: January 3, 2030" })).toBeVisible();
    await expect(taskPage.getByRole("link", { name: "From a message" })).toBeVisible();
    await deleteMessage(client, root.id);
    await expect(taskPage.getByText("From a message that was deleted")).toBeVisible();
    await expect(taskPage.getByRole("link")).toHaveCount(0);
    expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
  });
});

test("Create task keeps what was typed at a limit, and is only in Channels that can change", async ({
  browser,
}) => {
  await withApp(
    async (app) => {
      const { client, generalId, password } = await setUp(app);
      const bob = await joinViaInvite(app, client, {
        email: "bob@example.test",
        handle: "bob",
        displayName: "Bob",
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const { message } = await sendMessage(client, generalId, { body: "Plan the party" });
      const { channel } = await createChannel(client, { slug: "old", visibility: "public" });
      const old = await sendMessage(client, channel.id, { body: "Archived" });
      expect((await client.post(`/api/channels/${channel.id}/archive`)).status).toBe(200);
      const dm = await sendDirectMessage(client, bobId, { body: "Just us" });
      const roomy = await addProject(client, generalId, "Roomy");
      const full = await addProject(client, generalId, "Full");
      for (let index = 0; index < 48; index += 1) {
        await addProject(client, generalId, `Project ${index}`);
      }
      for (let batch = 0; batch < 25; batch += 1) {
        const added = await Promise.all(
          Array.from({ length: 20 }, () =>
            client.post(`/api/projects/${full}/tasks`, { json: { title: "x" } }),
          ),
        );
        expect(added.every(({ status }) => status === 201)).toBe(true);
      }

      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const page = await context.newPage();
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/channels/general`);
      await waitForRealtimeConnected(page);
      await row(page, message.id).getByTestId("message-more-button").click();
      await menu(page).getByRole("menuitem", { name: "Create task" }).click();
      const project = dialog(page).getByLabel("Project", { exact: true });
      await expect(dialog(page).getByText("This channel has 50 projects")).toBeVisible();
      await expect(project.getByRole("option", { name: "New project…" })).toHaveCount(0);
      await dialog(page).getByLabel("Title").fill("Plan the big party");
      await project.selectOption(full);
      await expect(dialog(page).getByText("This project has 500 tasks")).toBeVisible();
      await expect(dialog(page).getByRole("button", { name: "Create task" })).toBeDisabled();
      expect(await horizontalOverflow(page)).toBe(0);
      await shot(page, "create-task-phone");
      await project.selectOption(roomy);
      await expect(dialog(page).getByLabel("Title")).toHaveValue("Plan the big party");
      await dialog(page).getByRole("button", { name: "Create task" }).click();
      await expect(dialog(page).getByText("Task created in Roomy.")).toBeVisible();
      await dialog(page).getByRole("button", { name: "Done" }).click();

      for (const [path, id] of [
        [`/dm/${dm.conversation.id}`, dm.message.id],
        ["/channels/old", old.message.id],
      ] as const) {
        await page.goto(`${app.baseUrl}${path}`);
        await row(page, id).click({ button: "right" });
        await expect(menu(page).getByRole("menuitem", { name: "Copy text" })).toBeVisible();
        await expect(menu(page).getByRole("menuitem", { name: "Create task" })).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      await context.close();
    },
    { env: { PROJECT_WRITE_RATE_LIMIT_MAX: "2000" } },
  );
});
