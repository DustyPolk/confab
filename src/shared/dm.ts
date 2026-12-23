/**
 * Pure DM helpers shared by the Worker, the web client, and unit tests.
 *
 * A DM is fixed to two distinct Users, or in a group to 3 to 9. The rest of this comment
 * is about DMs of two. The participant pair is stored
 * canonically (lower User ID first) so an unordered pair has one represen-
 * tation and one DM Conversation regardless of which participant acts.
 */
import type { DirectMessageSummary, MemberDirectoryEntry } from "./api";

/** The most people someone can write to in one DM. Nine people are in it then. */
export const MAX_DM_RECIPIENTS = 8;

/** Everyone else in a DM: one person, or several in a group. */
export function directMessagePeople(dm: DirectMessageSummary): readonly MemberDirectoryEntry[] {
  return dm.counterpart === null ? dm.group : [dm.counterpart];
}

/** What a DM is called: the names of the other people in it. */
export function directMessageName(people: readonly { readonly displayName: string }[]): string {
  return people.map(({ displayName }) => displayName).join(", ");
}

/** The same for the same people, whoever of them asks and in whatever order. */
export function groupParticipantsKey(userIds: readonly string[]): string {
  return [...userIds].sort().join(",");
}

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
