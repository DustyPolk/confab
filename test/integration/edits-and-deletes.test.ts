import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  editMessage,
  fetchThread,
  joinViaInvite,
  patchMessage,
  pollUntil,
  postMessage,
  postReply,
  requestDeleteMessage,
  sendDirectMessage,
  sendMessage,
  sendReply,
  startApp,
  uniqueClientMessageId,
  type HttpClient,
  type HttpResponse,
  type RunningApp,
  type StartAppOptions,
} from "../harness";
import type {
  ApiErrorBody,
  AuthSessionResponse,
  ConversationListResponse,
  Message,
  MessageListResponse,
  MessageMutationResponse,
  SendMessageResponse,
  ThreadResponse,
} from "../../src/shared/api";

const ADMIN_INPUT = {
  workspaceName: "Edits Workspace",
  email: "admin-edits@example.test",
  handle: "admin-edits",
  displayName: "Admin Edits",
  password: "correct-horse-battery",
} as const;

const MESSAGE_KEYS = [
  "attachments",
  "author",
  "body",
  "channelMention",
  "clientMessageId",
  "conversationId",
  "createdAt",
  "deletedAt",
  "editedAt",
  "id",
  "linkPreview",
  "linkPreviewVersion",
  "mentions",
  "reactions",
  "reactionsVersion",
  "rootMessageId",
  "sequence",
  "thread",
  "threadParticipant",
  "unreadReplyCount",
];

const EMPTY_THREAD = {
  replyCount: 0,
  lastReplyAt: null,
  lastReplyAuthor: null,
  version: 0,
} as const;

async function withApp<T>(
  fn: (app: RunningApp) => Promise<T>,
  options?: StartAppOptions,
): Promise<T> {
  const app = await startApp(options);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
}

interface AdminSession {
  client: HttpClient;
  session: AuthSessionResponse;
}

async function setupAdmin(
  app: RunningApp,
  input: Partial<typeof ADMIN_INPUT> = {},
): Promise<AdminSession> {
  const setup = await completeFirstRunSetup(app, { ...ADMIN_INPUT, ...input });
  expect(setup.response.status).toBe(201);
  return { client: setup.client, session: setup.response.json<AuthSessionResponse>() };
}

function messagePath(conversationId: string): string {
  return `/api/conversations/${encodeURIComponent(conversationId)}/messages`;
}

async function listMessages(
  client: HttpClient,
  conversationId: string,
): Promise<{ status: number; body: MessageListResponse; bodyText: string }> {
  const response = await client.get(messagePath(conversationId));
  return {
    status: response.status,
    body: response.json<MessageListResponse>(),
    bodyText: response.bodyText,
  };
}

function expectStructuredError(response: HttpResponse, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const error = response.json<ApiErrorBody>().error;
  expect(error.code).toBe(code);
  expect(typeof error.message).toBe("string");
  expect(error.message.length).toBeGreaterThan(0);
}

function expectCanonicalMessageShape(message: Message): void {
  expect(Object.keys(message).sort()).toEqual(MESSAGE_KEYS);
  expect(message.id).toMatch(/^msg_[A-Za-z0-9_-]{16}$/);
  expect(Number.isInteger(message.sequence)).toBe(true);
  expect(message.sequence).toBeGreaterThanOrEqual(1);
  expect(Number.isNaN(Date.parse(message.createdAt))).toBe(false);
}

function expectMutationEnvelope(body: MessageMutationResponse): MessageMutationResponse {
  expect(Object.keys(body).sort()).toEqual(["message", "rootThread"]);
  return body;
}

async function inviteMember(
  app: RunningApp,
  admin: HttpClient,
  label: string,
): Promise<{ client: HttpClient; user: AuthSessionResponse["user"]; email: string }> {
  const joined = await joinViaInvite(app, admin, {
    email: `${label}@example.test`,
    handle: label,
    displayName: `Member ${label}`,
  });
  return {
    client: joined.client,
    user: joined.response.json<AuthSessionResponse>().user,
    email: joined.email,
  };
}

describe("editing Messages", () => {
  it("lets an author edit a root Message and a Reply in place, preserving identity, sequence, order, and Thread metadata", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-edit");
      const bob = await inviteMember(app, admin.client, "bob-edit");
      const room = await createChannel(alice.client, {
        slug: "edit-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const root = await sendMessage(bob.client, room.channel.id, {
        body: "Original root body",
      });
      const otherRoot = await sendMessage(alice.client, room.channel.id, {
        body: "Another root",
      });
      const reply = await sendReply(alice.client, room.channel.id, root.message.id, {
        body: "Original reply body",
      });
      expect(reply.thread).toEqual({
        replyCount: 1,
        lastReplyAt: reply.message.createdAt,
        lastReplyAuthor: reply.message.author,
        version: 1,
      });

      // The author edits the root; the response is the canonical edited Message.
      const editKeyBefore = root.message.clientMessageId;
      const editedRoot = await editMessage(bob.client, root.message.id, {
        body: "Edited root body",
      });
      expect(editedRoot.response.status).toBe(200);
      expect(editedRoot.response.headers.get("cache-control")).toBe("no-store");
      const editedRootBody = expectMutationEnvelope(
        editedRoot.response.json<MessageMutationResponse>(),
      );
      expect(editedRootBody.rootThread).toBeNull();
      expect(editedRoot.rootThread).toBeNull();
      expectCanonicalMessageShape(editedRoot.message);
      // Bob rooted the Thread at sequence 1; Alice's Reply (3) is Unread for him.
      expect(editedRoot.message).toEqual({
        ...root.message,
        body: "Edited root body",
        editedAt: editedRoot.message.editedAt,
        thread: reply.thread,
        unreadReplyCount: 1,
      });
      expect(editedRoot.message.editedAt).not.toBeNull();
      expect(Date.parse(editedRoot.message.editedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(root.message.createdAt),
      );
      expect(editedRoot.message.id).toBe(root.message.id);
      expect(editedRoot.message.sequence).toBe(root.message.sequence);
      expect(editedRoot.message.author).toEqual(root.message.author);
      expect(editedRoot.message.clientMessageId).toBe(editKeyBefore);
      expect(editedRoot.message.createdAt).toBe(root.message.createdAt);
      expect(editedRoot.message.deletedAt).toBeNull();
      // Editing does not change Thread metadata.
      expect(editedRoot.message.thread).toEqual(reply.thread);

      // The main timeline shows the edited body in place and preserves ordering.
      const timelineAfterRootEdit = await listMessages(alice.client, room.channel.id);
      expect(timelineAfterRootEdit.status).toBe(200);
      expect(timelineAfterRootEdit.body.messages.map((entry) => entry.sequence)).toEqual([
        otherRoot.message.sequence,
        root.message.sequence,
      ]);
      // Alice is a participant through her own Reply (3), so she has no Unread Replies.
      expect(timelineAfterRootEdit.body.messages[1]).toEqual({
        ...editedRoot.message,
        unreadReplyCount: 0,
      });
      expect(timelineAfterRootEdit.body.latestSequence).toBe(3);
      expect(timelineAfterRootEdit.bodyText).not.toContain("Original root body");

      // Editing is not revision history: the old body is gone from the Thread root too.
      const threadAfterRootEdit = await fetchThread(
        bob.client,
        room.channel.id,
        root.message.id,
      );
      expect(threadAfterRootEdit.root).toEqual(editedRoot.message);
      expect(threadAfterRootEdit.replies).toEqual([reply.message]);
      expect(threadAfterRootEdit.replyCount).toBe(1);

      // A second edit by the author overwrites the body again and moves editedAt forward.
      const editedAgain = await editMessage(bob.client, root.message.id, {
        body: "Root body edited twice",
      });
      expect(editedAgain.message.id).toBe(root.message.id);
      expect(editedAgain.message.sequence).toBe(root.message.sequence);
      expect(editedAgain.message.body).toBe("Root body edited twice");
      expect(Date.parse(editedAgain.message.editedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(editedRoot.message.editedAt ?? ""),
      );

      // The Reply author edits their own Reply; identity and Thread position are preserved.
      const editedReply = await editMessage(alice.client, reply.message.id, {
        body: "Edited reply body",
      });
      expect(editedReply.response.status).toBe(200);
      expect(editedReply.rootThread).toEqual(reply.thread);
      expect(editedReply.message).toEqual({
        ...reply.message,
        body: "Edited reply body",
        editedAt: editedReply.message.editedAt,
      });
      expect(editedReply.message.rootMessageId).toBe(root.message.id);
      expect(editedReply.message.sequence).toBe(reply.message.sequence);
      expect(editedReply.message.thread).toBeNull();
      expect(editedReply.message.createdAt).toBe(reply.message.createdAt);
      expect(editedReply.message.author).toEqual(reply.message.author);
      expect(editedReply.message.editedAt).not.toBeNull();

      const threadAfterReplyEdit = await fetchThread(
        bob.client,
        room.channel.id,
        root.message.id,
      );
      expect(threadAfterReplyEdit.root).toEqual(editedAgain.message);
      expect(threadAfterReplyEdit.replies).toEqual([editedReply.message]);
      expect(threadAfterReplyEdit.replyCount).toBe(1);
      expect(threadAfterReplyEdit.response.bodyText).not.toContain("Original reply body");

      // Root Thread metadata still reflects the Reply, and the Reply did not enter the main timeline.
      const timelineAfterReplyEdit = await listMessages(bob.client, room.channel.id);
      expect(timelineAfterReplyEdit.body.messages.map((entry) => entry.id)).toEqual([
        otherRoot.message.id,
        root.message.id,
      ]);
      expect(
        timelineAfterReplyEdit.body.messages.find((entry) => entry.id === root.message.id)?.thread,
      ).toEqual(reply.thread);

      // Admins cannot edit other Members' Messages, even in a public Channel they joined.
      expect((await admin.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);
      const adminEditRoot = await patchMessage(admin.client, root.message.id, {
        body: "Admin overwrite attempt",
      });
      expectStructuredError(adminEditRoot, 403, "not_message_author");
      expect(adminEditRoot.bodyText).not.toContain("Admin overwrite attempt");
      const adminEditReply = await patchMessage(admin.client, reply.message.id, {
        body: "Admin reply overwrite",
      });
      expectStructuredError(adminEditReply, 403, "not_message_author");

      // A non-author Conversation member also cannot edit someone else's Message.
      const bobEditAlice = await patchMessage(bob.client, otherRoot.message.id, {
        body: "Bob overwrite attempt",
      });
      expectStructuredError(bobEditAlice, 403, "not_message_author");

      // Nothing changed from any rejected edit.
      const afterRejections = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(afterRejections.root).toEqual(editedAgain.message);
      expect(afterRejections.replies).toEqual([editedReply.message]);
      const otherRootRead = await listMessages(alice.client, room.channel.id);
      expect(otherRootRead.body.messages[0]).toEqual(otherRoot.message);
      expect(otherRootRead.bodyText).not.toContain("overwrite");
    });
  });

  it("validates edit bodies, the 10,000-code-point limit, immutable fields, Origin, authentication, and bounds", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-edit-validate");
      const room = await createChannel(alice.client, {
        slug: "edit-validation-room",
        visibility: "public",
      });
      const original = await sendMessage(alice.client, room.channel.id, {
        body: "Body before validation",
      });

      // Empty, whitespace-only, and non-string bodies are rejected without changing the Message.
      for (const body of ["", "  \n\t ", null, 42] as unknown[]) {
        const response = await patchMessage(alice.client, original.message.id, {
          body: body as string,
        });
        expectStructuredError(response, 422, "validation_failed");
        const fields = response.json<ApiErrorBody>().error.fields;
        expect(Object.keys(fields ?? {})).toEqual(["body"]);
        expect(fields?.body).toMatch(/message/i);
      }

      // 10,000 code points are accepted, including astral characters; 10,001 is rejected.
      const maxBody = "😀".repeat(10_000);
      const atLimit = await editMessage(alice.client, original.message.id, { body: maxBody });
      expect(atLimit.message.body).toBe(maxBody);
      const overLimitCanary = "EDIT_OVER_LIMIT_CANARY_9521";
      const overLimit = await patchMessage(alice.client, original.message.id, {
        body: `${overLimitCanary}${"x".repeat(10_000)}`,
      });
      expectStructuredError(overLimit, 422, "validation_failed");
      expect(overLimit.bodyText).not.toContain(overLimitCanary);
      expect(overLimit.json<ApiErrorBody>().error.fields?.body).toMatch(/10,000/);

      // Identity and other non-body fields are rejected explicitly rather than silently ignored.
      const immutableAttempt = await patchMessage(alice.client, original.message.id, {
        body: "Small edit",
        extraFields: {
          id: "msg_replacement000000",
          conversationId: "cnv_other",
          rootMessageId: "msg_root",
          authorId: "usr_other",
          sequence: 99,
          clientMessageId: "replacement-key",
          createdAt: "2020-01-01T00:00:00.000Z",
          editedAt: "2020-01-01T00:00:00.000Z",
          deletedAt: "2020-01-01T00:00:00.000Z",
        },
      });
      expectStructuredError(immutableAttempt, 422, "validation_failed");
      expect(
        Object.keys(immutableAttempt.json<ApiErrorBody>().error.fields ?? {}).sort(),
      ).toEqual([
        "authorId",
        "clientMessageId",
        "conversationId",
        "createdAt",
        "deletedAt",
        "editedAt",
        "id",
        "rootMessageId",
        "sequence",
      ]);
      expect(immutableAttempt.bodyText).not.toContain("Small edit");

      // Origin is required for a state-changing edit and is checked before authentication.
      const noOrigin = await patchMessage(alice.client, original.message.id, {
        body: "No origin edit",
        origin: null,
      });
      expectStructuredError(noOrigin, 403, "origin_not_allowed");
      const wrongOrigin = await patchMessage(alice.client, original.message.id, {
        body: "Wrong origin edit",
        origin: "https://evil.example.test",
      });
      expectStructuredError(wrongOrigin, 403, "origin_not_allowed");
      const unauthenticated = await patchMessage(app.client(), original.message.id, {
        body: "Anonymous edit",
      });
      expectStructuredError(unauthenticated, 401, "unauthenticated");
      const anonymousNoOrigin = await patchMessage(app.client(), original.message.id, {
        body: "Anonymous no origin",
        origin: null,
      });
      expectStructuredError(anonymousNoOrigin, 403, "origin_not_allowed");

      // Missing message, malformed JSON, oversized JSON, and unsupported methods are structured.
      const missing = await patchMessage(alice.client, "msg_missing", { body: "Nope" });
      expectStructuredError(missing, 404, "message_not_found");
      const invalidJson = await alice.client.patch(
        "/api/messages/msg_whatever",
        { body: "{not json", headers: { "content-type": "application/json" } },
      );
      expectStructuredError(invalidJson, 400, "invalid_json");
      const oversized = await alice.client.patch(`/api/messages/${original.message.id}`, {
        body: JSON.stringify({ body: "x".repeat(140 * 1024) }),
        headers: { "content-type": "application/json" },
      });
      expectStructuredError(oversized, 413, "payload_too_large");
      const wrongMethod = await alice.client.put(`/api/messages/${original.message.id}`, {
        json: { body: "Put edit" },
      });
      expectStructuredError(wrongMethod, 405, "method_not_allowed");
      expect(wrongMethod.headers.get("allow")).toBe("PATCH, DELETE");

      // The stored Message is still the last accepted edit.
      const afterRejections = await listMessages(alice.client, room.channel.id);
      expect(afterRejections.body.messages[0]?.body).toBe(maxBody);
      expect(afterRejections.body.messages[0]?.editedAt).toBe(atLimit.message.editedAt);
      for (const canary of [
        "Body before validation",
        "EDIT_OVER_LIMIT_CANARY_9521",
        "No origin edit",
        "Anonymous edit",
      ]) {
        expect(afterRejections.bodyText).not.toContain(canary);
      }
    });
  });
});

describe("deleting Messages and Tombstones", () => {
  it("tombstones a root in place, keeps Replies readable and ordered, and rejects edits, deletes, and new Replies on a Tombstone", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-tombstone");
      const bob = await inviteMember(app, admin.client, "bob-tombstone");
      const room = await createChannel(alice.client, {
        slug: "tombstone-root-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const root = await sendMessage(alice.client, room.channel.id, {
        body: "Root content to delete",
      });
      const otherRoot = await sendMessage(bob.client, room.channel.id, {
        body: "Surviving root",
      });
      const replyOne = await sendReply(alice.client, room.channel.id, root.message.id, {
        body: "First surviving reply",
      });
      const replyTwo = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Second surviving reply",
      });
      const expectedThreadBefore = {
        replyCount: 2,
        lastReplyAt: replyTwo.message.createdAt,
        lastReplyAuthor: replyTwo.message.author,
        version: 2,
      };
      expect(replyTwo.thread).toEqual(expectedThreadBefore);

      // A Message edited before deletion keeps its prior editedAt metadata on the Tombstone.
      const editedBeforeDelete = await editMessage(alice.client, root.message.id, {
        body: "Root edited before delete",
      });
      expect(editedBeforeDelete.message.editedAt).not.toBeNull();
      expect(editedBeforeDelete.message.thread).toEqual(expectedThreadBefore);

      // The author deletes the root; the result is a content-free Tombstone in place.
      const deleted = await deleteMessage(alice.client, root.message.id);
      expect(deleted.response.status).toBe(200);
      const deletedBody = expectMutationEnvelope(
        deleted.response.json<MessageMutationResponse>(),
      );
      expect(deletedBody.rootThread).toBeNull();
      expectCanonicalMessageShape(deleted.message);
      expect(deleted.message).toEqual({
        ...editedBeforeDelete.message,
        body: "",
        deletedAt: deleted.message.deletedAt,
        thread: expectedThreadBefore,
      });
      expect(deleted.message.editedAt).toBe(editedBeforeDelete.message.editedAt);
      expect(deleted.message.deletedAt).not.toBeNull();
      expect(Date.parse(deleted.message.deletedAt ?? "")).toBeGreaterThanOrEqual(
        Date.parse(root.message.createdAt),
      );
      expect(deleted.response.bodyText).not.toContain("Root content to delete");
      expect(deleted.response.bodyText).not.toContain("Root edited before delete");

      // The root Tombstone stays at its sequence and position in the main timeline.
      const timeline = await listMessages(bob.client, room.channel.id);
      expect(timeline.status).toBe(200);
      expect(timeline.body.messages.map((entry) => entry.sequence)).toEqual([
        otherRoot.message.sequence,
        root.message.sequence,
      ]);
      expect(timeline.body.messages[0]).toEqual(otherRoot.message);
      // Bob participates through his own Reply (4), so the root Tombstone shows no Unread Replies for him.
      expect(timeline.body.messages[1]).toEqual({
        ...deleted.message,
        unreadReplyCount: 0,
      });
      expect(timeline.body.messages[1]?.body).toBe("");
      expect(timeline.body.latestSequence).toBe(4);
      expect(timeline.bodyText).not.toContain("Root content to delete");

      // The Thread remains readable: the root is a Tombstone and both Replies are untouched.
      const thread = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(thread.root).toEqual({
        ...deleted.message,
        unreadReplyCount: 0,
      });
      expect(thread.replies).toEqual([replyTwo.message, replyOne.message]);
      expect(thread.replyCount).toBe(2);
      expect(thread.latestSequence).toBe(4);
      expect(thread.response.bodyText).not.toContain("Root content to delete");

      // A Tombstone is inert: no edits, no second delete, and no new Replies.
      const editTombstone = await patchMessage(alice.client, root.message.id, {
        body: "Resurrect",
      });
      expectStructuredError(editTombstone, 409, "message_deleted");
      const deleteAgain = await requestDeleteMessage(alice.client, root.message.id);
      expectStructuredError(deleteAgain, 409, "message_deleted");
      const deleteAgainByAdmin = await requestDeleteMessage(admin.client, root.message.id);
      expectStructuredError(deleteAgainByAdmin, 409, "message_deleted");
      const replyToTombstone = await postReply(bob.client, room.channel.id, root.message.id, {
        body: "Reply to a deleted root",
      });
      expectStructuredError(replyToTombstone, 409, "message_deleted");
      expect(replyToTombstone.bodyText).not.toContain("Reply to a deleted root");

      // Rejected actions consumed no sequence and left the Tombstone and Replies unchanged.
      const afterRejections = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(afterRejections.root).toEqual({
        ...deleted.message,
        unreadReplyCount: 0,
      });
      expect(afterRejections.replies).toEqual([replyTwo.message, replyOne.message]);
      expect(afterRejections.latestSequence).toBe(4);
      expect(
        (await listMessages(bob.client, room.channel.id)).body.latestSequence,
      ).toBe(4);

      // Other roots and their Threads are unaffected.
      const otherThread = await fetchThread(bob.client, room.channel.id, otherRoot.message.id);
      expect(otherThread.root).toEqual(otherRoot.message);
      expect(otherThread.replies).toEqual([]);
      expect(otherThread.replyCount).toBe(0);
    });
  });

  it("deletes a Reply in isolation and recomputes Thread metadata from non-Tombstone Replies", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-reply-tombstone");
      const bob = await inviteMember(app, admin.client, "bob-reply-tombstone");
      const room = await createChannel(alice.client, {
        slug: "tombstone-reply-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

      const root = await sendMessage(alice.client, room.channel.id, { body: "Root for reply deletion" });
      const replyOne = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Reply one from Bob",
      });
      const replyTwo = await sendReply(alice.client, room.channel.id, root.message.id, {
        body: "Reply two from Alice",
      });
      expect(replyTwo.thread).toEqual({
        replyCount: 2,
        lastReplyAt: replyTwo.message.createdAt,
        lastReplyAuthor: replyTwo.message.author,
        version: 2,
      });

      // Deleting the newest Reply lowers the count, moves last-reply metadata back to Reply one, and bumps version.
      const deletedReplyTwo = await deleteMessage(alice.client, replyTwo.message.id);
      expect(deletedReplyTwo.rootThread).toEqual({
        replyCount: 1,
        lastReplyAt: replyOne.message.createdAt,
        lastReplyAuthor: replyOne.message.author,
        version: 3,
      });
      expect(deletedReplyTwo.message).toEqual({
        ...replyTwo.message,
        body: "",
        deletedAt: deletedReplyTwo.message.deletedAt,
        thread: null,
      });
      expect(deletedReplyTwo.message.deletedAt).not.toBeNull();
      const threadAfterFirstDelete = await fetchThread(bob.client, room.channel.id, root.message.id);
      expect(threadAfterFirstDelete.root).toEqual({
        ...root.message,
        thread: {
          replyCount: 1,
          lastReplyAt: replyOne.message.createdAt,
          lastReplyAuthor: replyOne.message.author,
          version: 3,
        },
      });
      expect(threadAfterFirstDelete.replyCount).toBe(1);
      // Both Reply rows remain in order; the deleted one is a content-free placeholder.
      expect(threadAfterFirstDelete.replies).toEqual([deletedReplyTwo.message, replyOne.message]);
      expect(threadAfterFirstDelete.replies[0]?.body).toBe("");
      expect(threadAfterFirstDelete.replies[1]).toEqual(replyOne.message);
      expect(threadAfterFirstDelete.response.bodyText).not.toContain("Reply two from Alice");
      // Deleting Reply two affected only that Reply; the main timeline root stays live.
      const timeline = await listMessages(alice.client, room.channel.id);
      expect(timeline.body.messages).toHaveLength(1);
      expect(timeline.body.messages[0]?.body).toBe("Root for reply deletion");
      expect(timeline.body.messages[0]?.thread).toEqual(threadAfterFirstDelete.root.thread);

      // Deleting the only remaining Reply lowers the count to zero with no last-reply author.
      const deletedReplyOne = await deleteMessage(bob.client, replyOne.message.id);
      expect(deletedReplyOne.rootThread).toEqual({
        replyCount: 0,
        lastReplyAt: null,
        lastReplyAuthor: null,
        version: 4,
      });
      const threadAfterSecondDelete = await fetchThread(
        bob.client,
        room.channel.id,
        root.message.id,
      );
      expect(threadAfterSecondDelete.replyCount).toBe(0);
      expect(threadAfterSecondDelete.root.thread).toEqual({
        replyCount: 0,
        lastReplyAt: null,
        lastReplyAuthor: null,
        version: 4,
      });
      expect(threadAfterSecondDelete.replies).toEqual([
        deletedReplyTwo.message,
        deletedReplyOne.message,
      ]);

      // A Tombstoned Reply rejects edits and a second delete, but the live root still accepts a new Reply.
      const editTombstoneReply = await patchMessage(alice.client, replyTwo.message.id, {
        body: "Edit deleted reply",
      });
      expectStructuredError(editTombstoneReply, 409, "message_deleted");
      const deleteTombstoneReply = await requestDeleteMessage(
        alice.client,
        replyTwo.message.id,
      );
      expectStructuredError(deleteTombstoneReply, 409, "message_deleted");

      const replyThree = await sendReply(bob.client, room.channel.id, root.message.id, {
        body: "Fresh reply after deletions",
      });
      // Deletions consume no sequence; the new Reply takes the next shared sequence.
      expect(replyThree.message.sequence).toBe(4);
      expect(replyThree.thread).toEqual({
        replyCount: 1,
        lastReplyAt: replyThree.message.createdAt,
        lastReplyAuthor: replyThree.message.author,
        version: 5,
      });
      const finalThread = await fetchThread(alice.client, room.channel.id, root.message.id);
      expect(finalThread.replyCount).toBe(1);
      expect(finalThread.replies.map((entry) => entry.id)).toEqual([
        replyThree.message.id,
        deletedReplyTwo.message.id,
        deletedReplyOne.message.id,
      ]);
      expect(finalThread.replies[0]?.body).toBe("Fresh reply after deletions");
      expect(finalThread.replies.slice(1).every((entry) => entry.body === "")).toBe(true);
      // Deleting a Reply never changed sidebar last-activity metadata.
      const summaries = await alice.client.get("/api/conversations");
      expect(summaries.status).toBe(200);
      expect(summaries.bodyText).not.toContain("Reply one from Bob");
    });
  });
});

describe("deletion authorization and public-Channel moderation", () => {
  it("lets Admins delete any Message in a public Channel without an override in private Channels or DMs", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-moderation");
      const bob = await inviteMember(app, admin.client, "bob-moderation");

      const publicRoom = await createChannel(alice.client, {
        slug: "public-moderation",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      const publicByAlice = await sendMessage(alice.client, publicRoom.channel.id, {
        body: "Public message by Alice",
      });
      const publicByBob = await sendMessage(bob.client, publicRoom.channel.id, {
        body: "Public message by Bob",
      });

      // A non-author Member in a public Channel cannot delete someone else's Message.
      const bobDeleteAlice = await requestDeleteMessage(bob.client, publicByAlice.message.id);
      expectStructuredError(bobDeleteAlice, 403, "not_message_author");
      expect(bobDeleteAlice.bodyText).not.toContain("Public message by Alice");

      // Admins have no implicit read access before joining, but can still moderate a public Channel.
      const adminReadBefore = await admin.client.get(messagePath(publicRoom.channel.id));
      expectStructuredError(adminReadBefore, 403, "channel_member_required");
      const adminEditBeforeJoin = await patchMessage(admin.client, publicByAlice.message.id, {
        body: "Admin edit before join",
      });
      expectStructuredError(adminEditBeforeJoin, 403, "channel_member_required");
      const adminDeleteBeforeJoin = await deleteMessage(admin.client, publicByAlice.message.id);
      expect(adminDeleteBeforeJoin.message.body).toBe("");
      expect(adminDeleteBeforeJoin.message.deletedAt).not.toBeNull();
      expect(adminDeleteBeforeJoin.message.author.id).toBe(alice.user.id);
      const adminReadAfterModeration = await admin.client.get(messagePath(publicRoom.channel.id));
      expectStructuredError(adminReadAfterModeration, 403, "channel_member_required");

      // Members see the Tombstone in place; the other public root is untouched.
      const publicTimeline = await listMessages(alice.client, publicRoom.channel.id);
      expect(publicTimeline.body.messages.map((entry) => entry.id)).toEqual([
        publicByBob.message.id,
        publicByAlice.message.id,
      ]);
      expect(publicTimeline.body.messages[1]?.deletedAt).not.toBeNull();
      expect(publicTimeline.body.messages[1]?.body).toBe("");
      expect(publicTimeline.body.messages[0]?.body).toBe("Public message by Bob");

      // After joining like any Member, an Admin still cannot edit others' Messages but can delete any public Message.
      expect((await admin.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      const adminEditAfterJoin = await patchMessage(admin.client, publicByBob.message.id, {
        body: "Admin edit after join",
      });
      expectStructuredError(adminEditAfterJoin, 403, "not_message_author");
      const adminDeleteAfterJoin = await deleteMessage(admin.client, publicByBob.message.id);
      expect(adminDeleteAfterJoin.message.deletedAt).not.toBeNull();
      expect(adminDeleteAfterJoin.message.body).toBe("");

      // The Admin can still delete their own Message in the public Channel.
      const adminOwn = await sendMessage(admin.client, publicRoom.channel.id, {
        body: "Admin own public message",
      });
      const adminDeleteOwn = await deleteMessage(admin.client, adminOwn.message.id);
      expect(adminDeleteOwn.message.deletedAt).not.toBeNull();

      // Private Channel: Admin has no access until a member adds them, and even then author-only.
      const privateRoom = await createChannel(alice.client, {
        slug: "private-moderation",
        visibility: "private",
      });
      expect((await bob.client.post(`/api/channels/${privateRoom.channel.id}/join`)).status).toBe(404);
      // Alice (creator) adds Bob through the membership route.
      expect(
        (
          await alice.client.post(`/api/channels/${privateRoom.channel.id}/members`, {
            json: { userId: bob.user.id },
          })
        ).status,
      ).toBe(200);
      const privateByAlice = await sendMessage(alice.client, privateRoom.channel.id, {
        body: "Private message by Alice",
      });
      const privateByBob = await sendMessage(bob.client, privateRoom.channel.id, {
        body: "Private message by Bob",
      });

      const adminDeletePrivate = await requestDeleteMessage(admin.client, privateByAlice.message.id);
      expectStructuredError(adminDeletePrivate, 404, "message_not_found");
      expect(adminDeletePrivate.bodyText).not.toContain("Private message by Alice");
      const adminEditPrivate = await patchMessage(admin.client, privateByAlice.message.id, {
        body: "Admin private edit",
      });
      expectStructuredError(adminEditPrivate, 404, "message_not_found");
      // Non-member Admin cannot even read or open the private Channel or Message.
      expect((await admin.client.get(messagePath(privateRoom.channel.id))).status).toBe(404);

      // A non-author Member cannot delete in a private Channel either.
      const bobDeletePrivate = await requestDeleteMessage(bob.client, privateByAlice.message.id);
      expectStructuredError(bobDeletePrivate, 403, "not_message_author");

      // Once added as a private Channel member, an Admin still cannot delete another author's Message.
      expect(
        (
          await alice.client.post(`/api/channels/${privateRoom.channel.id}/members`, {
            json: { userId: admin.session.user.id },
          })
        ).status,
      ).toBe(200);
      expect((await admin.client.get(messagePath(privateRoom.channel.id))).status).toBe(200);
      const adminDeletePrivateMember = await requestDeleteMessage(
        admin.client,
        privateByBob.message.id,
      );
      expectStructuredError(adminDeletePrivateMember, 403, "not_message_author");
      // The author can delete their own private-Channel Message.
      const aliceDeleteOwnPrivate = await deleteMessage(alice.client, privateByAlice.message.id);
      expect(aliceDeleteOwnPrivate.message.deletedAt).not.toBeNull();
      // The Admin can delete their own Message in the private Channel (author-only authority).
      const adminPrivateOwn = await sendMessage(admin.client, privateRoom.channel.id, {
        body: "Admin own private message",
      });
      expect(
        (await deleteMessage(admin.client, adminPrivateOwn.message.id)).message.deletedAt,
      ).not.toBeNull();
      expect(
        (await listMessages(bob.client, privateRoom.channel.id)).body.messages.map(
          (entry) => entry.body,
        ),
      ).toEqual(["", "Private message by Bob", ""]);

      // DM: only the two participants may delete their own Messages; a non-participant Admin has no override.
      const dm = await sendDirectMessage(alice.client, bob.user.id, {
        body: "DM message by Alice",
      });
      const dmByBob = await sendDirectMessage(bob.client, alice.user.id, {
        body: "DM message by Bob",
      });
      expect(dmByBob.conversation.id).toBe(dm.conversation.id);
      const adminDeleteDm = await requestDeleteMessage(admin.client, dm.message.id);
      expectStructuredError(adminDeleteDm, 404, "message_not_found");
      const adminEditDm = await patchMessage(admin.client, dm.message.id, {
        body: "Admin DM edit",
      });
      expectStructuredError(adminEditDm, 404, "message_not_found");
      expect((await admin.client.get(messagePath(dm.conversation.id))).status).toBe(404);

      // Bob (participant, non-author) cannot delete Alice's DM Message; Alice can.
      const bobDeleteDm = await requestDeleteMessage(bob.client, dm.message.id);
      expectStructuredError(bobDeleteDm, 403, "not_message_author");
      const aliceDeleteDm = await deleteMessage(alice.client, dm.message.id);
      expect(aliceDeleteDm.message.deletedAt).not.toBeNull();
      expect(aliceDeleteDm.message.body).toBe("");
      expect((await deleteMessage(bob.client, dmByBob.message.id)).message.deletedAt).not.toBeNull();
      const dmTimeline = await listMessages(alice.client, dm.conversation.id);
      expect(dmTimeline.body.messages.map((entry) => entry.body)).toEqual(["", ""]);
      expect(dmTimeline.bodyText).not.toContain("DM message by Alice");
      expect(dmTimeline.bodyText).not.toContain("DM message by Bob");
    });
  });

  it("requires current Conversation access for author edits and deletes and returns structured, leak-free errors", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-access");
      const bob = await inviteMember(app, admin.client, "bob-access");
      const publicRoom = await createChannel(alice.client, {
        slug: "access-edit-room",
        visibility: "public",
      });
      expect((await bob.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      const alicePublic = await sendMessage(alice.client, publicRoom.channel.id, {
        body: "Alice public message",
      });

      // Alice leaves the public Channel; her own Message remains but she loses the ability to edit or delete it.
      expect((await alice.client.post(`/api/channels/${publicRoom.channel.id}/leave`)).status).toBe(200);
      const editAfterLeave = await patchMessage(alice.client, alicePublic.message.id, {
        body: "Edit after leave",
      });
      expectStructuredError(editAfterLeave, 403, "channel_member_required");
      const deleteAfterLeave = await requestDeleteMessage(alice.client, alicePublic.message.id);
      expectStructuredError(deleteAfterLeave, 403, "channel_member_required");
      expect((await listMessages(bob.client, publicRoom.channel.id)).body.messages[0]?.body).toBe(
        "Alice public message",
      );

      // Unauthenticated and deactivated authors cannot edit or delete.
      const anonymousEdit = await patchMessage(app.client(), alicePublic.message.id, {
        body: "Anonymous edit",
      });
      expectStructuredError(anonymousEdit, 401, "unauthenticated");
      const anonymousDelete = await requestDeleteMessage(app.client(), alicePublic.message.id);
      expectStructuredError(anonymousDelete, 401, "unauthenticated");

      // Unknown IDs are structured not-found without echoing anything.
      const unknownDelete = await requestDeleteMessage(bob.client, "msg_does_not_exist");
      expectStructuredError(unknownDelete, 404, "message_not_found");
      // A Message in a private Channel the caller cannot access is byte-identical to a nonexistent Message.
      const privateRoom = await createChannel(alice.client, {
        slug: "access-private-room",
        visibility: "private",
      });
      const privateOwn = await sendMessage(alice.client, privateRoom.channel.id, {
        body: "Private access message",
      });
      const bobDeletePrivate = await requestDeleteMessage(bob.client, privateOwn.message.id);
      expectStructuredError(bobDeletePrivate, 404, "message_not_found");
      expect(bobDeletePrivate.bodyText).toBe(unknownDelete.bodyText);
      const bobEditPrivate = await patchMessage(bob.client, privateOwn.message.id, {
        body: "Should not reveal",
      });
      expectStructuredError(bobEditPrivate, 404, "message_not_found");
      expect(bobEditPrivate.bodyText).toBe(unknownDelete.bodyText);
      expect(bobEditPrivate.bodyText).not.toContain("Private access message");
      expect(bobDeletePrivate.bodyText).not.toContain("Private access message");

      // Origin checks apply to DELETE too and run before authentication.
      const noOriginDelete = await requestDeleteMessage(bob.client, privateOwn.message.id, {
        origin: null,
      });
      expectStructuredError(noOriginDelete, 403, "origin_not_allowed");
      const anonymousNoOriginDelete = await requestDeleteMessage(app.client(), privateOwn.message.id, {
        origin: null,
      });
      expectStructuredError(anonymousNoOriginDelete, 403, "origin_not_allowed");
      const wrongMethod = await bob.client.post("/api/messages/msg_whatever", {
        json: { body: "Post to item route" },
      });
      expectStructuredError(wrongMethod, 405, "method_not_allowed");
      expect(wrongMethod.headers.get("allow")).toBe("PATCH, DELETE");

      // A deactivated author's session is rejected on edit/delete (401), and the Message stays intact.
      const bobOwn = await sendMessage(bob.client, publicRoom.channel.id, {
        body: "Bob message before deactivation",
      });
      expect(
        (
          await admin.client.patch(`/api/admin/members/${bob.user.id}`, {
            json: { status: "deactivated" },
          })
        ).status,
      ).toBe(200);
      const deactivatedEdit = await patchMessage(bob.client, bobOwn.message.id, {
        body: "Deactivated edit",
      });
      expectStructuredError(deactivatedEdit, 401, "unauthenticated");
      const deactivatedDelete = await requestDeleteMessage(bob.client, bobOwn.message.id);
      expectStructuredError(deactivatedDelete, 401, "unauthenticated");
      expect((await admin.client.post(`/api/channels/${publicRoom.channel.id}/join`)).status).toBe(200);
      expect((await listMessages(admin.client, publicRoom.channel.id)).body.messages[0]?.body).toBe(
        "Bob message before deactivation",
      );
    });
  });
});

describe("edit/delete persistence and logging", () => {
  it("keeps sidebar lastActivityAt, DM presence, and ordering unchanged by edits and root Tombstones", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const alice = await inviteMember(app, admin.client, "alice-sidebar");
      const bob = await inviteMember(app, admin.client, "bob-sidebar");
      const room = await createChannel(alice.client, {
        slug: "sidebar-stability-room",
        visibility: "public",
      });
      const olderRoot = await sendMessage(alice.client, room.channel.id, {
        body: "Older root",
      });
      const newestRoot = await sendMessage(alice.client, room.channel.id, {
        body: "Newest root",
      });
      const dmRoot = await sendDirectMessage(alice.client, bob.user.id, {
        body: "Newest DM root",
      });

      const readSidebar = async (client: HttpClient) => {
        const response = await client.get("/api/conversations");
        expect(response.status).toBe(200);
        return response.json<ConversationListResponse>().conversations;
      };
      const channelEntryBefore = (await readSidebar(alice.client)).find(
        (entry) => entry.id === room.channel.id,
      );
      const dmEntryBefore = (await readSidebar(bob.client)).find(
        (entry) => entry.id === dmRoot.conversation.id,
      );
      expect(channelEntryBefore?.lastActivityAt).toBe(newestRoot.message.createdAt);
      expect(dmEntryBefore?.lastActivityAt).toBe(dmRoot.message.createdAt);

      // Editing does not change sidebar activity.
      await editMessage(alice.client, olderRoot.message.id, { body: "Older root edited" });
      expect(
        (await readSidebar(alice.client)).find((entry) => entry.id === room.channel.id)
          ?.lastActivityAt,
      ).toBe(newestRoot.message.createdAt);

      // Deleting the newest root leaves its timestamp, sidebar entry, and DM presence in place.
      await deleteMessage(alice.client, newestRoot.message.id);
      await deleteMessage(alice.client, dmRoot.message.id);
      const channelEntryAfter = (await readSidebar(alice.client)).find(
        (entry) => entry.id === room.channel.id,
      );
      expect(channelEntryAfter?.lastActivityAt).toBe(newestRoot.message.createdAt);
      const dmEntryAfter = (await readSidebar(bob.client)).find(
        (entry) => entry.id === dmRoot.conversation.id,
      );
      expect(dmEntryAfter?.lastActivityAt).toBe(dmRoot.message.createdAt);
      expect(dmEntryAfter?.dm?.counterpart?.id).toBe(alice.user.id);

      // A new root after a Tombstone reorders DM activity normally.
      const afterTombstone = await sendDirectMessage(alice.client, bob.user.id, {
        body: "DM root after Tombstone",
      });
      expect(afterTombstone.conversation.lastActivityAt).toBe(
        afterTombstone.message.createdAt,
      );
      const dmEntryFinal = (await readSidebar(bob.client)).find(
        (entry) => entry.id === dmRoot.conversation.id,
      );
      expect(dmEntryFinal?.lastActivityAt).toBe(afterTombstone.message.createdAt);
    });
  });

  it("persists edits and Tombstones across restarts and never logs Message bodies or client keys", async () => {
    await withApp(async (app) => {
      const admin = await setupAdmin(app);
      const room = await createChannel(admin.client, {
        slug: "persist-edit-room",
        visibility: "public",
      });
      const oldBodyCanary = "EDITED_OLD_BODY_CANARY_7c2a";
      const newBodyCanary = "EDITED_NEW_BODY_CANARY_4d8b";
      const deletedBodyCanary = "DELETED_BODY_CANARY_1e6f";
      const keyCanary = "EDITED_CLIENT_KEY_CANARY_3a5d";

      const edited = await sendMessage(admin.client, room.channel.id, {
        body: oldBodyCanary,
        clientMessageId: keyCanary,
      });
      const deleted = await sendMessage(admin.client, room.channel.id, {
        body: deletedBodyCanary,
      });
      await editMessage(admin.client, edited.message.id, { body: newBodyCanary });
      await deleteMessage(admin.client, deleted.message.id);

      // Request log lines exist for PATCH and DELETE with only status/path metadata.
      const parseEvents = () =>
        app.logs.stdout.text
          .split(/\r?\n/)
          .filter((line) => line.length > 0)
          .map(
            (line) => JSON.parse(line) as { event?: string; method?: string; path?: string; status?: number },
          );
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "PATCH" &&
              event.path === `/api/messages/${edited.message.id}` &&
              event.status === 200,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the PATCH edit request log" },
      );
      await pollUntil(
        () =>
          parseEvents().find(
            (event) =>
              event.event === "request" &&
              event.method === "DELETE" &&
              event.path === `/api/messages/${deleted.message.id}` &&
              event.status === 200,
          ),
        { timeoutMs: 5_000, intervalMs: 25, description: "the DELETE request log" },
      );

      for (const canary of [oldBodyCanary, newBodyCanary, deletedBodyCanary, keyCanary]) {
        expect(app.logs.stdout.text, `stdout leaked ${canary}`).not.toContain(canary);
        expect(app.logs.stderr.text, `stderr leaked ${canary}`).not.toContain(canary);
        expect(app.logs.combined.text, `combined logs leaked ${canary}`).not.toContain(canary);
      }

      // The live state carries the edited body, editedAt, and Tombstone state.
      const persisted = await listMessages(admin.client, room.channel.id);
      expect(persisted.body.messages.map((entry) => entry.body)).toEqual([
        "",
        newBodyCanary,
      ]);
      expect(persisted.body.messages[0]?.deletedAt).not.toBeNull();
      expect(persisted.body.messages[1]?.editedAt).not.toBeNull();
    });
  });

  it("persists edits and Tombstones across a real restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "confab-edits-"));
    try {
      let channelId = "";
      let editedId = "";
      let deletedId = "";
      let before: Message[] = [];
      const first = await startApp({ dataDir });
      try {
        const admin = await setupAdmin(first);
        const room = await createChannel(admin.client, { slug: "restart-edits", visibility: "public" });
        channelId = room.channel.id;
        const edited = await sendMessage(admin.client, channelId, { body: "Before edit" });
        const deleted = await sendMessage(admin.client, channelId, { body: "Before delete" });
        editedId = edited.message.id;
        deletedId = deleted.message.id;
        await editMessage(admin.client, editedId, { body: "After edit" });
        await deleteMessage(admin.client, deletedId);
        before = (await listMessages(admin.client, channelId)).body.messages;
      } finally {
        await first.stop();
      }

      const second = await startApp({ dataDir });
      try {
        const adminClient = second.client();
        expect(
          (
            await adminClient.post("/api/auth/login", {
              json: { email: ADMIN_INPUT.email, password: ADMIN_INPUT.password },
            })
          ).status,
        ).toBe(200);
        const after = (await listMessages(adminClient, channelId)).body.messages;
        expect(after).toEqual(before);
        expect(after.find((entry) => entry.id === editedId)?.body).toBe("After edit");
        expect(after.find((entry) => entry.id === editedId)?.editedAt).not.toBeNull();
        expect(after.find((entry) => entry.id === deletedId)?.body).toBe("");
        expect(after.find((entry) => entry.id === deletedId)?.deletedAt).not.toBeNull();
        // The Tombstone remains inert after restart.
        const editAfterRestart = await patchMessage(adminClient, deletedId, { body: "Resurrect" });
        expectStructuredError(editAfterRestart, 409, "message_deleted");
      } finally {
        await second.stop();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rate-limits Message edits per Member with 429 and Retry-After", async () => {
    await withApp(
      async (app) => {
        const admin = await setupAdmin(app);
        const bob = await joinViaInvite(app, admin.client, {
          email: "bob-edit-rate@example.test",
          handle: "bob-edit-rate",
          displayName: "Bob Edit Rate",
        });
        const room = await createChannel(admin.client, {
          slug: "edit-rate-room",
          visibility: "public",
        });
        expect((await bob.client.post(`/api/channels/${room.channel.id}/join`)).status).toBe(200);

        const adminMsg = await sendMessage(admin.client, room.channel.id, { body: "Admin orig" });
        const bobMsg = await sendMessage(bob.client, room.channel.id, { body: "Bob orig" });

        expect((await patchMessage(admin.client, adminMsg.message.id, { body: "Edit 1" })).status).toBe(200);
        expect((await patchMessage(admin.client, adminMsg.message.id, { body: "Edit 2" })).status).toBe(200);

        const limited = await patchMessage(admin.client, adminMsg.message.id, {
          body: "Edit 3 throttled",
        });
        expectStructuredError(limited, 429, "rate_limited");
        const retryAfter = Number(limited.headers.get("retry-after"));
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThan(0);

        // Bob has his own edit bucket and is unaffected.
        expect((await patchMessage(bob.client, bobMsg.message.id, { body: "Bob edit" })).status).toBe(200);

        // After the 1-second window expires, Admin can edit again.
        const recovered = await pollUntil(
          async () => {
            const response = await patchMessage(admin.client, adminMsg.message.id, {
              body: "Edit recovered",
            });
            return response.status === 200 ? response : null;
          },
          { timeoutMs: 5_000, intervalMs: 100, description: "Admin messageEdit window recovery" },
        );
        expect(recovered.status).toBe(200);
      },
      {
        env: {
          MESSAGE_EDIT_RATE_LIMIT_MAX: "2",
          MESSAGE_EDIT_RATE_LIMIT_WINDOW_SECONDS: "1",
        },
      },
    );
  });
});
