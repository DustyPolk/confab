/**
 * Pure sidebar Conversation state helpers for the realtime shell.
 *
 * `conversation.updated` carries each affected Member's own Conversation
 * summary, so the shell can add, replace, reorder, or remove sidebar entries
 * without another HTTP round trip. `message.created` updates a known
 * Conversation's `lastActivityAt` in place (and reorders DMs newest-first).
 * Unknown Conversations or an unloaded sidebar let the caller fall back to
 * `GET /api/conversations`.
 */
import type { ConversationSummary } from "../shared/api";
import type {
  ConversationUpdatedPayload,
  MessageCreatedPayload,
} from "../shared/realtime";

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isLaterIso(candidate: string, baseline: string | null): boolean {
  if (baseline === null) {
    return true;
  }
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (Number.isFinite(candidateMs) && Number.isFinite(baselineMs)) {
    return candidateMs > baselineMs;
  }
  return candidate > baseline;
}

/**
 * Orders sidebar summaries the way `GET /api/conversations` does: joined
 * Channels first (`#general` first, then slugs A-Z), followed by DMs
 * newest-activity-first with ties broken by counterpart Handle then
 * Conversation ID.
 */
export function sortConversationSummaries(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort((left, right) => {
    const leftIsChannel = left.kind === "channel";
    const rightIsChannel = right.kind === "channel";
    if (leftIsChannel !== rightIsChannel) {
      return leftIsChannel ? -1 : 1;
    }
    if (leftIsChannel) {
      const leftGeneral = left.channel?.isGeneral === true ? 1 : 0;
      const rightGeneral = right.channel?.isGeneral === true ? 1 : 0;
      if (leftGeneral !== rightGeneral) {
        return rightGeneral - leftGeneral;
      }
      return (
        compareText(left.channel?.slug ?? "", right.channel?.slug ?? "") ||
        compareText(left.id, right.id)
      );
    }
    const leftActivity = left.lastActivityAt ?? "";
    const rightActivity = right.lastActivityAt ?? "";
    if (leftActivity !== rightActivity) {
      return leftActivity < rightActivity ? 1 : -1;
    }
    return (
      compareText(left.dm?.counterpart.handle ?? "", right.dm?.counterpart.handle ?? "") ||
      compareText(left.id, right.id)
    );
  });
}

/**
 * Applies one `conversation.updated` payload: adds or replaces the Member's
 * summary and re-sorts, or drops the Conversation on a removal event.
 */
export function applyConversationUpdated(
  conversations: readonly ConversationSummary[],
  payload: ConversationUpdatedPayload,
): ConversationSummary[] {
  if (payload.removed || payload.conversation === null) {
    return conversations.filter((conversation) => conversation.id !== payload.conversationId);
  }
  const summary = payload.conversation;
  const exists = conversations.some((conversation) => conversation.id === summary.id);
  const next = exists
    ? conversations.map((conversation) => (conversation.id === summary.id ? summary : conversation))
    : [...conversations, summary];
  return sortConversationSummaries(next);
}

export interface MessageActivityUpdate {
  conversations: ConversationSummary[];
  /** False when the Conversation is not in the current sidebar state. */
  matched: boolean;
}

/**
 * Applies `message.created` sidebar activity for a root Message: advances the
 * Conversation's `lastActivityAt` (never backwards) and re-sorts so active DMs
 * move to the top. Replies do not change sidebar last activity.
 */
export function applyMessageActivity(
  conversations: readonly ConversationSummary[],
  payload: MessageCreatedPayload,
): MessageActivityUpdate {
  const existing = conversations.find(
    (conversation) => conversation.id === payload.conversationId,
  );
  if (existing === undefined) {
    return { conversations: [...conversations], matched: false };
  }
  if (payload.rootMessageId !== null) {
    return { conversations: [...conversations], matched: true };
  }
  const createdAt = payload.message.createdAt;
  if (!isLaterIso(createdAt, existing.lastActivityAt)) {
    return { conversations: [...conversations], matched: true };
  }
  const updated = conversations.map((conversation) =>
    conversation.id === payload.conversationId
      ? { ...conversation, lastActivityAt: createdAt }
      : conversation,
  );
  return { conversations: sortConversationSummaries(updated), matched: true };
}
