import { expect, test, type Locator, type Page } from "@playwright/test";

import { completeFirstRunSetup, joinViaInvite, uniquePassword } from "../harness";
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

/** Opens a property's popup and picks one of its options. */
async function pick(scope: Page | Locator, page: Page, field: string, option: string): Promise<void> {
  await scope.getByRole("button", { name: field }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
}

function column(page: Page, name: string) {
  return page.getByRole("region", { name, exact: true });
}

test("two members run a project together in the table and on the board", async ({ browser }) => {
  await withApp(async (app) => {
    const password = uniquePassword("projects-admin");
    const setup = await completeFirstRunSetup(app, {
      workspaceName: "Projects Browser",
      email: "projects-admin@example.test",
      handle: "dana",
      displayName: "Dana Admin",
      password,
    });
    const alice = await joinViaInvite(app, setup.client, {
      email: "projects-alice@example.test",
      handle: "alice",
      displayName: "Alice Member",
    });

    const adminContext = await browser.newContext({ deviceScaleFactor: 2 });
    const aliceContext = await browser.newContext();
    const admin = await adminContext.newPage();
    const member = await aliceContext.newPage();
    const adminMonitor = monitorPage(admin, app, [401]);
    const memberMonitor = monitorPage(member, app, [401]);
    try {
      await signInThroughUi(admin, app, "projects-admin@example.test", password);
      await signInThroughUi(member, app, alice.email, alice.password);
      await waitForRealtimeConnected(admin);
      await waitForRealtimeConnected(member);

      // Alice has the empty list open and sees the Project appear.
      await member.getByRole("link", { name: "Projects", exact: true }).click();
      await expect(member.getByText("No projects in #general yet")).toBeVisible();
      await admin.getByRole("link", { name: "Projects", exact: true }).click();
      await admin.getByLabel("New project name").fill("Website relaunch");
      await admin.keyboard.press("Enter");
      await expect(admin.getByRole("heading", { name: "Website relaunch" })).toBeVisible();
      await member.getByRole("link", { name: /Website relaunch/ }).click();

      // Several Tasks typed in a row without leaving the field.
      const add = admin.getByLabel("Add a task to To do");
      for (const title of ["Write copy", "Design homepage", "Set up analytics"]) {
        await add.fill(title);
        await add.press("Enter");
        await expect(admin.getByRole("button", { name: title, exact: true })).toBeVisible();
        await expect(add).toHaveValue("");
      }
      await expect(member.getByTestId("task-row")).toHaveCount(3);

      // Inline edits by one Member show up for the other.
      await pick(member, member, "Assignee of Write copy", "Alice Member");
      await expect(
        admin.getByRole("button", { name: "Assignee of Write copy: Alice Member" }),
      ).toBeVisible();
      await pick(member, member, "Status of Write copy", "In progress");
      await expect(
        admin.getByRole("button", { name: "Status of Write copy: In progress" }),
      ).toBeVisible();

      // A popup works by keyboard, and Escape leaves the value alone.
      const priority = admin.getByRole("button", { name: "Priority of Write copy" });
      await priority.focus();
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("ArrowDown");
      await admin.keyboard.press("Enter");
      await expect(priority).toHaveAccessibleName("Priority of Write copy: Low");
      await expect(priority).toBeFocused();
      await admin.keyboard.press("Enter");
      await admin.keyboard.press("ArrowDown");
      await admin.keyboard.press("Escape");
      await expect(admin.getByRole("listbox")).toHaveCount(0);
      await expect(priority).toHaveAccessibleName("Priority of Write copy: Low");

      // The Task page saves everything as it changes.
      await admin.getByRole("button", { name: "Design homepage", exact: true }).click();
      const taskPage = admin.getByTestId("task-page");
      await taskPage.getByLabel("Description").fill("Hero, pricing and footer.");
      await pick(taskPage, admin, "Priority", "High");
      await taskPage.getByRole("button", { name: "Due" }).click();
      await admin.getByLabel("Date", { exact: true }).fill("2020-01-02");
      await shot(admin, "calendar");
      await admin.getByRole("button", { name: "January 3, 2020" }).click();
      await expect(taskPage.getByRole("button", { name: "Due: Overdue, January 3, 2020" })).toBeVisible();
      await shot(admin, "task-page");
      await expect(
        member.getByRole("button", { name: "Due date of Design homepage: Overdue" }),
      ).toBeVisible();
      // Closing right after typing still saves the text.
      await taskPage.getByLabel("Title").fill("Design the homepage");
      await admin.keyboard.press("Escape");
      await expect(taskPage).toHaveCount(0);
      await member.getByRole("button", { name: "Design the homepage", exact: true }).click();
      await expect(member.getByTestId("task-page").getByLabel("Description")).toHaveValue(
        "Hero, pricing and footer.",
      );
      await member.getByTestId("task-page").getByRole("button", { name: "Close" }).click();
      await shot(admin, "table");

      // Drag within a column and across columns; the other Member follows live.
      await admin.getByRole("button", { name: "Board" }).click();
      await expect(admin).toHaveURL(/\?view=board$/);
      await member.getByRole("button", { name: "Board" }).click();
      const card = (page: Page, title: string) =>
        page.getByTestId("task-card").filter({ hasText: title });
      await card(admin, "Set up analytics").dragTo(card(admin, "Design the homepage"), {
        targetPosition: { x: 20, y: 4 },
      });
      for (const page of [admin, member]) {
        await expect(column(page, "To do").getByTestId("task-card")).toHaveText([
          /Set up analytics/,
          /Design the homepage/,
        ]);
      }
      await card(admin, "Set up analytics").dragTo(column(admin, "Done"));
      for (const page of [admin, member]) {
        await expect(column(page, "Done").getByTestId("task-card")).toHaveText([/Set up analytics/]);
      }
      await shot(admin, "board");

      // Both see the same charts. One Member adds one and the other sees each change.
      await admin.getByRole("button", { name: "Charts" }).click();
      await member.getByRole("button", { name: "Charts" }).click();
      await expect(admin).toHaveURL(/\?view=charts$/);
      const chart = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
      await expect(chart(admin, "Tasks by status").getByRole("listitem")).toHaveText([
        /To do.*1.*33%/,
        /In progress.*1.*33%/,
        /Blocked.*0.*0%/,
        /Done.*1.*33%/,
      ]);
      await admin.getByRole("button", { name: "New chart" }).click();
      const settings = admin.getByRole("group", { name: "Chart type" });
      await expect(settings.getByRole("button", { name: "Column" })).toBeFocused();
      await expect(chart(member, "Tasks by priority")).toBeVisible();
      await admin.getByRole("button", { name: "Due date" }).click();
      await admin.getByRole("group", { name: "Split by" }).getByText("Status").click();
      await shot(admin, "chart-settings");
      await admin.keyboard.press("Escape");
      const due = chart(member, "Open tasks by due date and status");
      await expect(due.getByRole("img", { name: "Overdue: 1 task, To do 1" })).toBeVisible();

      // The arrow keys move between bars, and the figures follow.
      const people = chart(admin, "Tasks by assignee and status");
      await people.getByRole("img", { name: "Alice Member: 1 task, In progress 1" }).focus();
      await admin.keyboard.press("ArrowDown");
      await expect(people.getByRole("img", { name: /^Unassigned: 2 tasks/ })).toBeFocused();
      await expect(admin.locator(".chart-tip")).toContainText("2tasks, 67%");
      await shot(admin, "charts");
      await expect(chart(admin, "Progress over time").getByRole("img").last()).toHaveAccessibleName(
        /: 3 tasks, 1 done$/,
      );

      await member
        .getByRole("button", { name: "Edit chart: Open tasks by due date and status" })
        .click();
      await member.getByRole("button", { name: "Delete chart" }).click();
      await expect(chart(admin, "Open tasks by due date and status")).toHaveCount(0);
      for (const page of [admin, member]) {
        await page.getByRole("button", { name: "Board" }).click();
      }

      // The board survives a reload, and the list shows progress.
      await admin.reload();
      await expect(column(admin, "Done").getByTestId("task-card")).toHaveCount(1);
      await admin.getByRole("link", { name: "All projects" }).click();
      await expect(admin.getByText("1 of 3 done")).toBeVisible();
      await shot(admin, "list");

      // The tabs lead back to the Channel's Messages.
      await admin.getByRole("link", { name: "Messages", exact: true }).click();
      await expect(admin.getByRole("region", { name: "#general Messages" })).toBeVisible();
      await shot(admin, "messages");

      // Dark theme and a phone-sized window.
      await admin.goBack();
      await admin.getByRole("link", { name: /Website relaunch/ }).click();
      await admin.getByRole("button", { name: "Board" }).click();
      await admin.emulateMedia({ colorScheme: "dark" });
      await shot(admin, "board-dark");
      await admin.setViewportSize({ width: 390, height: 844 });
      // The sidebar becomes a drawer at this size; let it finish sliding away.
      await admin.evaluate(() =>
        Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))),
      );
      expect(await horizontalOverflow(admin)).toBe(0);
      await expect(admin.getByRole("button", { name: "Board" })).toBeInViewport({ ratio: 1 });
      await shot(admin, "board-phone");
      await admin.setViewportSize({ width: 1280, height: 720 });

      // Alice did not create the Project, so only Dana can delete it, and Alice sees it go.
      await expect(member.getByRole("button", { name: "Delete project" })).toHaveCount(0);
      await admin.getByRole("button", { name: "Delete project" }).click();
      await expect(admin.getByText("and its 3 tasks? This cannot be undone.")).toBeVisible();
      await admin.getByRole("button", { name: "Delete project" }).click();
      await expect(admin.getByText("No projects in #general yet")).toBeVisible();
      await expect(member.getByText("This project is not available")).toBeVisible();

      for (const monitor of [adminMonitor, memberMonitor]) {
        expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
      }
    } finally {
      await adminContext.close();
      await aliceContext.close();
    }
  });
});
