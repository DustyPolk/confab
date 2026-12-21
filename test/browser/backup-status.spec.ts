import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  buildStatus,
  recordDrillRun,
  type BackupStatus,
  type DestinationAttempt,
  type FailureCode,
  type LocalAttempt,
  type RunProblemCode,
} from "../../scripts/lib/backup-status.mjs";
import { completeFirstRunSetup, joinViaInvite, startApp, uniquePassword, type RunningApp } from "../harness";
import { horizontalOverflow, monitorPage, signInThroughUi } from "./support";

const ADMIN = {
  workspaceName: "Backup Workspace",
  email: "backup-admin@example.test",
  handle: "backup-admin",
  displayName: "Backup Admin",
  password: uniquePassword("backup-admin"),
} as const;

const TOKEN = randomBytes(32).toString("hex");
const SHOTS = path.join("test-results", "backup-status");
const HOUR = 3_600_000;

const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const nightlyId = (at: string) => `nightly-${at.slice(0, 10)}`;

// Every status below is folded from runs by the scripts' own writer, so the page is shown only what a host can send.

function uploaded(id: string, at: string): DestinationAttempt {
  return { id, outcome: "ok", snapshotId: nightlyId(at), bytes: 5_242_880, durationMs: 9_000, resticSnapshot: "0257e7cc07aa", verifiedAt: at };
}

function refused(id: string, at: string, failureCode: FailureCode): DestinationAttempt {
  return { id, outcome: "failed", failureCode, snapshotId: nightlyId(at), durationMs: 900, verifiedAt: null };
}

const BOTH = ["OFFSITE", "NAS"];

function backupAt(
  hoursAgo: number,
  previous: BackupStatus | null,
  { local = {}, attempts = (at) => BOTH.map((id) => uploaded(id, at)), configuredIds = BOTH, problems = [] }: {
    local?: Partial<Extract<LocalAttempt, { outcome: "ok" }>> | Extract<LocalAttempt, { outcome: "failed" }>;
    attempts?: (at: string) => DestinationAttempt[];
    configuredIds?: string[];
    problems?: RunProblemCode[];
  } = {},
): BackupStatus {
  const now = ago(hoursAgo);
  const attempt: LocalAttempt =
    local.outcome === "failed"
      ? local
      : { outcome: "ok", snapshotId: nightlyId(now), bytes: 734_003_200, durationMs: 41_000, mode: "online", outageMs: 0, ...local };
  return buildStatus({ previous, now, local: attempt, attempts: attempts(now), configuredIds, problems });
}

function drillAt(hoursAgo: number, previous: BackupStatus, outcome: "ok" | "failed", failureCode: FailureCode | null = null): BackupStatus {
  return recordDrillRun({ previous, now: ago(hoursAgo), id: "OFFSITE", outcome, failureCode, snapshotId: outcome === "ok" ? previous.local.snapshotId : null })!;
}

function healthy(hoursAgo = 2): BackupStatus {
  const drilled = drillAt(hoursAgo + 70, backupAt(hoursAgo + 72, null), "ok");
  return backupAt(hoursAgo, drilled);
}

/** The local snapshot could not be taken, so nothing was uploaded. */
function failed(): BackupStatus {
  return backupAt(1, healthy(25), { local: { outcome: "failed", failureCode: "copy_failed", durationMs: 3_000 }, attempts: () => [] });
}

/** The snapshot was saved, a later local step failed, both uploads failed, and so did the last drill. */
function savedThenFailed(): BackupStatus {
  const before = backupAt(25, null, { attempts: (at) => [uploaded("OFFSITE", at), refused("NAS", at, "repository_unreachable")] });
  return backupAt(1, drillAt(20, before, "failed", "download_failed"), {
    local: { outcome: "failed", failureCode: "unknown", durationMs: 44_000, committed: { snapshotId: nightlyId(ago(1)), bytes: 736_100_352 } },
    attempts: (at) => [refused("OFFSITE", at, "auth_failed"), refused("NAS", at, "repository_unreachable")],
  });
}

function runProblem(): BackupStatus {
  return backupAt(1, healthy(25), { attempts: () => [], problems: ["settings_invalid", "ping_url_invalid"] });
}

function fellBack(): BackupStatus {
  return backupAt(1, healthy(25), { local: { mode: "quiesced", outageMs: 4_200, onlineFallback: "online_budget_exceeded" } });
}

async function post(app: RunningApp, status: BackupStatus, drill: string | null = null): Promise<void> {
  const response = await fetch(app.url("/api/internal/backup-status"), {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ drill, status }),
  });
  expect(response.status).toBe(204);
}

async function withApp(fn: (app: RunningApp) => Promise<void>): Promise<void> {
  const app = await startApp({ env: { BACKUP_STATUS_TOKEN_SHA256: createHash("sha256").update(TOKEN).digest("hex") } });
  try {
    await fn(app);
  } finally {
    await app.stop();
  }
}

const section = (page: Page) => page.getByRole("region", { name: "Backups" });

/** Reloads the page and saves the Backups section, light and dark at desktop width and light and dark narrow. */
async function shoot(page: Page, state: string): Promise<void> {
  for (const [theme, width] of [["light", 1280], ["dark", 1280], ["light", 360], ["dark", 360]] as const) {
    await page.setViewportSize({ width, height: 2600 });
    await page.evaluate((value) => window.localStorage.setItem("confab-theme", value), theme);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(section(page).getByText(/Loading backup status/)).toHaveCount(0);
    await expect(section(page).getByRole("heading", { level: 3, name: "Backups" })).toBeVisible();
    expect(await horizontalOverflow(page), `${state} ${theme} ${width}`).toBeLessThanOrEqual(0);
    await section(page).screenshot({ path: path.join(SHOTS, `${state}-${theme}-${width}.png`) });
    await page.screenshot({ path: path.join(SHOTS, `page-${state}-${theme}-${width}.png`) });
  }
}

test("Admin sees what the server's backup last reported, in every state", async ({ page }) => {
  test.setTimeout(90_000);
  await withApp(async (app) => {
    expect((await completeFirstRunSetup(app, ADMIN)).response.status).toBe(201);
    const monitor = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    await page.goto(`${app.baseUrl}/admin/workspace`);
    const backups = section(page);
    const notices = backups.getByRole("listitem");

    await expect(backups.getByText("No backup has reported yet.")).toBeVisible();
    await shoot(page, "1-empty");

    const report = healthy();
    await post(app, report);
    await shoot(page, "2-healthy");
    await expect(notices).toHaveText(["Backups are up to date. The latest run succeeded."]);
    const offsite = backups.getByRole("region", { name: "Destination OFFSITE" });
    await expect(offsite.getByText("Succeeded", { exact: true })).toBeVisible();
    await expect(offsite.getByText("Last verified")).toBeVisible();
    // The exact time is on the page, not only in a tooltip.
    const exact = await page.evaluate((iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }), report.updatedAt);
    await expect(offsite.locator("dl > div").filter({ hasText: "Last success" })).toContainText(`2 hours ago (${exact})`);
    await expect(offsite.getByText("Restore test")).toBeVisible();
    await expect(backups.getByRole("region", { name: "On this server" }).getByText("700 MB")).toBeVisible();

    await post(app, healthy(40));
    await shoot(page, "3-stale");
    await expect(notices).toHaveText([/^The last successful backup was 40 hours ago\./]);

    await post(app, failed());
    await shoot(page, "4-failed");
    await expect(notices.first()).toContainText("The last backup failed.");
    await expect(backups.getByRole("region", { name: "On this server" })).toContainText("The data could not be copied");
    await expect(offsite.getByText("Not attempted in latest run")).toBeVisible();

    await post(app, runProblem());
    await shoot(page, "5-run-problem");
    await expect(notices.filter({ hasText: "Not attempted in the latest run: NAS, OFFSITE." })).toBeVisible();
    await expect(notices.filter({ hasText: "A backup setting on the server is not valid." })).toBeVisible();
    await expect(notices.filter({ hasText: "ping URL" })).toBeVisible();
    const nas = backups.getByRole("region", { name: "Destination NAS" });
    await expect(nas.getByText("Not attempted in latest run")).toBeVisible();
    await expect(nas.getByText("Succeeded", { exact: true })).toHaveCount(0);

    await post(app, fellBack());
    await shoot(page, "6-fallback");
    await expect(notices).toHaveText([/^The backup succeeded, but chat was stopped for 4 seconds to take it\. Copying while chat was running took longer/]);

    await post(app, savedThenFailed());
    await shoot(page, "7-saved-then-failed");
    await expect(notices.first()).toHaveText("The last backup saved a snapshot, but a later step failed. What happened is described below.");
    const local = backups.getByRole("region", { name: "On this server" });
    await expect(local).toContainText(`Snapshot ${nightlyId(ago(1))} was saved, but a later step failed.`);
    // Each time stands with its own snapshot.
    const fact = (term: string) => local.locator("dl > div").filter({ hasText: term });
    await expect(fact("Last success")).toContainText("25 hours ago");
    await expect(fact("Last success")).toContainText(nightlyId(ago(25)));
    await expect(fact("Saved since")).toContainText("1 hour ago");
    await expect(fact("Saved since")).toContainText(nightlyId(ago(1)));
    await expect(offsite.getByText("Failed", { exact: true })).toBeVisible();
    await expect(nas.getByText("Never").first()).toBeVisible();

    await post(app, backupAt(1, null, { attempts: () => [], configuredIds: [] }));
    await shoot(page, "8-this-server-only");
    await expect(notices).toHaveText([/^Backups are up to date\./, /^Backups are kept on this server only\./]);

    expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
  });
});

async function setVisibility(page: Page, state: "hidden" | "visible"): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("an open page picks up a new report, and a report it cannot refresh keeps growing old", async ({ page }) => {
  await withApp(async (app) => {
    expect((await completeFirstRunSetup(app, ADMIN)).response.status).toBe(201);
    await post(app, healthy());
    await page.clock.install();
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    let requests = 0;
    let offline = false;
    await page.route("**/api/admin/backup-status", (route) => {
      requests += 1;
      return offline ? route.abort() : route.continue();
    });
    await page.goto(`${app.baseUrl}/admin/workspace`);
    const notices = section(page).getByRole("listitem");
    await expect(notices).toHaveText(["Backups are up to date. The latest run succeeded."]);

    // On the interval, while the tab stays open and visible.
    await post(app, failed());
    await page.clock.fastForward("05:01");
    await expect(notices.first()).toContainText("The last backup failed.");

    // Not while it is hidden; at once when it is visible again.
    await post(app, healthy());
    await setVisibility(page, "hidden");
    const before = requests;
    await page.clock.fastForward("30:00");
    expect(requests).toBe(before);
    await expect(notices.first()).toContainText("The last backup failed.");
    await setVisibility(page, "visible");
    await expect(notices).toHaveText(["Backups are up to date. The latest run succeeded."]);

    // With the server out of reach the report stays, says so, and ages on the server's time: 2 hours and 35 more.
    offline = true;
    await page.clock.fastForward("35:00:00");
    await expect(section(page).getByText(/could not be refreshed/)).toBeVisible();
    await expect(notices.first()).toContainText("The last successful backup was 37 hours ago.");

    offline = false;
    await page.clock.fastForward("05:01");
    await expect(section(page).getByText(/could not be refreshed/)).toHaveCount(0);
    await expect(notices).toHaveText(["Backups are up to date. The latest run succeeded."]);
  });
});

test("an open page with no report says when it cannot check again", async ({ page }) => {
  await withApp(async (app) => {
    expect((await completeFirstRunSetup(app, ADMIN)).response.status).toBe(201);
    await page.clock.install();
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    await page.goto(`${app.baseUrl}/admin/workspace`);
    await expect(section(page).getByText("No backup has reported yet.")).toBeVisible();
    await page.route("**/api/admin/backup-status", (route) => route.abort());
    await page.clock.fastForward("05:01");
    await expect(section(page).getByRole("status")).toHaveText(/^This could not be checked again, so a report may have arrived since\./);
    await expect(section(page).getByText("No backup has reported yet.")).toBeVisible();
    await page.unroute("**/api/admin/backup-status");
    await page.clock.fastForward("05:01");
    await expect(section(page).getByRole("status")).toHaveCount(0);
  });
});

test("a failed first load stays as it is while the page tries again by itself", async ({ page }) => {
  await withApp(async (app) => {
    expect((await completeFirstRunSetup(app, ADMIN)).response.status).toBe(201);
    await page.clock.install();
    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    let requests = 0;
    let offline = true;
    await page.route("**/api/admin/backup-status", (route) => {
      requests += 1;
      return offline ? route.abort() : route.continue();
    });
    await page.goto(`${app.baseUrl}/admin/workspace`);
    const alert = section(page).getByRole("alert");
    const retry = section(page).getByRole("button", { name: "Retry" });
    await expect(alert).toBeVisible();
    await retry.focus();
    // A new alert element, or a changed one, is what a screen reader announces.
    await section(page).evaluate((element) => {
      const changes: string[] = [];
      Object.assign(window, { backupSectionChanges: changes });
      new MutationObserver((records) => changes.push(...records.map((record) => record.type))).observe(element, { childList: true, subtree: true, characterData: true });
    });
    for (let round = 0; round < 3; round += 1) {
      const before = requests;
      const failed = page.waitForEvent("requestfailed");
      await page.clock.fastForward("05:01");
      await failed;
      expect(requests).toBeGreaterThan(before);
    }
    await expect(retry).toBeFocused();
    expect(await page.evaluate(() => (window as unknown as { backupSectionChanges: string[] }).backupSectionChanges)).toEqual([]);

    offline = false;
    await page.clock.fastForward("05:01");
    await expect(section(page).getByText("No backup has reported yet.")).toBeVisible();
  });
});

test("a Member cannot read the backup status, and a failed load offers a retry", async ({ page }) => {
  await withApp(async (app) => {
    const setup = await completeFirstRunSetup(app, ADMIN);
    const member = await joinViaInvite(app, setup.client);
    expect((await member.client.get("/api/admin/backup-status")).status).toBe(403);

    await signInThroughUi(page, app, ADMIN.email, ADMIN.password);
    let fail = true;
    await page.route("**/api/admin/backup-status", (route) => (fail ? route.abort() : route.continue()));
    await page.goto(`${app.baseUrl}/admin/workspace`);
    await expect(section(page).getByRole("alert")).toContainText("Could not reach the server");
    fail = false;
    await section(page).getByRole("button", { name: "Retry" }).press("Enter");
    await expect(section(page).getByText("No backup has reported yet.")).toBeVisible();
  });
});
