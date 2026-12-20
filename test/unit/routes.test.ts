import { describe, expect, it } from "vitest";

import {
  ADMIN_INVITES_PATH,
  ADMIN_MEMBERS_PATH,
  ADMIN_WORKSPACE_PATH,
  CHANNEL_DIRECTORY_PATH,
  DIRECT_MESSAGE_NEW_PATH,
  HOME_PATH,
  INVITE_PATH,
  MENTIONS_PATH,
  MESSAGE_QUERY_PARAM,
  REPLY_QUERY_PARAM,
  FORGOT_PASSWORD_PATH,
  RESET_PATH,
  SEARCH_PATH,
  SEARCH_QUERY_PARAM,
  SETUP_PATH,
  SIGN_IN_PATH,
  THREAD_QUERY_PARAM,
  buildConversationMessagePath,
  buildConversationThreadPath,
  buildSearchPath,
  channelPath,
  dmConversationPath,
  parseAppRoute,
  parseChannelPath,
  parseDirectMessagePath,
  parseMessageSequenceQuery,
  parseReplyMessageQuery,
  parseThreadRootQuery,
} from "../../src/shared/routes";

describe("SPA route registry", () => {
  it("exposes all static SPA route paths and parses them into discriminated variants", () => {
    expect(HOME_PATH).toBe("/");
    expect(SETUP_PATH).toBe("/setup");
    expect(SIGN_IN_PATH).toBe("/signin");
    expect(INVITE_PATH).toBe("/invite");
    expect(RESET_PATH).toBe("/reset");
    expect(FORGOT_PASSWORD_PATH).toBe("/forgot-password");
    expect(MENTIONS_PATH).toBe("/mentions");
    expect(CHANNEL_DIRECTORY_PATH).toBe("/channels");
    expect(DIRECT_MESSAGE_NEW_PATH).toBe("/dm/new");
    expect(ADMIN_MEMBERS_PATH).toBe("/admin/members");
    expect(ADMIN_INVITES_PATH).toBe("/admin/invites");
    expect(ADMIN_WORKSPACE_PATH).toBe("/admin/workspace");

    expect(parseAppRoute("/")).toEqual({
      kind: "home",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/setup")).toEqual({ kind: "setup" });
    expect(parseAppRoute("/signin")).toEqual({ kind: "sign_in" });
    expect(parseAppRoute("/invite")).toEqual({ kind: "invite" });
    expect(parseAppRoute("/reset")).toEqual({ kind: "reset" });
    expect(parseAppRoute("/forgot-password")).toEqual({ kind: "forgot_password" });
    expect(parseAppRoute("/mentions")).toEqual({ kind: "mentions" });
    expect(parseAppRoute("/channels")).toEqual({ kind: "channel_directory" });
    expect(parseAppRoute("/dm/new")).toEqual({ kind: "dm_new" });
    expect(parseAppRoute("/admin/members")).toEqual({ kind: "admin_members" });
    expect(parseAppRoute("/admin/invites")).toEqual({ kind: "admin_invites" });
    expect(parseAppRoute("/admin/workspace")).toEqual({ kind: "admin_workspace" });

    for (const pathname of [
      "/unknown",
      "/admin",
      "/admin/members/extra",
      "/setup/step2",
      "/invite/abc",
      "/reset/abc",
      "/mentions/123",
    ]) {
      expect(parseAppRoute(pathname), pathname).toEqual({ kind: "unknown" });
    }
  });

  it("builds and parses Channel routes while rejecting invalid or nested Channel paths", () => {
    expect(channelPath("general")).toBe("/channels/general");
    expect(channelPath("project-updates")).toBe("/channels/project-updates");

    expect(parseChannelPath("/channels/general")).toBe("general");
    expect(parseChannelPath("/channels/project-updates")).toBe("project-updates");
    expect(parseChannelPath("/channels/a")).toBe("a");
    expect(parseChannelPath("/channels/a%2Db")).toBe("a-b");

    expect(parseAppRoute("/channels/general")).toEqual({
      kind: "channel",
      slug: "general",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/channels/a%2Db")).toEqual({
      kind: "channel",
      slug: "a-b",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });

    for (const pathname of [
      "/",
      "/channels",
      "/channels/",
      "/channels/general/threads/42",
      "/channels/a/b",
      "/channels/Bad_Slug",
      "/channels/has%20space",
      "/channels/%E0%A4%A",
      `/channels/${"x".repeat(51)}`,
      "/admin/members",
    ]) {
      expect(parseChannelPath(pathname), pathname).toBeNull();
    }

    for (const pathname of [
      "/channels/",
      "/channels/general/threads/42",
      "/channels/Bad_Slug",
      "/channels/%E0%A4%A",
      `/channels/${"x".repeat(51)}`,
    ]) {
      expect(parseAppRoute(pathname), pathname).toEqual({ kind: "unknown" });
    }
  });

  it("builds and parses DM routes while rejecting malformed, nested, or reserved segments", () => {
    expect(dmConversationPath("cnv_abc123")).toBe("/dm/cnv_abc123");
    expect(dmConversationPath("cnv_has/slash")).toBe("/dm/cnv_has%2Fslash");
    expect(dmConversationPath("cnv_has space")).toBe("/dm/cnv_has%20space");

    expect(parseDirectMessagePath("/dm/new")).toEqual({ kind: "new" });
    expect(parseDirectMessagePath("/dm/cnv_abc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });
    expect(parseDirectMessagePath("/dm/cnv%5Fabc123")).toEqual({
      kind: "conversation",
      conversationId: "cnv_abc123",
    });

    expect(parseAppRoute("/dm/cnv_abc123")).toEqual({
      kind: "dm",
      conversationId: "cnv_abc123",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/dm/cnv%5Fabc123")).toEqual({
      kind: "dm",
      conversationId: "cnv_abc123",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });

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

    for (const pathname of [
      "/dm",
      "/dm/",
      "/dm/new/extra",
      "/dm/cnv_abc123/messages",
      "/dm/%2F",
      "/dm/%E0%A4%A",
      "/dm/%6Eew",
    ]) {
      expect(parseAppRoute(pathname), pathname).toEqual({ kind: "unknown" });
    }
  });

  it("builds and parses Thread deep-link queries on Conversation routes", () => {
    expect(THREAD_QUERY_PARAM).toBe("thread");
    expect(buildConversationThreadPath("/channels/room", "msg_abc")).toBe(
      "/channels/room?thread=msg_abc",
    );
    expect(buildConversationThreadPath("/", "msg_abc")).toBe("/?thread=msg_abc");
    expect(buildConversationThreadPath("/dm/cnv_1", "msg_a b")).toBe(
      "/dm/cnv_1?thread=msg_a%20b",
    );
    expect(buildConversationThreadPath("/channels/room?foo=1", "msg_abc")).toBe(
      "/channels/room?foo=1&thread=msg_abc",
    );
    expect(buildConversationThreadPath("/channels/room?thread=old&foo=1#frag", "msg_new")).toBe(
      "/channels/room?foo=1&thread=msg_new#frag",
    );

    expect(parseThreadRootQuery("?thread=msg_abc")).toBe("msg_abc");
    expect(parseThreadRootQuery("thread=msg_abc")).toBe("msg_abc");
    expect(parseThreadRootQuery("?foo=1&thread=msg_abc&thread=msg_other")).toBe("msg_abc");
    expect(parseThreadRootQuery("?thread=")).toBeNull();
    expect(parseThreadRootQuery("?thread=%20%20")).toBeNull();
    expect(parseThreadRootQuery("")).toBeNull();
    expect(parseThreadRootQuery("?foo=bar")).toBeNull();

    expect(parseAppRoute("/", "?thread=msg_root")).toEqual({
      kind: "home",
      threadRootId: "msg_root",
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/channels/general", "?thread=msg_root")).toEqual({
      kind: "channel",
      slug: "general",
      threadRootId: "msg_root",
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/dm/cnv_1", "?foo=1&thread=msg_root")).toEqual({
      kind: "dm",
      conversationId: "cnv_1",
      threadRootId: "msg_root",
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/channels/general", "?thread=%20%20")).toEqual({
      kind: "channel",
      slug: "general",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });
    expect(parseAppRoute("/mentions", "?thread=msg_root")).toEqual({ kind: "mentions" });
  });

  it("builds and parses /search routes and anchored Conversation message/reply paths", () => {
    expect(SEARCH_PATH).toBe("/search");
    expect(SEARCH_QUERY_PARAM).toBe("q");
    expect(MESSAGE_QUERY_PARAM).toBe("message");
    expect(REPLY_QUERY_PARAM).toBe("reply");

    expect(buildSearchPath()).toBe("/search");
    expect(buildSearchPath("   ")).toBe("/search");
    expect(buildSearchPath("in:#general deploy")).toBe("/search?q=in%3A%23general+deploy");

    expect(parseAppRoute("/search")).toEqual({ kind: "search", query: "" });
    expect(parseAppRoute("/search", "?q=in%3A%23general+deploy")).toEqual({
      kind: "search",
      query: "in:#general deploy",
    });
    expect(parseAppRoute("/search/extra")).toEqual({ kind: "unknown" });

    expect(buildConversationMessagePath("/channels/ops", { sequence: 42 })).toBe(
      "/channels/ops?message=42",
    );
    expect(buildConversationMessagePath("/", { sequence: 7 })).toBe("/?message=7");
    expect(
      buildConversationMessagePath("/channels/ops", {
        sequence: 12,
        threadRootId: "msg_root",
        replyId: "msg_reply",
      }),
    ).toBe("/channels/ops?message=12&thread=msg_root&reply=msg_reply");
    expect(
      buildConversationMessagePath("/dm/cnv_1", {
        sequence: 3,
        threadRootId: "msg_r1",
        replyId: "msg_rep1",
      }),
    ).toBe("/dm/cnv_1?message=3&thread=msg_r1&reply=msg_rep1");
    expect(
      buildConversationMessagePath("/dm/cnv_1", {
        threadRootId: "msg_root",
        replyId: "msg_reply",
      }),
    ).toBe("/dm/cnv_1?thread=msg_root&reply=msg_reply");
    expect(
      buildConversationMessagePath("/channels/room?foo=1&message=5&thread=old&reply=old#frag", {
        sequence: 9,
      }),
    ).toBe("/channels/room?foo=1&message=9#frag");
    expect(buildConversationMessagePath("/channels/room?message=5&thread=msg_1", {})).toBe(
      "/channels/room",
    );

    expect(parseMessageSequenceQuery("?message=42")).toBe(42);
    expect(parseMessageSequenceQuery("message=1")).toBe(1);
    for (const bad of ["", "?message=", "?message=0", "?message=-5", "?message=abc", "?message=1.5"]) {
      expect(parseMessageSequenceQuery(bad), bad).toBeNull();
    }

    expect(parseReplyMessageQuery("?reply=msg_rep")).toBe("msg_rep");
    expect(parseReplyMessageQuery("?reply=")).toBeNull();
    expect(parseReplyMessageQuery("?reply=%20%20")).toBeNull();

    expect(
      parseAppRoute("/channels/eng", "?message=42&thread=msg_root&reply=msg_rep"),
    ).toEqual({
      kind: "channel",
      slug: "eng",
      threadRootId: "msg_root",
      messageSequence: 42,
      replyMessageId: "msg_rep",
    });
    expect(parseAppRoute("/dm/cnv_1", "?message=15")).toEqual({
      kind: "dm",
      conversationId: "cnv_1",
      threadRootId: null,
      messageSequence: 15,
      replyMessageId: null,
    });
    expect(parseAppRoute("/", "?message=notanumber&reply=%20")).toEqual({
      kind: "home",
      threadRootId: null,
      messageSequence: null,
      replyMessageId: null,
    });
  });
});
