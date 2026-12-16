/**
 * Pure 1:1 DM helpers shared by the Worker, the web client, and unit tests.
 *
 * A DM is fixed to exactly two distinct Users. The participant pair is stored
 * canonically (lower User ID first) so an unordered pair has one represen-
 * tation and one DM Conversation regardless of which participant acts.
 */

export interface DirectMessagePair {
  /** The lexicographically lower User ID; always less than `userHighId`. */
  userLowId: string;
  /** The lexicographically higher User ID. */
  userHighId: string;
}

export type DirectMessagePairResult =
  | { ok: true; pair: DirectMessagePair }
  | { ok: false; reason: "self_dm" };

/**
 * Canonicalizes the unordered pair formed by the acting Member and the
 * recipient. A self-pair is rejected: there is no self-DM.
 */
export function resolveDirectMessagePair(
  actingUserId: string,
  recipientUserId: string,
): DirectMessagePairResult {
  if (actingUserId === recipientUserId) {
    return { ok: false, reason: "self_dm" };
  }
  return actingUserId < recipientUserId
    ? { ok: true, pair: { userLowId: actingUserId, userHighId: recipientUserId } }
    : { ok: true, pair: { userLowId: recipientUserId, userHighId: actingUserId } };
}

/** Whether `userId` is one of the two fixed participants in `pair`. */
export function isDirectMessageParticipant(pair: DirectMessagePair, userId: string): boolean {
  return pair.userLowId === userId || pair.userHighId === userId;
}

/**
 * The other participant in `pair` from `userId`'s perspective, or null when
 * `userId` is not a participant.
 */
export function directMessageCounterpartId(pair: DirectMessagePair, userId: string): string | null {
  if (pair.userLowId === userId) {
    return pair.userHighId;
  }
  if (pair.userHighId === userId) {
    return pair.userLowId;
  }
  return null;
}
