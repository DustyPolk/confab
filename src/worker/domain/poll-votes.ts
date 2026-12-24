/** Voting in a Poll, and closing it. */
import type { Message } from "../../shared/api";
import { isActiveMember } from "./auth";
import { findMessageById } from "./messages";
import { resolveMessageForChange, type MessageForChangeRefusal } from "./reactions";
import type { DomainSqlStorage } from "./sql-storage";

export type PollChangeResult =
  | { status: "ok"; changed: boolean; message: Message }
  | { status: MessageForChangeRefusal | "poll_not_found" | "poll_closed" | "invalid_choice" | "not_author" };

type PollState = { options: string; multiple: number; closed_at: string | null };

function findPoll(sql: DomainSqlStorage, messageId: string): PollState | undefined {
  return sql
    .exec<PollState>(
      "SELECT options, multiple, closed_at FROM polls WHERE message_id = ?",
      messageId,
    )
    .toArray()[0];
}

function changed(
  sql: DomainSqlStorage,
  messageId: string,
  viewerUserId: string,
  isChanged: boolean,
): PollChangeResult {
  if (isChanged) {
    sql.exec("UPDATE polls SET version = version + 1 WHERE message_id = ?", messageId);
  }
  const message = findMessageById(sql, messageId, viewerUserId);
  if (message === null) {
    throw new Error("A Poll without a readable Message.");
  }
  return { status: "ok", changed: isChanged, message };
}

/** Replaces the Member's vote with these choices; none takes it back. A choice that stays keeps its place in the order. */
export function voteInPoll(
  sql: DomainSqlStorage,
  { actingUserId, messageId, options }: {
    actingUserId: string;
    messageId: string;
    options: readonly number[];
  },
  nowMs: number,
): PollChangeResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const target = resolveMessageForChange(sql, messageId, actingUserId);
  if (!target.ok) {
    return { status: target.status };
  }
  const poll = findPoll(sql, messageId);
  if (poll === undefined) {
    return { status: "poll_not_found" };
  }
  if (poll.closed_at !== null) {
    return { status: "poll_closed" };
  }
  const count = (JSON.parse(poll.options) as string[]).length;
  if (options.some((option) => option >= count) || (Number(poll.multiple) === 0 && options.length > 1)) {
    return { status: "invalid_choice" };
  }
  const before = sql
    .exec<{ option_index: number }>(
      "SELECT option_index FROM poll_votes WHERE message_id = ? AND user_id = ?",
      messageId,
      actingUserId,
    )
    .toArray()
    .map((row) => Number(row.option_index));
  const removed = before.filter((option) => !options.includes(option));
  const added = options.filter((option) => !before.includes(option));
  for (const option of removed) {
    sql.exec(
      "DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND option_index = ?",
      messageId,
      actingUserId,
      option,
    );
  }
  const votedAt = new Date(nowMs).toISOString();
  for (const option of added) {
    sql.exec(
      "INSERT INTO poll_votes (message_id, user_id, option_index, voted_at) VALUES (?, ?, ?, ?)",
      messageId,
      actingUserId,
      option,
      votedAt,
    );
  }
  return changed(sql, messageId, actingUserId, removed.length + added.length > 0);
}

/** Ends the voting, for good. Only the author can. */
export function closePoll(
  sql: DomainSqlStorage,
  { actingUserId, messageId }: { actingUserId: string; messageId: string },
  nowMs: number,
): PollChangeResult {
  if (!isActiveMember(sql, actingUserId)) {
    return { status: "forbidden" };
  }
  const target = resolveMessageForChange(sql, messageId, actingUserId);
  if (!target.ok) {
    return { status: target.status };
  }
  const poll = findPoll(sql, messageId);
  if (poll === undefined) {
    return { status: "poll_not_found" };
  }
  if (target.row.author_id !== actingUserId) {
    return { status: "not_author" };
  }
  if (poll.closed_at === null) {
    sql.exec(
      "UPDATE polls SET closed_at = ? WHERE message_id = ?",
      new Date(nowMs).toISOString(),
      messageId,
    );
  }
  return changed(sql, messageId, actingUserId, poll.closed_at === null);
}
