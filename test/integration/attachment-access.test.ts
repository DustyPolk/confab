import { describe, expect, it } from "vitest";

import {
  createChannel,
  downloadAttachment,
  sendDirectMessage,
  sendMessage,
  uploadAttachment,
  uploadPendingAttachment,
  type HttpClient,
  type HttpResponse,
} from "../harness";
import {
  expectError,
  joinMember,
  setupAdmin,
  testBytes,
  withApp,
  type AdminSession,
  type MemberSession,
} from "./attachment-helpers";

interface SeededAttachment {
  attachmentId: string;
  bytes: Uint8Array;
  conversationId: string;
}

async function seedChannelAttachment(
  client: HttpClient,
  conversationId: string,
  filename: string,
  seed: number,
): Promise<SeededAttachment> {
  const bytes = testBytes(40 + seed, seed);
  const uploaded = await uploadPendingAttachment(client, {
    filename,
    contentType: "application/octet-stream",
    bytes,
  });
  const sent = await sendMessage(client, conversationId, {
    body: `Attachment ${filename}`,
    attachmentIds: [uploaded.attachment.id],
  });
  expect(sent.message.attachments).toEqual([uploaded.attachment]);
  return { attachmentId: uploaded.attachment.id, bytes, conversationId };
}

function expectDownloadStatus(
  response: HttpResponse,
  expected: 200 | 404,
): void {
  if (expected === 200) {
    expect(response.status).toBe(200);
  } else {
    expectError(response, 404, "attachment_not_found");
  }
}

describe("Attachment download access follows Conversation membership", () => {
  it("allows current public Channel members, denies non-members and non-member Admins, and follows leave/rejoin", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-public-access");
      const bob = await joinMember(app, admin, "bob-public-access");
      const carol = await joinMember(app, admin, "carol-public-access");

      // Alice creates the public Channel; the Workspace Admin never joins it.
      const room = await createChannel(alice.client, {
        slug: "public-access-room",
        visibility: "public",
      });
      const channelId = room.channel.id;
      expect((await bob.client.post(`/api/channels/${channelId}/join`)).status).toBe(200);
      const seeded = await seedChannelAttachment(alice.client, channelId, "public.txt", 1);

      // Current members can stream the Attachment; access is not Admin-based.
      expectDownloadStatus(await downloadAttachment(alice.client, seeded.attachmentId), 200);
      expectDownloadStatus(await downloadAttachment(bob.client, seeded.attachmentId), 200);

      // Non-member Member and non-member Admin both receive the generic 404.
      const carolDenied = await downloadAttachment(carol.client, seeded.attachmentId);
      const adminDenied = await downloadAttachment(admin.client, seeded.attachmentId);
      const unknownDenied = await downloadAttachment(alice.client, "att_unknown000000");
      expectDownloadStatus(carolDenied, 404);
      expectDownloadStatus(adminDenied, 404);
      expect(carolDenied.bodyText).toBe(unknownDenied.bodyText);
      expect(adminDenied.bodyText).toBe(unknownDenied.bodyText);
      expect(carolDenied.bodyText).not.toContain("public.txt");

      // The non-member Admin may still moderate the public Channel's Message;
      // deleting it removes Attachment access for everyone.
      const adminDelete = await admin.client.delete(
        `/api/messages/${(await findMessageId(alice.client, channelId))}`,
      );
      expect(adminDelete.status).toBe(200);
      expectDownloadStatus(await downloadAttachment(alice.client, seeded.attachmentId), 404);
      expectDownloadStatus(await downloadAttachment(bob.client, seeded.attachmentId), 404);

      // A fresh Attachment for leave/rejoin checks.
      const second = await seedChannelAttachment(alice.client, channelId, "second.txt", 2);
      expectDownloadStatus(await downloadAttachment(bob.client, second.attachmentId), 200);

      // Leaving drops download access; joining again restores it.
      expect((await bob.client.post(`/api/channels/${channelId}/leave`)).status).toBe(200);
      expectDownloadStatus(await downloadAttachment(bob.client, second.attachmentId), 404);
      expectDownloadStatus(await downloadAttachment(alice.client, second.attachmentId), 200);
      expect((await bob.client.post(`/api/channels/${channelId}/join`)).status).toBe(200);
      expectDownloadStatus(await downloadAttachment(bob.client, second.attachmentId), 200);

      // The author also loses download access after leaving the Channel.
      expect((await alice.client.post(`/api/channels/${channelId}/leave`)).status).toBe(200);
      expectDownloadStatus(await downloadAttachment(alice.client, second.attachmentId), 404);
      expectDownloadStatus(await downloadAttachment(bob.client, second.attachmentId), 200);
    });
  });

  it("restricts private Channel Attachments to current members, including non-member Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-private-access");
      const bob = await joinMember(app, admin, "bob-private-access");
      const carol = await joinMember(app, admin, "carol-private-access");

      const room = await createChannel(alice.client, {
        slug: "private-access-room",
        visibility: "private",
      });
      const channelId = room.channel.id;
      expect(
        (
          await alice.client.post(`/api/channels/${channelId}/members`, {
            json: { userId: bob.userId },
          })
        ).status,
      ).toBe(200);

      const seeded = await seedChannelAttachment(alice.client, channelId, "private.txt", 3);
      const unknown = await downloadAttachment(alice.client, "att_unknown000000");

      expectDownloadStatus(await downloadAttachment(alice.client, seeded.attachmentId), 200);
      expectDownloadStatus(await downloadAttachment(bob.client, seeded.attachmentId), 200);

      for (const outsider of [carol.client, admin.client]) {
        const denied = await downloadAttachment(outsider, seeded.attachmentId);
        expectDownloadStatus(denied, 404);
        expect(denied.bodyText).toBe(unknown.bodyText);
      }

      // Removing Bob drops his download access immediately; re-adding restores it.
      expect(
        (
          await alice.client.delete(`/api/channels/${channelId}/members/${bob.userId}`)
        ).status,
      ).toBe(200);
      expectDownloadStatus(await downloadAttachment(bob.client, seeded.attachmentId), 404);
      expectDownloadStatus(await downloadAttachment(alice.client, seeded.attachmentId), 200);
      expect(
        (
          await alice.client.post(`/api/channels/${channelId}/members`, {
            json: { userId: bob.userId },
          })
        ).status,
      ).toBe(200);
      expectDownloadStatus(await downloadAttachment(bob.client, seeded.attachmentId), 200);
    });
  });

  it("restricts DM Attachments to the two participants and denies other Members and Admins", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-dm-access");
      const bob = await joinMember(app, admin, "bob-dm-access");
      const carol = await joinMember(app, admin, "carol-dm-access");

      const bytes = testBytes(52, 4);
      const uploaded = await uploadPendingAttachment(alice.client, {
        filename: "dm-private.pdf",
        contentType: "application/pdf",
        bytes,
      });
      const sent = await sendDirectMessage(alice.client, bob.userId, {
        body: "",
        attachmentIds: [uploaded.attachment.id],
      });
      const conversationId = sent.conversation.id;

      for (const participant of [alice.client, bob.client]) {
        const downloaded = await downloadAttachment(participant, uploaded.attachment.id);
        expect(downloaded.status).toBe(200);
        expect(Array.from(downloaded.body)).toEqual(Array.from(bytes));
      }

      const unknown = await downloadAttachment(alice.client, "att_unknown000000");
      for (const outsider of [carol.client, admin.client]) {
        const denied = await downloadAttachment(outsider, uploaded.attachment.id);
        expectDownloadStatus(denied, 404);
        expect(denied.bodyText).toBe(unknown.bodyText);
      }

      // A Member who is not a DM participant cannot read the DM's Messages either,
      // so the Attachment ID cannot be discovered or downloaded from the API.
      const carolTimeline = await carol.client.get(
        `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      );
      expect(carolTimeline.status).toBe(404);
      expect(carolTimeline.bodyText).not.toContain(uploaded.attachment.id);
    });
  });

  it("revokes Attachment upload and download immediately on deactivation and restores access on reactivation", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-deactivated-access");
      const bob = await joinMember(app, admin, "bob-deactivated-access");

      const bytes = testBytes(60, 5);
      const uploaded = await uploadPendingAttachment(bob.client, {
        filename: "before-deactivation.txt",
        contentType: "text/plain",
        bytes,
      });
      const sent = await sendDirectMessage(bob.client, alice.userId, {
        body: "DM before deactivation",
        attachmentIds: [uploaded.attachment.id],
      });
      expect((await downloadAttachment(alice.client, uploaded.attachment.id)).status).toBe(200);

      // Deactivate Bob; his existing session is revoked immediately.
      const deactivate = await admin.client.patch(`/api/admin/members/${bob.userId}`, {
        json: { status: "deactivated" },
      });
      expect(deactivate.status).toBe(200);

      const bobDownload = await downloadAttachment(bob.client, uploaded.attachment.id);
      expectError(bobDownload, 401, "unauthenticated");
      const bobUpload = await uploadAttachment(bob.client, {
        filename: "deactivated.txt",
        contentType: "text/plain",
        bytes: testBytes(8),
      });
      expectError(bobUpload, 401, "unauthenticated");

      // The other participant keeps access while Bob is deactivated.
      expect((await downloadAttachment(alice.client, uploaded.attachment.id)).status).toBe(200);
      expectError(
        await downloadAttachment(alice.client, "att_unknown000000"),
        404,
        "attachment_not_found",
      );

      // Reactivate Bob; a fresh sign-in regains access to the same Attachment.
      const reactivate = await admin.client.patch(`/api/admin/members/${bob.userId}`, {
        json: { status: "active" },
      });
      expect(reactivate.status).toBe(200);
      const freshBob = app.client();
      const login = await freshBob.post("/api/auth/login", {
        json: { email: bob.email, password: bob.password },
      });
      expect(login.status).toBe(200);
      const bobAgain = await downloadAttachment(freshBob, uploaded.attachment.id);
      expect(bobAgain.status).toBe(200);
      expect(Array.from(bobAgain.body)).toEqual(Array.from(bytes));
      expect(sent.conversation.id).toBeTruthy();
    });
  });
});

async function findMessageId(client: HttpClient, conversationId: string): Promise<string> {
  const response = await client.get(
    `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
  );
  expect(response.status).toBe(200);
  const body = response.json<{ messages: Array<{ id: string }> }>();
  const first = body.messages[0];
  if (first === undefined) {
    throw new Error("Expected at least one Message in the Conversation.");
  }
  return first.id;
}
