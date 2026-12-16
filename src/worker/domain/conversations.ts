/**
 * Conversation summaries for the authenticated sidebar.
 *
 * Ticket 07 serves joined Channels (including `#general` and private Channels
 * the Member belongs to). Later tickets extend this module rather than the
 * shell contract: ticket 08 fills last-activity metadata and Message-related
 * ordering, ticket 09 adds DMs from the same `conversations` table, and
 * tickets 15/17 fill unread and unread-mention counts. Every field in
 * `ConversationSummary` is already present with a neutral value so clients can
 * rely on the shape now.
 */
import type { ConversationSummary } from "../../shared/api";
import { isActiveMember } from "./auth";
import { listJoinedChannels } from "./channels";

export interface ListConversationsInput {
  actingUserId: string;
}

export type ListConversationsResult =
  | { status: "ok"; conversations: ConversationSummary[] }
  | { status: "forbidden" };

/**
 * Returns the acting Member's sidebar summaries: joined Channels in display
 * order (`#general` first, then slugs A-Z). Channels the Member is not in are
 * absent, and private Channels appear only for their members.
 */
export function listConversations(
  sql: SqlStorage,
  input: ListConversationsInput,
): ListConversationsResult {
  if (!isActiveMember(sql, input.actingUserId)) {
    return { status: "forbidden" };
  }
  const channels = listJoinedChannels(sql, input.actingUserId);
  return {
    status: "ok",
    conversations: channels.map((channel) => ({
      id: channel.id,
      kind: "channel",
      channel,
      // Filled by ticket 08 from the newest Message; null while a Channel has no Messages.
      lastActivityAt: null,
      // Filled by ticket 15; always 0 until read positions exist.
      unreadCount: 0,
      // Filled by ticket 17; always 0 until structured Mentions exist.
      unreadMentionCount: 0,
    })),
  };
}
