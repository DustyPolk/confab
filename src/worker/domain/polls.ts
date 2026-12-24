/**
 * Polls. Each belongs to a root Message, whose text is the question and whose
 * access rules it follows. Everyone who can read the Message sees who voted.
 */
import { deriveAvatar } from "../../shared/avatar";
import type { Poll } from "../../shared/api";
import type { NewPoll } from "../../shared/polls";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

type PollRow = {
  message_id: string;
  options: string;
  multiple: number;
  closed_at: string | null;
  version: number;
};

type VoteRow = {
  message_id: string;
  option_index: number;
  user_id: string;
  handle: string;
  display_name: string;
  avatar_id: string | null;
};

export function insertPoll(sql: DomainSqlStorage, messageId: string, poll: NewPoll): void {
  sql.exec(
    "INSERT INTO polls (message_id, options, multiple) VALUES (?, ?, ?)",
    messageId,
    JSON.stringify(poll.options),
    poll.multiple ? 1 : 0,
  );
}

export function deletePoll(sql: DomainSqlStorage, messageId: string): void {
  sql.exec("DELETE FROM poll_votes WHERE message_id = ?", messageId);
  sql.exec("DELETE FROM polls WHERE message_id = ?", messageId);
}

/** The Polls of these Messages, with voters in the order in which they voted. */
export function readPollsByMessage(
  sql: DomainSqlStorage,
  messageIds: readonly string[],
): Map<string, Poll> {
  const polls = new Map<string, Poll>();
  for (const row of queryInBatches<PollRow, string>(sql, messageIds, (placeholders, batch) => ({
    query: `SELECT message_id, options, multiple, closed_at, version
              FROM polls WHERE message_id IN (${placeholders})`,
    params: batch,
  }))) {
    polls.set(row.message_id, {
      options: (JSON.parse(row.options) as string[]).map((text) => ({ text, voters: [] })),
      multiple: Number(row.multiple) === 1,
      closedAt: row.closed_at,
      version: Number(row.version),
    });
  }
  // The order holds across batches, because a Message is in one batch only.
  for (const row of queryInBatches<VoteRow, string>(sql, [...polls.keys()], (placeholders, batch) => ({
    query: `SELECT v.message_id, v.option_index, v.user_id, u.handle, u.display_name, u.avatar_id
              FROM poll_votes v
              JOIN users u ON u.id = v.user_id
             WHERE v.message_id IN (${placeholders})
             ORDER BY v.voted_at, v.user_id`,
    params: batch,
  }))) {
    polls.get(row.message_id)?.options[Number(row.option_index)]?.voters.push({
      id: row.user_id,
      handle: row.handle,
      displayName: row.display_name,
      avatar: deriveAvatar(row.handle, row.display_name, row.avatar_id),
    });
  }
  return polls;
}
