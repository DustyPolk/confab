/** Who is in a DM, as its participants see it: the one other person, or everyone else in a group. */
import type { DirectMessageSummary, MemberDirectoryEntry } from "../../shared/api";
import { deriveAvatar } from "../../shared/avatar";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

type ParticipantRow = {
  conversation_id: string;
  is_group: number;
  id: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

/**
 * Email-free display data of the DMs among `conversationIds` that `actingUserId` takes part
 * in. Any other Conversation is absent. Deactivated participants are still listed.
 */
export function readDirectMessageSummaries(
  sql: DomainSqlStorage,
  conversationIds: readonly string[],
  actingUserId: string,
): Map<string, DirectMessageSummary> {
  const participants = new Set<string>();
  const people = new Map<string, { isGroup: boolean; others: MemberDirectoryEntry[] }>();
  for (const row of queryInBatches<ParticipantRow, string>(
    sql,
    conversationIds,
    (placeholders, batch) => ({
      query: `SELECT p.conversation_id, g.conversation_id IS NOT NULL AS is_group,
                     u.id, u.handle, u.display_name, u.avatar_id
                FROM dm_participants p
                JOIN users u ON u.id = p.user_id
                LEFT JOIN group_dms g ON g.conversation_id = p.conversation_id
               WHERE p.conversation_id IN (${placeholders})
               ORDER BY u.handle`,
      params: batch,
    }),
  )) {
    if (row.id === actingUserId) {
      participants.add(row.conversation_id);
      continue;
    }
    const dm = people.get(row.conversation_id) ?? {
      isGroup: Number(row.is_group) === 1,
      others: [],
    };
    dm.others.push({
      id: row.id,
      handle: row.handle,
      displayName: row.display_name,
      avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
    });
    people.set(row.conversation_id, dm);
  }

  const summaries = new Map<string, DirectMessageSummary>();
  for (const [conversationId, { isGroup, others }] of people) {
    const [counterpart] = others;
    if (participants.has(conversationId) && counterpart !== undefined) {
      summaries.set(
        conversationId,
        isGroup ? { counterpart: null, group: others } : { counterpart },
      );
    }
  }
  return summaries;
}
