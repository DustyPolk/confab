import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { BackupStatus } from "../../src/shared/backup-status";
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

/** A status as the host writes it, for a run `hoursAgo` hours before now. */
function healthy(hoursAgo = 2): BackupStatus {
  const at = new Date(Date.now() - hoursAgo * HOUR).toISOString();
  const id = `nightly-${at.slice(0, 10)}`;
  return {
    schemaVersion: 2,
    updatedAt: at,
    run: { problems: [] },
    local: { lastAttemptAt: at, lastOutcome: "ok", failureCode: null, lastSuccessAt: at, snapshotId: id, bytes: 734_003_200, durationMs: 41_000, mode: "online", outageMs: 0, onlineFallback: null, savedSnapshot: null },
    destinations: {
      OFFSITE: { lastAttemptAt: at, lastOutcome: "ok", failureCode: null, lastSuccessAt: at, snapshotId: id, bytes: 5_242_880, durationMs: 9_000, resticSnapshot: "0257e7cc07aa", lastVerifiedAt: at },
      NAS: { lastAttemptAt: at, lastOutcome: "ok", failureCode: null, lastSuccessAt: at, snapshotId: id, bytes: 5_300_000, durationMs: 4_000, resticSnapshot: "11aa22bb33cc", lastVerifiedAt: at },
    },
    drills: { OFFSITE: { lastRunAt: at, lastOutcome: "ok", failureCode: null, lastPassedAt: at, lastPassedSnapshotId: id } },
  };
}

function failed(): BackupStatus {
  const status = healthy(1);
  const before = new Date(Date.now() - 25 * HOUR).toISOString();
  status.local = { ...status.local, lastOutcome: "failed", failureCode: "not_enough_space", lastSuccessAt: before };
  status.destinations.OFFSITE = { ...status.destinations.OFFSITE!, lastOutcome: "failed", failureCode: "auth_failed", lastSuccessAt: before };
  status.destinations.NAS = { ...status.destinations.NAS!, lastOutcome: "failed", failureCode: "repository_unreachable", lastSuccessAt: null, snapshotId: null, bytes: null, resticSnapshot: null, lastVerifiedAt: null };
  const drill = status.drills!.OFFSITE!;
  status.drills = { OFFSITE: { ...drill, lastOutcome: "failed", failureCode: "download_failed" } };
  return status;
}

function runProblem(): BackupStatus {
  const status = healthy(1);
  const before = new Date(Date.now() - 25 * HOUR).toISOString();
  status.run = { problems: ["settings_invalid", "ping_url_invalid"] };
  for (const id of ["OFFSITE", "NAS"]) {
    status.destinations[id] = { ...status.destinations[id]!, lastAttemptAt: before, lastSuccessAt: before };
  }
  return status;
}

function fellBack(): BackupStatus {
  const status = healthy(1);
  status.local = { ...status.local, mode: "quiesced", outageMs: 4_200, onlineFallback: "online_budget_exceeded" };
  return status;
}

async function post(app: RunningApp, status: BackupStatus): Promise<void> {
  const response = await fetch(app.url("/api/internal/backup-status"), {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(status),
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

    await post(app, healthy());
    await shoot(page, "2-healthy");
    await expect(notices).toHaveText(["Backups are up to date. The latest run succeeded."]);
    const offsite = backups.getByRole("region", { name: "Destination OFFSITE" });
    await expect(offsite.getByText("Succeeded", { exact: true })).toBeVisible();
    await expect(offsite.getByText("Last verified")).toBeVisible();
    await expect(offsite.getByText("Restore test")).toBeVisible();
    await expect(backups.getByRole("region", { name: "On this server" }).getByText("700 MB")).toBeVisible();

    await post(app, healthy(40));
    await shoot(page, "3-stale");
    await expect(notices).toHaveText([/^The last successful backup was 40 hours ago\./]);

    await post(app, failed());
    await shoot(page, "4-failed");
    await expect(notices.first()).toContainText("The last backup failed.");
    await expect(backups.getByRole("region", { name: "On this server" })).toContainText("The server does not have enough free disk space");
    await expect(backups.getByRole("region", { name: "Destination OFFSITE" }).getByText("Failed", { exact: true })).toBeVisible();
    await expect(backups.getByRole("region", { name: "Destination NAS" }).getByText("Never").first()).toBeVisible();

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

    expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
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
