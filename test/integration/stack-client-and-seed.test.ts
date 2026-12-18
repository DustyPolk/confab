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

  it("persists Search (including Attachment filename & Tombstone exclusion), Channel topics, Pins, and Notification preferences across a real workerd restart via StackClient", async () => {
    const persistentDataDir = fs.mkdtempSync(path.join(tmpdir(), "team-chat-stack-client-v02-"));
    dirsToClean.push(persistentDataDir);

    const app = await startApp({ dataDir: persistentDataDir });
    appsToStop.push(app);

    const admin = new StackClient(app.baseUrl);
    const setupToken = await waitForSetupToken(() => app.logs.stdout.text, {
      timeoutMs: 10_000,
      intervalMs: 50,
    });
    await admin.setupWorkspace({
      setupToken,
      workspaceName: "Stack Client v0.2 Workspace",
      email: "v02-admin@example.test",
      handle: "v02-admin",
      displayName: "V02 Admin",
      password: "v02-admin-password-123",
    });

    const { client: bob } = await admin.inviteAndAccept({
      email: "v02-bob@example.test",
      handle: "v02-bob",
      displayName: "V02 Bob",
      password: "v02-bob-password-123",
    });

    const general = await admin.getGeneralChannel();
    const engineering = await admin.createChannel({ slug: "engineering", visibility: "public" });
    await bob.joinChannel(engineering.id);

    // Channel topics: Admin updates #general, Bob updates #engineering.
    const generalTopic = "Workspace-wide announcements and release notes";
    const engineeringTopic = "Architecture, deployments, and ops drills";
    const updatedGeneral = await admin.updateChannelTopic(general.id, generalTopic);
    expect(updatedGeneral.topic).toBe(generalTopic);
    const updatedEngineering = await bob.updateChannelTopic(engineering.id, engineeringTopic);
    expect(updatedEngineering.topic).toBe(engineeringTopic);

    // Messages, Reply, Attachment filename, and a Message that will be Tombstoned.
    const attachment = await admin.uploadAttachment({
      bytes: Buffer.from("quarterly-roadmap-bytes"),
      filename: "quarterly-roadmap-2026.txt",
      contentType: "text/plain",
    });
    const rootWithAttachment = await admin.sendMessage(general.id, {
      body: "Quarterly nebula milestone recap",
      attachmentIds: [attachment.attachment.id],
      expectedStatus: 201,
    });
    const reply = await admin.sendReply(general.id, rootWithAttachment.id, {
      body: "Follow-up comet checklist inside thread",
      expectedStatus: 201,
    });
    const doomedMessage = await admin.sendMessage(engineering.id, {
      body: "Ephemeral tombstone-search-canary to delete",
      expectedStatus: 201,
    });

    // Pins: pin root + Reply in #general, then unpin the Reply so only root remains pinned.
    const pinnedRoot = await admin.pinMessage(general.id, rootWithAttachment.id, {
      expectedStatus: 201,
    });
    expect(pinnedRoot.pin.message.id).toBe(rootWithAttachment.id);
    expect(pinnedRoot.pinCount).toBe(1);

    const pinnedReply = await bob.pinMessage(general.id, reply.id, { expectedStatus: 201 });
    expect(pinnedReply.pin.message.id).toBe(reply.id);
    expect(pinnedReply.pin.rootSequence).toBe(rootWithAttachment.sequence);
    expect(pinnedReply.pinCount).toBe(2);

    const pinsBeforeUnpin = await bob.listPins(general.id);
    expect(pinsBeforeUnpin.map((p) => p.message.id)).toEqual([reply.id, rootWithAttachment.id]);

    const unpinned = await admin.unpinMessage(general.id, reply.id);
    expect(unpinned.removed).toBe(true);
    expect(unpinned.pinCount).toBe(1);

    // Search pre-restart: body, Reply body, Attachment filename, and Tombstone exclusion.
    const preBodySearch = await bob.searchMessages("nebula in:#general");
    expect(preBodySearch.results.map((r: any) => r.messageId)).toContain(rootWithAttachment.id);

    const preAttachmentSearch = await bob.searchMessages("quarterly-roadmap-2026 has:attachment");
    expect(preAttachmentSearch.results.map((r: any) => r.messageId)).toContain(
      rootWithAttachment.id,
    );

    const preDoomedSearch = await bob.searchMessages("tombstone-search-canary");
    expect(preDoomedSearch.results.map((r: any) => r.messageId)).toContain(doomedMessage.id);

    await admin.deleteMessage(doomedMessage.id);
    const postDeleteSearch = await bob.searchMessages("tombstone-search-canary");
    expect(postDeleteSearch.results).toEqual([]);

    // Notification preferences: Bob mutes #general and sets #engineering to "all".
    const mutedGeneral = await bob.setNotificationPreference(general.id, "muted");
    expect(mutedGeneral).toEqual({ conversationId: general.id, level: "muted" });
    const allEngineering = await bob.setNotificationPreference(engineering.id, "all");
    expect(allEngineering).toEqual({ conversationId: engineering.id, level: "all" });

    // Anchored message windowing (`around=`) works via StackClient.
    const aroundWindow = await bob.listMessages(general.id, {
      around: rootWithAttachment.sequence,
      limit: 10,
    });
    expect(aroundWindow.messages.some((m: any) => m.id === rootWithAttachment.id)).toBe(true);

    // Restart workerd on the exact same dataDir and verify all v0.2 state persists.
    await app.stop();
    appsToStop.pop();

    const restarted = await startApp({ dataDir: persistentDataDir });
    appsToStop.push(restarted);

    const restartedBob = new StackClient(restarted.baseUrl);
    await restartedBob.signIn({
      email: "v02-bob@example.test",
      password: "v02-bob-password-123",
    });

    // Search persists across restart (body, Reply, Attachment filename, Tombstone excluded).
    const afterBodySearch = await restartedBob.searchMessages("nebula in:#general from:@v02-admin");
    expect(afterBodySearch.results.map((r: any) => r.messageId)).toEqual([rootWithAttachment.id]);

    const afterReplySearch = await restartedBob.searchMessages("comet");
    expect(afterReplySearch.results.map((r: any) => r.messageId)).toEqual([reply.id]);

    const afterAttachmentSearch = await restartedBob.searchMessages(
      "quarterly-roadmap-2026 has:attachment",
    );
    expect(afterAttachmentSearch.results.map((r: any) => r.messageId)).toEqual([
      rootWithAttachment.id,
    ]);

    const afterTombstoneSearch = await restartedBob.searchMessages("tombstone-search-canary");
    expect(afterTombstoneSearch.results).toEqual([]);

    // Channel topics & Notification preferences persist across restart.
    const conversationsAfter = await restartedBob.listConversations();
    const generalAfter = conversationsAfter.find((c) => c.id === general.id);
    const engineeringAfter = conversationsAfter.find((c) => c.id === engineering.id);
    expect(generalAfter?.channel?.topic).toBe(generalTopic);
    expect(generalAfter?.notificationPreference).toBe("muted");
    expect(engineeringAfter?.channel?.topic).toBe(engineeringTopic);
    expect(engineeringAfter?.notificationPreference).toBe("all");

    // Pins persist across restart (only the root remains pinned).
    const pinsAfter = await restartedBob.listPins(general.id);
    expect(pinsAfter).toHaveLength(1);
    expect(pinsAfter[0].message.id).toBe(rootWithAttachment.id);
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
