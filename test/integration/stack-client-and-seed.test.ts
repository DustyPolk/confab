import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  StackClient,
  assertAvatarDownloadResponse,
  makeAvatarPng,
  waitForSetupToken,
} from "../../scripts/lib/stack-client.mjs";
import { PROJECT_ROOT, startApp, type RunningApp } from "../harness";

const execFileAsync = promisify(execFile);

const appsToStop: RunningApp[] = [];
const dirsToClean: string[] = [];

afterEach(async () => {
  while (appsToStop.length > 0) {
    const app = appsToStop.pop()!;
    await app.stop();
  }
  while (dirsToClean.length > 0) {
    fs.rmSync(dirsToClean.pop()!, { recursive: true, force: true });
  }
});

describe("Operational StackClient and scripts/seed-dev.mjs against real workerd", () => {
  it("runs setup, invites, attachments, and User Avatar upload/download/restart persistence via StackClient", async () => {
    const persistentDataDir = fs.mkdtempSync(path.join(tmpdir(), "team-chat-stack-client-restart-"));
    dirsToClean.push(persistentDataDir);

    const app = await startApp({ dataDir: persistentDataDir });
    appsToStop.push(app);

    const admin = new StackClient(app.baseUrl);
    const setupToken = await waitForSetupToken(() => app.logs.stdout.text, {
      timeoutMs: 10_000,
      intervalMs: 50,
    });

    const setupSession = await admin.setupWorkspace({
      setupToken,
      workspaceName: "Stack Client Ops Workspace",
      email: "ops-admin@example.test",
      handle: "ops-admin",
      displayName: "Ops Admin",
      password: "ops-admin-password-123",
    });
    expect(setupSession.workspace.name).toBe("Stack Client Ops Workspace");

    const avatarBytes = makeAvatarPng(
      { top: [91, 33, 182], bottom: [29, 155, 209], accent: [248, 250, 252] },
      64,
    );
    const avatarUpdated = await admin.uploadAvatar(avatarBytes);
    const imageUrl = avatarUpdated.user.avatar.imageUrl as string;
    expect(imageUrl).toMatch(/^\/api\/avatars\/avt_/);

    const { client: bob } = await admin.inviteAndAccept({
      email: "ops-bob@example.test",
      handle: "ops-bob",
      displayName: "Ops Bob",
      password: "ops-bob-password-123",
    });

    // Authenticated Member download returns 200, exact bytes, and required headers.
    assertAvatarDownloadResponse(await bob.downloadAvatar(imageUrl), avatarBytes, {
      label: "pre-restart Avatar download as Bob",
    });
    // Unauthenticated download is rejected with 401.
    const anonBefore = await admin.fork().downloadAvatar(imageUrl);
    expect(anonBefore.status).toBe(401);

    // Upload an Attachment and post a Message + Reply + Reaction + Read position.
    const general = await admin.getGeneralChannel();
    const attachmentBytes = Buffer.from("stack-client-attachment-canary");
    const upload = await admin.uploadAttachment({
      bytes: attachmentBytes,
      filename: "ops canary.bin",
      contentType: "application/octet-stream",
    });
    const root = await admin.sendMessage(general.id, {
      body: "Hello @ops-bob from StackClient",
      attachmentIds: [upload.attachment.id],
      expectedStatus: 201,
    });
    const reply = await admin.sendReply(general.id, root.id, {
      body: "Reply from @ops-admin",
      expectedStatus: 201,
    });
    expect(reply.rootMessageId).toBe(root.id);

    // Stop workerd and restart on the exact same dataDir; verify Avatar & data persist.
    await app.stop();
    appsToStop.pop();

    const restarted = await startApp({ dataDir: persistentDataDir });
    appsToStop.push(restarted);

    const restartedAdmin = new StackClient(restarted.baseUrl);
    await restartedAdmin.signIn({
      email: "ops-admin@example.test",
      password: "ops-admin-password-123",
    });
    const meAfter = await restartedAdmin.getMe();
    expect(meAfter.user.avatar.imageUrl).toBe(imageUrl);

    const restartedBob = new StackClient(restarted.baseUrl);
    await restartedBob.signIn({
      email: "ops-bob@example.test",
      password: "ops-bob-password-123",
    });
    assertAvatarDownloadResponse(await restartedBob.downloadAvatar(imageUrl), avatarBytes, {
      label: "post-restart Avatar download as Bob",
    });
    expect((await restartedAdmin.fork().downloadAvatar(imageUrl)).status).toBe(401);

    const attachmentAfter = await restartedAdmin.downloadAttachment(upload.attachment.id);
    expect(attachmentAfter.status).toBe(200);
    expect(attachmentAfter.rawBody.equals(attachmentBytes)).toBe(true);
  });

  it("executes scripts/seed-dev.mjs idempotently twice against real workerd and serves seeded PNG Avatars", async () => {
    const app = await startApp();
    appsToStop.push(app);

    const adminEmail = "seed-admin@example.test";
    const adminPassword = "seed-admin-password-123";
    const admin = new StackClient(app.baseUrl);
    const setupToken = await waitForSetupToken(() => app.logs.stdout.text, {
      timeoutMs: 10_000,
      intervalMs: 50,
    });
    await admin.setupWorkspace({
      setupToken,
      workspaceName: "Dev Seed Test Workspace",
      email: adminEmail,
      handle: "founder",
      displayName: "Founder",
      password: adminPassword,
    });

    const seedScript = path.join(PROJECT_ROOT, "scripts", "seed-dev.mjs");
    const seedEnv = {
      ...process.env,
      APP_URL: app.baseUrl,
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
    };

    // First run: creates all 5 sample users, 3 PNG Avatars, 4 channels, messages, and DMs.
    const run1 = await execFileAsync(process.execPath, [seedScript], { env: seedEnv });
    expect(run1.stdout).toContain("+ @maya (Maya Lin) [custom Avatar]");
    expect(run1.stdout).toContain("+ @priya (Priya Patel) [initials Avatar]");
    expect(run1.stdout).toContain("Seed complete!");

    const general = await admin.getGeneralChannel();
    const generalMessages1 = await admin.listMessages(general.id, { limit: 50 });
    const members1 = await admin.listAdminMembers();
    expect(members1.length).toBe(6); // admin + 5 sample users

    // Verify seeded custom PNG Avatars download cleanly with required security/cache headers.
    const maya = members1.find((m) => m.handle === "maya");
    expect(maya?.avatar?.imageUrl).toMatch(/^\/api\/avatars\/avt_/);
    const mayaExpectedPng = makeAvatarPng({
      top: [91, 33, 182],
      bottom: [29, 155, 209],
      accent: [248, 250, 252],
    });
    assertAvatarDownloadResponse(await admin.downloadAvatar(maya.avatar.imageUrl), mayaExpectedPng, {
      label: "seeded Maya PNG Avatar download",
    });

    // Second run: completely idempotent — reuses all users, channels, and messages.
    const run2 = await execFileAsync(process.execPath, [seedScript], { env: seedEnv });
    expect(run2.stdout).toContain("= @maya (Maya Lin) [custom Avatar]");
    expect(run2.stdout).toContain("= @sam (Sam Chen) [initials Avatar]");
    expect(run2.stdout).not.toContain("+ @");

    const generalMessages2 = await admin.listMessages(general.id, { limit: 50 });
    expect(generalMessages2.messages.length).toBe(generalMessages1.messages.length);
    const members2 = await admin.listAdminMembers();
    expect(members2.length).toBe(6);
  });
});
