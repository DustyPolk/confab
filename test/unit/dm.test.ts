import { describe, expect, it } from "vitest";

import {
  directMessageCounterpartId,
  isDirectMessageParticipant,
  resolveDirectMessagePair,
} from "../../src/shared/dm";
import {
  DIRECT_MESSAGE_NEW_PATH,
  dmConversationPath,
  parseDirectMessagePath,
} from "../../src/shared/dm-routes";
import { isCompatibleMessageReplay } from "../../src/shared/messages";
import { validateSendDirectMessageInput } from "../../src/shared/validation";

describe("1:1 DM participant pairs", () => {
  it("canonicalizes an unordered pair regardless of which participant acts", () => {
    expect(resolveDirectMessagePair("usr_a", "usr_b")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_b" },
    });
    expect(resolveDirectMessagePair("usr_b", "usr_a")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_b" },
    });
    // Ordering is by ID, not creation or acting order.
    expect(resolveDirectMessagePair("usr_z", "usr_a")).toEqual({
      ok: true,
      pair: { userLowId: "usr_a", userHighId: "usr_z" },
    });
    expect(resolveDirectMessagePair("usr_c", "usr_b")).toEqual({
      ok: true,
      pair: { userLowId: "usr_b", userHighId: "usr_c" },
    });
  });

  it("rejects a self-DM pair", () => {
    expect(resolveDirectMessagePair("usr_a", "usr_a")).toEqual({
      ok: false,
      reason: "self_dm",
    });
  });

  it("derives participants and the counterpart only for the fixed pair", () => {
    const pair = { userLowId: "usr_a", userHighId: "usr_b" };
    expect(isDirectMessageParticipant(pair, "usr_a")).toBe(true);
    expect(isDirectMessageParticipant(pair, "usr_b")).toBe(true);
    expect(isDirectMessageParticipant(pair, "usr_c")).toBe(false);
    expect(isDirectMessageParticipant(pair, "")).toBe(false);

    expect(directMessageCounterpartId(pair, "usr_a")).toBe("usr_b");
    expect(directMessageCounterpartId(pair, "usr_b")).toBe("usr_a");
    expect(directMessageCounterpartId(pair, "usr_c")).toBeNull();
  });
});

describe("DM SPA routes", () => {
  it("builds the fixed new-DM route and encoded Conversation routes", () => {
    expect(DIRECT_MESSAGE_NEW_PATH).toBe("/dm/new");
    expect(dmConversationPath("cnv_abc123")).toBe("/dm/cnv_abc123");
    expect(dmConversationPath("cnv_has/slash")).toBe("/dm/cnv_has%2Fslash");
    expect(dmConversationPath("cnv_has space")).toBe("/dm/cnv_has%20space");
  });

  it("parses the new-DM route and one Conversation ID segment", () => {
    expect(parseDirectMessagePath("/dm/new")).toEqual({ kind: "new" });
    expect(parseDirectMessagePath("/dm/cnv_abc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });
    expect(parseDirectMessagePath("/dm/cnv%5Fabc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });
  });

  it("returns null for malformed, nested, and non-DM paths", () => {
    for (const pathname of [
      "/",
      "/dm",
      "/dm/",
      "/dm/new/extra",
      "/dm/cnv_abc123/messages",
      "/dm/cnv_abc123/threads/1",
      "/dm/a/b",
      "/dm/%2F",
      "/dm/%E0%A4%A",
      "/dm/%6Eew",
      "/channels/general",
      "/channels/dm",
      "/admin/members",
    ]) {
      expect(parseDirectMessagePath(pathname), pathname).toBeNull();
    }
  });
});

describe("DM send input validation", () => {
  it("accepts a body and client idempotency key like a root Message send", () => {
    const valid = validateSendDirectMessageInput({
      body: "Hello Bob",
      clientMessageId: "client-key-1",
    });
    expect(valid).toEqual({
      ok: true,
      values: { body: "Hello Bob", clientMessageId: "client-key-1", attachmentIds: [] },
    });
  });

  it("applies the same body and client-key rules as Channel Messages", () => {
    for (const body of ["", "   ", " \n\t ", "\u00a0\u00a0"]) {
      const result = validateSendDirectMessageInput({
        body,
        clientMessageId: "client-key-1",
      });
      expect(result.ok, JSON.stringify(body)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["body"]);
      }
    }

    const overLimit = validateSendDirectMessageInput({
      body: "🙂".repeat(10_001),
      clientMessageId: "client-key-1",
    });
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.fields.body).toMatch(/10,000/);
    }
    const atLimit = validateSendDirectMessageInput({
      body: "🙂".repeat(10_000),
      clientMessageId: "client-key-1",
    });
    expect(atLimit.ok).toBe(true);

    for (const clientMessageId of ["", "bad key", "bad/slash", "x".repeat(129)]) {
      const result = validateSendDirectMessageInput({ body: "Hello", clientMessageId });
      expect(result.ok, JSON.stringify(clientMessageId)).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields)).toEqual(["clientMessageId"]);
      }
    }

    const missing = validateSendDirectMessageInput({});
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(Object.keys(missing.fields).sort()).toEqual(["body", "clientMessageId"]);
    }
  });

  it("accepts Attachment IDs and Attachment-only DM Messages like any root send", () => {
    expect(
      validateSendDirectMessageInput({
        body: "See attached",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one", "att_two"],
      }),
    ).toEqual({
      ok: true,
      values: {
        body: "See attached",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one", "att_two"],
      },
    });
    expect(
      validateSendDirectMessageInput({
        body: "",
        clientMessageId: "client-key-1",
        attachmentIds: ["att_one"],
      }),
    ).toEqual({
      ok: true,
      values: { body: "", clientMessageId: "client-key-1", attachmentIds: ["att_one"] },
    });

    const malformedAttachments = validateSendDirectMessageInput({
      body: "Hello",
      clientMessageId: "client-key-1",
      attachmentIds: "SECRET_ATTACHMENT_VALUE",
    });
    expect(malformedAttachments.ok).toBe(false);
    if (!malformedAttachments.ok) {
      expect(Object.keys(malformedAttachments.fields)).toEqual(["attachmentIds"]);
      expect(JSON.stringify(malformedAttachments.fields)).not.toContain("SECRET_ATTACHMENT_VALUE");
    }
  });

  it("rejects replies and group DM fields explicitly without echoing values", () => {
    const unsupported = validateSendDirectMessageInput({
      body: "SECRET_BODY",
      clientMessageId: "client-key-1",
      rootMessageId: "msg_parent",
    });
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) {
      expect(Object.keys(unsupported.fields).sort()).toEqual(["rootMessageId"]);
      expect(JSON.stringify(unsupported.fields)).not.toContain("SECRET_BODY");
    }

    for (const [field, value] of [
      ["recipientUserIds", ["usr_a", "usr_b"]],
      ["participantIds", ["usr_a", "usr_b"]],
      ["participantUserIds", ["usr_a", "usr_b"]],
      ["participants", ["usr_a", "usr_b"]],
      ["isGroup", true],
      ["group", "team"],
      ["groupDm", true],
    ] as const) {
      const result = validateSendDirectMessageInput({
        body: "Hello",
        clientMessageId: "client-key-1",
        [field]: value,
      });
      expect(result.ok, field).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result.fields), field).toEqual([field]);
        expect(result.fields[field], field).toMatch(/group direct messages/i);
        expect(JSON.stringify(result.fields), field).not.toContain("Hello");
      }
    }

    const bodyRecipient = validateSendDirectMessageInput({
      body: "Hello",
      clientMessageId: "client-key-1",
      recipientUserId: "usr_someone_else",
    });
    expect(bodyRecipient.ok).toBe(false);
    if (!bodyRecipient.ok) {
      expect(Object.keys(bodyRecipient.fields)).toEqual(["recipientUserId"]);
      expect(bodyRecipient.fields.recipientUserId).toMatch(/route/i);
      expect(JSON.stringify(bodyRecipient.fields)).not.toContain("usr_someone_else");
    }
  });
});

describe("DM send idempotency compatibility", () => {
  it("uses the shared replay rules for DM Conversations", () => {
    const existing = {
      conversationId: "cnv_dm_one",
      body: "Hello Bob",
      rootMessageId: null,
      attachmentIds: [] as string[],
    };
    expect(isCompatibleMessageReplay(existing, { ...existing })).toBe(true);
    expect(
      isCompatibleMessageReplay(existing, {
        conversationId: "cnv_dm_one",
        body: "Hello Bob",
        rootMessageId: null,
        attachmentIds: [],
      }),
    ).toBe(true);
    // A retry aimed at another DM or Channel, or with a different body, is a conflict.
    expect(
      isCompatibleMessageReplay(existing, { ...existing, conversationId: "cnv_dm_two" }),
    ).toBe(false);
    expect(isCompatibleMessageReplay(existing, { ...existing, body: "Hello Bob " })).toBe(false);
    expect(
      isCompatibleMessageReplay(existing, { ...existing, attachmentIds: ["att_one"] }),
    ).toBe(false);
  });
});
