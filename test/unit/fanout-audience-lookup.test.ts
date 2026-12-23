import { describe, expect, it } from "vitest";

import { sendMessage } from "../../src/worker/domain/messages";
import { BIG_LIMIT, T0, connect, createHarness, drainAndCheck, hub, socketIdentity, tx } from "./fanout-harness";

/**
 * The hub finds a large audience's sockets by listing every socket, and a
 * small one by one `user:<id>` tag lookup per User. Both lookups must yield
 * the same recipients and revoke the same stale sockets.
 */

const CHANNEL = "cnv_big";
/** The first harness User, whose session is revoked while its socket stays open. */
const STALE_USER = "usr_000";

/** Before the stale User is announced offline, the hub looks for another socket of theirs. */
const STALE_USER_LOOKUPS = 1;

/** The harness Users `usr_001` to `usr_<count - 1>`: every member but the stale one. */
const usableMembers = (count: number) => Array.from({ length: count - 1 }, (_, index) => `usr_${String(index + 1).padStart(3, "0")}`);

interface Outcome {
  readonly recipients: string[];
  readonly revoked: string[];
  /** How many `user:<id>` tag lookups the publish made. */
  readonly userTagLookups: number;
}

/**
 * Publishes a Message to a public Channel of `members` Users, the first of
 * whom has a revoked session and an open socket, with `nonMembers` more Users
 * connected outside the Channel.
 */
function publishToChannel(members: number, nonMembers: number): Outcome {
  const harness = createHarness(members + nonMembers);
  const memberIds = harness.users.slice(0, members);
  const [stale, author] = memberIds as [string, string];
  const at = new Date(T0).toISOString();
  tx(harness, (sql) => {
    sql.exec("INSERT INTO conversations (id, kind, last_sequence, created_at) VALUES (?, 'channel', 0, ?)", CHANNEL, at);
    sql.exec(
      "INSERT INTO channels (conversation_id, slug, visibility, is_general, created_at) VALUES (?, 'big', 'public', 0, ?)",
      CHANNEL,
      at,
    );
    for (const userId of memberIds) {
      sql.exec("INSERT INTO channel_members (conversation_id, user_id, joined_at) VALUES (?, ?, ?)", CHANNEL, userId, at);
    }
  });
  const result = tx(harness, (sql) =>
    sendMessage(sql, { actingUserId: author, conversationId: CHANNEL, messageId: "msg_big", body: "hi", attachmentIds: [], clientMessageId: "cm_big" }, BIG_LIMIT, T0 + 1_000),
  );
  if (result.status !== "created") throw new Error(result.status);
  tx(harness, (sql) => sql.exec("UPDATE sessions SET revoked_at = ? WHERE user_id = ?", new Date(T0 + 2_000).toISOString(), stale));
  for (const userId of harness.users) {
    connect(harness, userId);
  }
  harness.enforceTransactions();

  let userTagLookups = 0;
  const getWebSockets = harness.state.getWebSockets.bind(harness.state);
  harness.state.getWebSockets = (tag) => {
    if (tag?.startsWith("user:") === true) userTagLookups += 1;
    return getWebSockets(tag);
  };
  hub.publishMessageCreated(harness.state, { message: result.message });

  const recipients: string[] = [];
  const revoked: string[] = [];
  for (const [socket, frames] of tx(harness, () => drainAndCheck(harness))) {
    const { userId } = socketIdentity(harness, socket);
    if (frames.some((frame) => frame.type === "message.created")) recipients.push(userId);
    if (frames.some((frame) => frame.type === "session.revoked")) revoked.push(userId);
  }
  return { recipients: recipients.sort(), revoked, userTagLookups };
}

describe("audience socket lookup", () => {
  const members = hub.MAX_USERS_FOR_TAG_LOOKUP_ONLY + 1;
  // The fewest connected sockets at which `members` Users are no longer more
  // than the full-listing share of them.
  const socketsForTagLookup = Math.ceil(members / hub.FULL_LISTING_AUDIENCE_SHARE);

  it("reaches the same recipients and revokes the same stale socket on both sides of the share", () => {
    const listed = publishToChannel(members, socketsForTagLookup - 1 - members);
    const looked = publishToChannel(members, socketsForTagLookup - members);

    // Each scenario must land on its own side of the threshold.
    expect(listed.userTagLookups).toBe(STALE_USER_LOOKUPS);
    expect(looked.userTagLookups).toBe(members + STALE_USER_LOOKUPS);

    expect(listed.recipients).toEqual(usableMembers(members));
    expect(looked.recipients).toEqual(usableMembers(members));
    expect(listed.revoked).toEqual([STALE_USER]);
    expect(looked.revoked).toEqual([STALE_USER]);
  });

  it("looks up each User's tag for an audience at the size limit, even when it holds every socket", () => {
    const outcome = publishToChannel(hub.MAX_USERS_FOR_TAG_LOOKUP_ONLY, 0);
    expect(outcome.userTagLookups).toBe(hub.MAX_USERS_FOR_TAG_LOOKUP_ONLY + STALE_USER_LOOKUPS);
    expect(outcome.recipients).toEqual(usableMembers(hub.MAX_USERS_FOR_TAG_LOOKUP_ONLY));
    expect(outcome.revoked).toEqual([STALE_USER]);
  });
});
