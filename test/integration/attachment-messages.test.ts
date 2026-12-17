import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_COUNT_ERROR,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "../../src/shared/attachments";
import {
  connectRealtime,
  createChannel,
  deleteMessage,
  downloadAttachment,
  editMessage,
  fetchThread,
  patchMessage,
  postDirectMessage,
  postMessage,
  postReply,
  realtimeEvents,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniqueClientMessageId,
  uploadPendingAttachment,
  waitForRealtimeEvent,
  type HttpClient,
} from "../harness";
import {
  expectAttachmentFields,
  expectError,
  joinMember,
  listMessages,
  setupAdmin,
  testBytes,
  withApp,
  type AdminSession,
  type MemberSession,
} from "./attachment-helpers";
import type {
  ApiErrorBody,
  ConversationListResponse,
  SendMessageResponse,
  UploadAttachmentResponse,
} from "../../src/shared/api";

async function createPublicRoom(
  admin: AdminSession,
  members: readonly MemberSession[],
  slug: string,
): Promise<string> {
  const room = await createChannel(admin.client, { slug, visibility: "public" });
  for (const member of members) {
    const joined = await member.client.post(`/api/channels/${room.channel.id}/join`);
    expect(joined.status).toBe(200);
  }
  return room.channel.id;
}

async function uploadTiny(
  client: HttpClient,
  filename: string,
  seed = 0,
): Promise<UploadAttachmentResponse["attachment"]> {
  const uploaded = await uploadPendingAttachment(client, {
    filename,
    contentType: "application/octet-stream",
    bytes: testBytes(24 + seed, seed),
  });
  return uploaded.attachment;
}

describe("Attachment Messages across roots, Replies, and DMs", () => {
  it("sends Attachment-only roots, Replies, and DMs and carries metadata consistently in reads and realtime events", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-msg");
      const bob = await joinMember(app, admin, "bob-msg");
      const room = await createPublicRoom(admin, [alice, bob], "attach-messages-room");

      const bobSocket = await connectRealtime(app, bob.client);
      try {
        // --- Attachment-only root Message ---
        const rootFile = await uploadPendingAttachment(alice.client, {
          filename: "root-photo.png",
          contentType: "image/png",
          bytes: testBytes(64, 1),
        });
        const rootClientId = uniqueClientMessageId();
        const sentRoot = await sendMessage(alice.client, room, {
          body: "",
          clientMessageId: rootClientId,
          attachmentIds: [rootFile.attachment.id],
        });
        expect(sentRoot.message.body).toBe("");
        expect(sentRoot.message.attachments).toEqual([rootFile.attachment]);
        expect(sentRoot.message.rootMessageId).toBeNull();

        const rootEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === sentRoot.message.id,
        );
        expect(rootEvent.payload.conversationId).toBe(room);
        expect(rootEvent.payload.rootMessageId).toBeNull();
        expect(rootEvent.payload.rootThread).toBeNull();
        expect(rootEvent.payload.message.body).toBe("");
        expect(rootEvent.payload.message.attachments).toEqual([rootFile.attachment]);
        // Events never carry R2 keys or download URLs beyond the opaque ID.
        expect(JSON.stringify(rootEvent)).not.toContain("obj_");

        // --- Attachment-only Reply with whitespace body (normalized to "") ---
        const replyFile = await uploadPendingAttachment(bob.client, {
          filename: "reply-notes.txt",
          contentType: "text/plain; charset=utf-8",
          bytes: testBytes(48, 2),
        });
        const sentReply = await sendReply(bob.client, room, sentRoot.message.id, {
          body: "   ",
          attachmentIds: [replyFile.attachment.id],
        });
        expect(sentReply.message.body).toBe("");
        expect(sentReply.message.attachments).toEqual([replyFile.attachment]);
        expect(sentReply.message.rootMessageId).toBe(sentRoot.message.id);
        expect(sentReply.thread.replyCount).toBe(1);

        const replyEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (event) => event.payload.message.id === sentReply.message.id,
        );
        expect(replyEvent.payload.rootMessageId).toBe(sentRoot.message.id);
        expect(replyEvent.payload.rootThread?.replyCount).toBe(1);
        expect(replyEvent.payload.message.attachments).toEqual([replyFile.attachment]);

        // Reads are consistent: main timeline, Thread root, and Replies.
        const timeline = await listMessages(alice.client, room);
        expect(timeline.body.messages).toHaveLength(1);
        expect(timeline.body.messages[0]?.attachments).toEqual([rootFile.attachment]);
        const thread = await fetchThread(alice.client, room, sentRoot.message.id);
        expect(thread.root.attachments).toEqual([rootFile.attachment]);
        expect(thread.replies).toHaveLength(1);
        expect(thread.replies[0]?.attachments).toEqual([replyFile.attachment]);

        // --- Attachment-only first DM Message ---
        const dmFile = await uploadPendingAttachment(alice.client, {
          filename: "dm-doc.pdf",
          contentType: "application/pdf",
          bytes: testBytes(72, 3),
        });
        const aliceSocket = await connectRealtime(app, alice.client);
        try {
          const dmSent = await sendDirectMessage(alice.client, bob.userId, {
            body: "",
            attachmentIds: [dmFile.attachment.id],
          });
          expect(dmSent.conversation.kind).toBe("dm");
          expect(dmSent.message.body).toBe("");
          expect(dmSent.message.attachments).toEqual([dmFile.attachment]);

          const dmEvent = await waitForRealtimeEvent(
            bobSocket,
            "message.created",
            (event) => event.payload.message.id === dmSent.message.id,
          );
          expect(dmEvent.payload.conversationId).toBe(dmSent.conversation.id);
          expect(dmEvent.payload.message.attachments).toEqual([dmFile.attachment]);

          // Both participants read the DM with Attachment metadata.
          const bobConversations = await bob.client.get("/api/conversations");
          const bobDm = bobConversations
            .json<ConversationListResponse>()
            .conversations.find((entry) => entry.id === dmSent.conversation.id);
          expect(bobDm?.kind).toBe("dm");
          const bobTimeline = await listMessages(bob.client, dmSent.conversation.id);
          expect(bobTimeline.body.messages[0]?.attachments).toEqual([dmFile.attachment]);
          const aliceTimeline = await listMessages(alice.client, dmSent.conversation.id);
          expect(aliceTimeline.body.messages[0]?.attachments).toEqual([dmFile.attachment]);

          // Both participants can download the DM Attachment.
          for (const participant of [alice.client, bob.client]) {
            const downloaded = await downloadAttachment(participant, dmFile.attachment.id);
            expect(downloaded.status).toBe(200);
            expect(downloaded.headers.get("content-type")).toBe("application/pdf");
            expect(downloaded.headers.get("content-disposition")).toMatch(/^attachment; /);
          }
        } finally {
          await aliceSocket.close();
        }
      } finally {
        await bobSocket.close();
      }

      // --- Reconnect re-fetch: metadata is authoritative over HTTP ---
      const bobReconnected = await connectRealtime(app, bob.client);
      try {
        const lateFile = await uploadPendingAttachment(alice.client, {
          filename: "after-drop.txt",
          contentType: "text/plain",
          bytes: testBytes(30, 4),
        });
        const late = await sendMessage(alice.client, room, {
          body: "After reconnect",
          attachmentIds: [lateFile.attachment.id],
        });
        await waitForRealtimeEvent(
          bobReconnected,
          "message.created",
          (event) => event.payload.message.id === late.message.id,
        );
        const refetched = await listMessages(bob.client, room);
        const found = refetched.body.messages.find((message) => message.id === late.message.id);
        expect(found?.attachments).toEqual([lateFile.attachment]);
      } finally {
        await bobReconnected.close();
      }
    });
  });

  it("never sends Attachment-bearing events to Members without Conversation access", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-private-fanout");
      const bob = await joinMember(app, admin, "bob-private-fanout");
      const carol = await joinMember(app, admin, "carol-private-fanout");

      const room = await createChannel(alice.client, {
        slug: "private-attach-fanout",
        visibility: "private",
      });
      expect((await alice.client.post(`/api/channels/${room.channel.id}/members`, {
        json: { userId: bob.userId },
      })).status).toBe(200);

      const bobSocket = await connectRealtime(app, bob.client);
      const carolSocket = await connectRealtime(app, carol.client);
      const adminSocket = await connectRealtime(app, admin.client);
      try {
        const file = await uploadPendingAttachment(alice.client, {
          filename: "private-secret.txt",
          contentType: "text/plain",
          bytes: testBytes(32, 9),
        });
        const sent = await sendMessage(alice.client, room.channel.id, {
          body: "Private attachment",
          attachmentIds: [file.attachment.id],
        });
        const event = await waitForRealtimeEvent(
          bobSocket,
          "message.created",
          (candidate) => candidate.payload.message.id === sent.message.id,
        );
        expect(event.payload.message.attachments).toEqual([file.attachment]);

        // Give non-member sockets a bounded window to (incorrectly) receive anything.
        await new Promise((resolve) => setTimeout(resolve, 250));
        for (const socket of [carolSocket, adminSocket]) {
          const events = realtimeEvents(socket);
          expect(events.some((entry) => entry.type === "message.created")).toBe(false);
          expect(JSON.stringify(events)).not.toContain(file.attachment.id);
          expect(JSON.stringify(events)).not.toContain("private-secret");
        }
      } finally {
        await Promise.all([bobSocket.close(), carolSocket.close(), adminSocket.close()]);
      }
    });
  });
});

describe("Attachment claim limits, atomicity, concurrency, and idempotency", () => {
  it("enforces the 10-Attachment boundary on roots, Replies, and DMs and rejects too many IDs atomically", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-limit-claim");
      const bob = await joinMember(app, admin, "bob-limit-claim");
      const room = await createPublicRoom(admin, [alice, bob], "claim-limit-room");

      const files = [];
      for (let index = 0; index < MAX_ATTACHMENTS_PER_MESSAGE + 1; index += 1) {
        files.push(await uploadTiny(alice.client, `limit-${index + 1}.bin`, index));
      }
      const allIds = files.map((file) => file.id);
      const tenIds = allIds.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);

      // 11 IDs are rejected at validation before any claim; nothing is claimed.
      const eleven = await postMessage(alice.client, room, {
        body: "Too many",
        attachmentIds: allIds,
      });
      const tooManyError = expectAttachmentFields(eleven, ATTACHMENT_COUNT_ERROR);
      expect(tooManyError).toBe("You can attach up to 10 files per message.");
      expect((await listMessages(alice.client, room)).body.messages).toEqual([]);

      // Exactly 10 root Attachments succeed in display order; the 11th stays pending.
      const root = await sendMessage(alice.client, room, {
        body: "",
        attachmentIds: tenIds,
      });
      expect(root.message.attachments).toEqual(files.slice(0, 10));
      const last = await sendMessage(alice.client, room, {
        body: "Eleventh later",
        attachmentIds: [allIds[10]!],
      });
      expect(last.message.attachments).toEqual([files[10]]);

      // 11 Attachments on a Reply are rejected the same way, atomically.
      const replyFiles = [];
      for (let index = 0; index < MAX_ATTACHMENTS_PER_MESSAGE + 1; index += 1) {
        replyFiles.push(await uploadTiny(bob.client, `reply-limit-${index + 1}.bin`, 20 + index));
      }
      const replyEleven = await postReply(bob.client, room, root.message.id, {
        body: "Too many in reply",
        attachmentIds: replyFiles.map((file) => file.id),
      });
      expectAttachmentFields(replyEleven, ATTACHMENT_COUNT_ERROR);
      const threadBefore = await fetchThread(alice.client, room, root.message.id);
      expect(threadBefore.replyCount).toBe(0);

      // 10 Attachments on a Reply succeed, and the 11th remains pending.
      const reply = await sendReply(bob.client, room, root.message.id, {
        body: "",
        attachmentIds: replyFiles.slice(0, 10).map((file) => file.id),
      });
      expect(reply.message.attachments).toEqual(replyFiles.slice(0, 10));
      const leftoverReply = await sendReply(bob.client, room, root.message.id, {
        body: "Last reply file",
        attachmentIds: [replyFiles[10]!.id],
      });
      expect(leftoverReply.message.attachments).toEqual([replyFiles[10]]);

      // A new DM's first Message can carry 10 Attachments at the boundary.
      const dmFiles = [];
      for (let index = 0; index < MAX_ATTACHMENTS_PER_MESSAGE; index += 1) {
        dmFiles.push(await uploadTiny(alice.client, `dm-${index + 1}.bin`, 40 + index));
      }
      const dm = await sendDirectMessage(alice.client, bob.userId, {
        body: "",
        attachmentIds: dmFiles.map((file) => file.id),
      });
      expect(dm.message.attachments).toEqual(dmFiles);
    });
  });

  it("claims atomically under concurrency and rejects foreign, already-claimed, duplicate, and conflicting IDs", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-claim");
      const bob = await joinMember(app, admin, "bob-claim");
      const carol = await joinMember(app, admin, "carol-claim");
      const room = await createPublicRoom(admin, [alice, bob], "claim-room");

      // --- Atomic failure: one unknown ID leaves the valid pending ID unclaimed ---
      const validA = await uploadTiny(alice.client, "atomic-a.bin", 1);
      const atomicFail = await postMessage(alice.client, room, {
        body: "Atomic",
        attachmentIds: [validA.id, "att_unknown000000"],
      });
      expectAttachmentFields(atomicFail, "One or more Attachments are unavailable.");
      expect((await listMessages(alice.client, room)).body.messages).toEqual([]);
      const atomicOk = await sendMessage(alice.client, room, {
        body: "Now it works",
        attachmentIds: [validA.id],
      });
      expect(atomicOk.message.attachments).toEqual([validA]);

      // --- Already claimed is rejected for a new Message ---
      const alreadyClaimed = await postMessage(alice.client, room, {
        body: "Reuse",
        attachmentIds: [validA.id],
      });
      expectAttachmentFields(
        alreadyClaimed,
        "One or more Attachments are already attached to another Message.",
      );
      expect((await listMessages(alice.client, room)).body.messages).toHaveLength(1);

      // --- Duplicate IDs are rejected at validation and claim nothing ---
      const dupFile = await uploadTiny(alice.client, "dup.bin", 2);
      const duplicate = await postMessage(alice.client, room, {
        body: "Duplicates",
        attachmentIds: [dupFile.id, dupFile.id],
      });
      expectAttachmentFields(duplicate, /unique/i);
      const afterDup = await sendMessage(alice.client, room, {
        body: "One use",
        attachmentIds: [dupFile.id],
      });
      expect(afterDup.message.attachments).toEqual([dupFile]);

      // --- Foreign pending ID rejected like an unknown one, and never claimed ---
      const foreignFile = await uploadTiny(bob.client, "foreign.bin", 3);
      const foreign = await postMessage(alice.client, room, {
        body: "Foreign",
        attachmentIds: [foreignFile.id],
      });
      expectAttachmentFields(foreign, "One or more Attachments are unavailable.");
      const bobUsesOwn = await sendMessage(bob.client, room, {
        body: "Mine",
        attachmentIds: [foreignFile.id],
      });
      expect(bobUsesOwn.message.attachments).toEqual([foreignFile]);

      // --- Concurrent claims: exactly one Message wins, the other is rejected ---
      const contested = await uploadTiny(alice.client, "contested.bin", 4);
      const [firstAttempt, secondAttempt] = await Promise.all([
        postMessage(alice.client, room, {
          body: "Contender one",
          attachmentIds: [contested.id],
        }),
        postMessage(alice.client, room, {
          body: "Contender two",
          attachmentIds: [contested.id],
        }),
      ]);
      const statuses = [firstAttempt.status, secondAttempt.status].sort();
      expect(statuses).toEqual([201, 422]);
      const winner = firstAttempt.status === 201 ? firstAttempt : secondAttempt;
      const loser = firstAttempt.status === 201 ? secondAttempt : firstAttempt;
      const winnerMessage = winner.json<SendMessageResponse>().message;
      expect(winnerMessage.attachments).toEqual([contested]);
      expectAttachmentFields(loser, "One or more Attachments are already attached to another Message.");
      const afterRace = await listMessages(alice.client, room);
      expect(afterRace.body.messages.filter((message) => message.body.startsWith("Contender"))).toHaveLength(1);

      // --- Concurrent idempotent retries with the same key and Attachment ---
      const idemFile = await uploadTiny(alice.client, "idem-race.bin", 5);
      const idemKey = uniqueClientMessageId();
      const [idemFirst, idemSecond] = await Promise.all([
        postMessage(alice.client, room, {
          body: "Idem race",
          clientMessageId: idemKey,
          attachmentIds: [idemFile.id],
        }),
        postMessage(alice.client, room, {
          body: "Idem race",
          clientMessageId: idemKey,
          attachmentIds: [idemFile.id],
        }),
      ]);
      expect([idemFirst.status, idemSecond.status].sort()).toEqual([200, 201]);
      const idemA = idemFirst.json<SendMessageResponse>().message;
      const idemB = idemSecond.json<SendMessageResponse>().message;
      expect(idemA.id).toBe(idemB.id);
      expect(idemA.attachments).toEqual([idemFile]);
      expect(idemB.attachments).toEqual([idemFile]);
      expect(
        (await listMessages(alice.client, room)).body.messages.filter(
          (message) => message.body === "Idem race",
        ),
      ).toHaveLength(1);

      // --- Idempotent replay compatibility includes the ordered Attachment list ---
      const replayFileA = await uploadTiny(alice.client, "replay-a.bin", 6);
      const replayFileB = await uploadTiny(alice.client, "replay-b.bin", 7);
      const replayKey = uniqueClientMessageId();
      const original = await sendMessage(alice.client, room, {
        body: "Replay me",
        clientMessageId: replayKey,
        attachmentIds: [replayFileA.id, replayFileB.id],
      });
      expect(original.message.attachments).toEqual([replayFileA, replayFileB]);

      // Matching retry returns the original Message without re-claiming or duplicating.
      const replay = await postMessage(alice.client, room, {
        body: "Replay me",
        clientMessageId: replayKey,
        attachmentIds: [replayFileA.id, replayFileB.id],
      });
      expect(replay.status).toBe(200);
      expect(replay.json<SendMessageResponse>().message).toEqual(original.message);

      // Same key, different Attachment set or order: conflict, nothing claimed.
      const pendingC = await uploadTiny(alice.client, "replay-c.bin", 8);
      const changedSet = await postMessage(alice.client, room, {
        body: "Replay me",
        clientMessageId: replayKey,
        attachmentIds: [replayFileA.id, pendingC.id],
      });
      expectError(changedSet, 409, "client_message_id_conflict");
      const reordered = await postMessage(alice.client, room, {
        body: "Replay me",
        clientMessageId: replayKey,
        attachmentIds: [replayFileB.id, replayFileA.id],
      });
      expectError(reordered, 409, "client_message_id_conflict");
      const differentBody = await postMessage(alice.client, room, {
        body: "Replay me!",
        clientMessageId: replayKey,
        attachmentIds: [replayFileA.id, replayFileB.id],
      });
      expectError(differentBody, 409, "client_message_id_conflict");

      // The conflicting Attachment stays pending and can be claimed by another Message.
      const later = await sendMessage(alice.client, room, {
        body: "Later",
        attachmentIds: [pendingC.id],
      });
      expect(later.message.attachments).toEqual([pendingC]);

      // --- Reply and DM claim errors map like root send errors ---
      const replyForeign = await postReply(alice.client, room, original.message.id, {
        body: "Bad reply",
        attachmentIds: [foreignFile.id],
      });
      expectAttachmentFields(replyForeign, "One or more Attachments are unavailable.");
      const dmForeign = await postDirectMessage(alice.client, bob.userId, {
        body: "Bad DM",
        attachmentIds: [foreignFile.id],
      });
      expectAttachmentFields(dmForeign, "One or more Attachments are unavailable.");

      // A rejected DM Attachment claim creates no empty DM Conversation.
      const carolBefore = await carol.client.get("/api/conversations");
      const carolBeforeDms = carolBefore
        .json<ConversationListResponse>()
        .conversations.filter((entry) => entry.kind === "dm");
      expect(carolBeforeDms).toEqual([]);
      const carolForeign = await postDirectMessage(carol.client, alice.userId, {
        body: "Bad first DM",
        attachmentIds: [pendingC.id],
      });
      expectAttachmentFields(carolForeign, "One or more Attachments are unavailable.");
      const carolAfter = (await carol.client.get("/api/conversations")).json<ConversationListResponse>();
      expect(carolAfter.conversations.filter((entry) => entry.kind === "dm")).toEqual([]);
    });
  });
});

describe("Attachment edit and delete lifecycle", () => {
  it("allows empty edits only for Messages with Attachments, keeps Attachments immutable, and removes metadata and downloads on delete", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await joinMember(app, admin, "alice-lifecycle");
      const bob = await joinMember(app, admin, "bob-lifecycle");
      const room = await createPublicRoom(admin, [alice, bob], "lifecycle-room");
      const aliceSocket = await connectRealtime(app, alice.client);
      const bobSocket = await connectRealtime(app, bob.client);
      try {
        // --- Text-only Messages still require a non-empty edit body ---
        const textOnly = await sendMessage(alice.client, room, { body: "Text only" });
        for (const emptyBody of ["", "   ", " \n\t "]) {
          const rejected = await patchMessage(alice.client, textOnly.message.id, {
            body: emptyBody,
          });
          expect(rejected.status, JSON.stringify(emptyBody)).toBe(422);
          const error = rejected.json<ApiErrorBody>();
          expect(error.error.code).toBe("validation_failed");
          expect(Object.keys(error.error.fields ?? {})).toEqual(["body"]);
          expect(error.error.fields?.body).toBe("Enter a message.");
        }
        const unchanged = await listMessages(alice.client, room);
        expect(unchanged.body.messages[0]?.body).toBe("Text only");
        expect(unchanged.body.messages[0]?.editedAt).toBeNull();

        // --- Attachment-only root can be edited, cleared, and captioned; Attachments stay ---
        const file = await uploadPendingAttachment(alice.client, {
          filename: "lifecycle.png",
          contentType: "image/png",
          bytes: testBytes(80, 21),
        });
        const root = await sendMessage(alice.client, room, {
          body: "",
          attachmentIds: [file.attachment.id],
        });
        expect(root.message.body).toBe("");
        expect(root.message.attachments).toEqual([file.attachment]);

        const emptyEdit = await editMessage(alice.client, root.message.id, { body: "   " });
        expect(emptyEdit.message.body).toBe("");
        expect(emptyEdit.message.editedAt).not.toBeNull();
        expect(emptyEdit.message.attachments).toEqual([file.attachment]);

        const captionEdit = await editMessage(alice.client, root.message.id, { body: "Caption" });
        expect(captionEdit.message.body).toBe("Caption");
        expect(captionEdit.message.attachments).toEqual([file.attachment]);
        // Edited Message events keep the Attachment metadata; no separate event type.
        const updatedEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.updated",
          (event) =>
            event.payload.message.id === root.message.id &&
            event.payload.message.body === "Caption",
        );
        expect(updatedEvent.payload.message.body).toBe("Caption");
        expect(updatedEvent.payload.message.attachments).toEqual([file.attachment]);

        const clearedEdit = await editMessage(alice.client, root.message.id, { body: "" });
        expect(clearedEdit.message.body).toBe("");
        expect(clearedEdit.message.attachments).toEqual([file.attachment]);

        // Attachment IDs are not editable through PATCH.
        const attachMutation = await patchMessage(alice.client, root.message.id, {
          body: "Caption",
          extraFields: { attachmentIds: [] },
        });
        expect(attachMutation.status).toBe(422);
        expect(Object.keys(attachMutation.json<ApiErrorBody>().error.fields ?? {})).toEqual([
          "attachmentIds",
        ]);
        const afterMutationAttempt = await fetchThread(alice.client, room, root.message.id);
        expect(afterMutationAttempt.root.attachments).toEqual([file.attachment]);

        // Attachment bytes remain downloadable through edits.
        const stillThere = await downloadAttachment(bob.client, file.attachment.id);
        expect(stillThere.status).toBe(200);

        // --- Deleting a root with Attachments removes metadata and denies download ---
        const deletedRoot = await deleteMessage(alice.client, root.message.id);
        expect(deletedRoot.message.body).toBe("");
        expect(deletedRoot.message.deletedAt).not.toBeNull();
        expect(deletedRoot.message.attachments).toEqual([]);
        const deletedEvent = await waitForRealtimeEvent(
          bobSocket,
          "message.deleted",
          (event) => event.payload.message.id === root.message.id,
        );
        expect(deletedEvent.payload.message.attachments).toEqual([]);
        expect(JSON.stringify(deletedEvent)).not.toContain(file.attachment.id);

        for (const viewer of [alice.client, bob.client]) {
          const denied = await downloadAttachment(viewer, file.attachment.id);
          expectError(denied, 404, "attachment_not_found");
          const unknown = await downloadAttachment(viewer, "att_unknown000000");
          expect(denied.bodyText).toBe(unknown.bodyText);
        }
        // The deleted Attachment cannot be re-claimed.
        const reclaim = await postMessage(alice.client, room, {
          body: "Reclaim",
          attachmentIds: [file.attachment.id],
        });
        expectAttachmentFields(reclaim, "One or more Attachments are unavailable.");
        // Tombstones expose no Attachments on any read path.
        const tombstoneRead = await listMessages(bob.client, room);
        expect(tombstoneRead.body.messages.find((m) => m.id === root.message.id)?.attachments).toEqual([]);

        // --- Deleting an Attachment Reply removes its Attachment and preserves its Thread root ---
        const replyRoot = await sendMessage(alice.client, room, { body: "Reply root" });
        const replyFile = await uploadPendingAttachment(bob.client, {
          filename: "reply-delete.txt",
          contentType: "text/plain",
          bytes: testBytes(36, 22),
        });
        const reply = await sendReply(bob.client, room, replyRoot.message.id, {
          body: "",
          attachmentIds: [replyFile.attachment.id],
        });
        expect(reply.message.attachments).toEqual([replyFile.attachment]);
        const deletedReply = await deleteMessage(bob.client, reply.message.id);
        expect(deletedReply.message.attachments).toEqual([]);
        expect(deletedReply.rootThread?.replyCount).toBe(0);
        expectError(await downloadAttachment(alice.client, replyFile.attachment.id), 404, "attachment_not_found");
        const threadAfterDelete = await fetchThread(alice.client, room, replyRoot.message.id);
        expect(threadAfterDelete.root.attachments).toEqual([]);
        expect(threadAfterDelete.replies[0]?.attachments).toEqual([]);

        // --- Admin moderation in a public Channel removes Attachments too ---
        // Alice creates a public Channel the Workspace Admin has not joined; the
        // Admin still may moderate public Channels and deletion removes Attachments.
        const moderatedRoom = await createChannel(alice.client, {
          slug: "moderated-attach-room",
          visibility: "public",
        });
        const moderatedFile = await uploadPendingAttachment(alice.client, {
          filename: "moderated.txt",
          contentType: "text/plain",
          bytes: testBytes(40, 23),
        });
        const moderated = await sendMessage(alice.client, moderatedRoom.channel.id, {
          body: "To be moderated",
          attachmentIds: [moderatedFile.attachment.id],
        });
        expect((await downloadAttachment(alice.client, moderatedFile.attachment.id)).status).toBe(200);
        const adminDelete = await deleteMessage(admin.client, moderated.message.id);
        expect(adminDelete.message.deletedAt).not.toBeNull();
        expect(adminDelete.message.attachments).toEqual([]);
        expectError(await downloadAttachment(alice.client, moderatedFile.attachment.id), 404, "attachment_not_found");
        expectError(await downloadAttachment(admin.client, moderatedFile.attachment.id), 404, "attachment_not_found");

        // --- Deleting a DM Attachment message denies both participants ---
        const dmFile = await uploadPendingAttachment(alice.client, {
          filename: "dm-delete.txt",
          contentType: "text/plain",
          bytes: testBytes(44, 24),
        });
        const dmSent = await sendDirectMessage(alice.client, bob.userId, {
          body: "",
          attachmentIds: [dmFile.attachment.id],
        });
        expect(dmSent.message.attachments).toEqual([dmFile.attachment]);
        expect((await downloadAttachment(bob.client, dmFile.attachment.id)).status).toBe(200);
        const dmDeleted = await deleteMessage(alice.client, dmSent.message.id);
        expect(dmDeleted.message.attachments).toEqual([]);
        for (const participant of [alice.client, bob.client]) {
          expectError(await downloadAttachment(participant, dmFile.attachment.id), 404, "attachment_not_found");
        }
        const dmTimeline = await listMessages(bob.client, dmSent.conversation.id);
        expect(dmTimeline.body.messages[0]?.attachments).toEqual([]);
      } finally {
        await Promise.all([aliceSocket.close(), bobSocket.close()]);
      }
    });
  });
});
