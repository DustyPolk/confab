/**
 * Conversation read positions, Thread participation, and derived unread state
 * against the Workspace DO database.
 *
 * Unread state is never stored as mutable counters: it is always derived from
 * Message sequences, authorship, Tombstone state, and the Member's read
 * position. Callers run every mutation inside one DO `transactionSync`, so
 * read-position advances and membership initialization are atomic with the
 * membership and Message writes they accompany.
 *
 * Rules enforced here:
 * - Conversation read positions are per User per Conversation and capped at the
 *   Conversation's newest Message (`conversations.last_sequence`, which includes
 *   Replies). Reading only moves them forward: an older or equal submission is a
 *   safe no-op. Only marking a Message unread moves one back (`mark-unread.ts`).
 * - Every change of a position raises its revision. `unread_revision` is the
 *   revision at which the Member last marked something unread, and a "mark read"
 *   request that saw only an older one changes nothing.
 * - Conversation unread counts root Messages after the read position that the
 *   Member did not author and that are not Tombstones; Replies never count.
 *   The count stops at `UNREAD_COUNT_CAP` (exact below it, "the cap or more"
 *   at it), so recounting a far-behind Member reads a bounded number of rows.
 * - Unread Mention counts are derived from the same read positions: a root
 *   Mention counts while its Message is after the Conversation read position,
 *   and a Reply Mention counts while its Message is after the participant's
 *   Thread read position. Tombstones carry no Mentions, and Mention unread
 *   derivation never excludes the acting Member's own Messages. Reading a
 *   Conversation clears only root Mentions; reading a Thread clears only Reply
 *   Mentions. Counting reads only Mentions after the read positions (see
 *   `readConversationReadStates`).
 * - Joining or being added to a Channel (and Channel creation auto-join,
 *   `#general` auto-join, invite acceptance, and DM creation's creator)
 *   initializes the position at the newest sequence so prior history is
 *   visible but not Unread. A newly created DM leaves the recipient unread.
 * - Thread participants are root authors, Reply authors, and Members mentioned
 *   in a Thread (root or Reply). Root authors start at the root sequence; Reply
 *   authors start at their own Reply sequence; existing participants keep their
 *   position (never move backward). Mention-created participants are registered
 *   with `source: "mention"` at
 *   `mentionParticipantReadSequence(mentioningSequence)` (immediately before the
 *   mentioning Message), so that Message and later Replies are unread while
 *   earlier Replies are not newly unread.
 * - Thread unread counts Replies of one root after the participant's Thread
 *   read position that they did not author and that are not Tombstones.
 *   Non-participants can read Threads but have no Thread read state or unread
 *   count, and marking their Thread read is a no-op.
 */
import type { ConversationReadState, ThreadReadState } from "../../shared/api";
import {
  isStaleRead,
  resolveReadAdvance,
  UNREAD_COUNT_CAP,
  UNREAD_THREADS_CAP,
} from "../../shared/read-state";
import { checkConversationAccess } from "./conversation-access";
import { queryInBatches } from "./sql-batch";
import type { DomainSqlStorage } from "./sql-storage";

type CountRow = { count: number };
type SequenceRow = { last_sequence: number };
type ReadPositionRow = { read_sequence: number; unread_revision: number };
type RootRow = { id: string };
type ThreadLatestRow = { latest_sequence: number | null };

/** Reads the Conversation's newest Message sequence, or null when it is unknown. */
function readConversationLatestSequence(
  sql: DomainSqlStorage,
  conversationId: string,
): number | null {
  const row = sql
    .exec<SequenceRow>("SELECT last_sequence FROM conversations WHERE id = ?", conversationId)
    .toArray()[0];
  return row === undefined ? null : Number(row.last_sequence);
}

interface ReadPosition {
  readSequence: number;
  unreadRevision: number;
}

function toReadPosition(row: ReadPositionRow | undefined): ReadPosition | null {
  return row === undefined
    ? null
    : { readSequence: Number(row.read_sequence), unreadRevision: Number(row.unread_revision) };
}

/** Reads a Member's stored Conversation read position, or null when none exists. */
function readConversationReadPosition(
  sql: DomainSqlStorage,
  conversationId: string,
  userId: string,
): ReadPosition | null {
  const row = sql
    .exec<ReadPositionRow>(
      `SELECT read_sequence, unread_revision
         FROM conversation_read_positions
        WHERE conversation_id = ? AND user_id = ?`,
      conversationId,
      userId,
    )
    .toArray()[0];
  return toReadPosition(row);
}

/**
 * Builds the VALUES rows (column `column1`) for batched per-Member reads: one
 * bound parameter per User, so `queryInBatches` keeps every statement under
 * the Durable Object bound-parameter cap.
 */
function viewerRows(batch: readonly string[]): string {
  return batch.map(() => "(?)").join(", ");
}

type ConversationReadStateRow = {
  user_id: string;
  read_sequence: number;
  read_revision: number;
  marked_unread: number;
  unread_count: number;
  unread_mention_count: number;
};

/**
 * Reads derived Conversation read state for several Members in one snapshot,
 * in one statement per batch of Members. Returns one entry per distinct input
 * User.
 *
 * `latestSequence` is the Conversation's sequence counter (including Replies);
 * `readSequence` is the stored position, or 0 when none exists; `unreadCount`
 * counts root Messages after `readSequence` excluding the Member's own Messages
 * and Tombstones, and stops at `UNREAD_COUNT_CAP`: a value below the cap is
 * exact, the cap itself means "the cap or more". Each Member's count walks
 * `messages_live_root_idx`, which holds live roots only, and stops at the cap,
 * so it reads at most the cap plus the Member's own live roots in the walked
 * range, however far behind the Member is. `unreadMentionCount` counts root
 * Mentions after `readSequence` plus Reply Mentions after their Thread's
 * participant read position. Tombstones carry no Mention rows, so they never
 * count. The root Mentions are one range of `message_mentions_unread_idx`.
 * The Reply Mentions are walked only in Threads where the participant row's
 * `mention_sequence` (newest live Reply Mention) is after its read position,
 * through the partial index `thread_participants_unread_mention_idx`. The rows
 * read grow with the Member's unread Mentions, not with the Conversation's
 * Mention history. A live Reply Mention always has a participant row
 * (`thread_participants_keep_mentioned` refuses to delete it).
 */
export function readConversationReadStates(
  sql: DomainSqlStorage,
  conversationId: string,
  viewerUserIds: readonly string[],
): Map<string, ConversationReadState> {
  const states = new Map<string, ConversationReadState>();
  if (viewerUserIds.length === 0) {
    return states;
  }
  const latestSequence = readConversationLatestSequence(sql, conversationId) ?? 0;
  for (const row of queryInBatches<ConversationReadStateRow, string>(
    sql,
    viewerUserIds,
    (_placeholders, batch) => ({
      query: `SELECT
                p.user_id,
                p.read_sequence,
                p.read_revision,
                p.marked_unread,
                (SELECT COUNT(*)
                   FROM (
                     SELECT 1
                       FROM messages m
                      WHERE m.conversation_id = p.conversation_id
                        AND m.root_message_id IS NULL
                        AND m.deleted_at IS NULL
                        AND m.sequence > p.read_sequence
                        AND m.author_id != p.user_id
                      LIMIT ${UNREAD_COUNT_CAP}
                   )) AS unread_count,
                (SELECT COUNT(*)
                   FROM message_mentions mm
                  WHERE mm.conversation_id = p.conversation_id
                    AND mm.mentioned_user_id = p.user_id
                    AND mm.root_message_id IS NULL
                    AND mm.sequence > p.read_sequence)
                + (SELECT COUNT(*)
                     FROM thread_participants tp
                     CROSS JOIN message_mentions mm
                       ON mm.conversation_id = tp.conversation_id
                      AND mm.mentioned_user_id = tp.user_id
                      AND mm.root_message_id = tp.root_message_id
                      AND mm.sequence > tp.read_sequence
                    WHERE tp.conversation_id = p.conversation_id
                      AND tp.user_id = p.user_id
                      AND tp.mention_sequence > tp.read_sequence) AS unread_mention_count
                FROM (
                  SELECT
                    v.column1 AS user_id,
                    t.conversation_id,
                    COALESCE(rp.read_sequence, 0) AS read_sequence,
                    COALESCE(rp.read_revision, 0) AS read_revision,
                    COALESCE(rp.unread_revision > 0 AND rp.unread_revision = rp.read_revision, 0) AS marked_unread
                  FROM (VALUES ${viewerRows(batch)}) v
                  CROSS JOIN (SELECT ? AS conversation_id) t
                  LEFT JOIN conversation_read_positions rp
                    ON rp.conversation_id = t.conversation_id AND rp.user_id = v.column1
                ) p`,
      params: [...batch, conversationId],
    }),
  )) {
    states.set(row.user_id, {
      conversationId,
      readSequence: Number(row.read_sequence),
      readRevision: Number(row.read_revision),
      markedUnread: row.marked_unread === 1,
      latestSequence,
      unreadCount: Number(row.unread_count),
      unreadMentionCount: Number(row.unread_mention_count),
    });
  }
  return states;
}

/** Reads one Member's derived Conversation read state (see `readConversationReadStates`). */
export function readConversationReadState(
  sql: DomainSqlStorage,
  conversationId: string,
  viewerUserId: string,
): ConversationReadState {
  return readConversationReadStates(sql, conversationId, [viewerUserId]).get(viewerUserId)!;
}

/**
 * Whether the participant `tp` has an unread Reply: a live one by somebody else
 * after their read position. The first test is that of the partial index
 * `thread_participants_unread_idx`, so no Thread that was read to its newest
 * Reply is looked at.
 */
export const UNREAD_THREAD = `tp.newest_reply_sequence > tp.read_sequence
          AND EXISTS (
            SELECT 1
              FROM messages m
             WHERE m.conversation_id = tp.conversation_id
               AND m.root_message_id = tp.root_message_id
               AND m.sequence > tp.read_sequence
               AND m.deleted_at IS NULL
               AND m.author_id != tp.user_id
          )`;

/**
 * The root IDs of the Threads in one Conversation where the Member has unread
 * Replies, at most `UNREAD_THREADS_CAP` of them.
 */
export function listUnreadThreads(
  sql: DomainSqlStorage,
  conversationId: string,
  userId: string,
): string[] {
  return sql
    .exec<{ root_message_id: string }>(
      `SELECT tp.root_message_id
         FROM thread_participants tp
        WHERE tp.conversation_id = ?
          AND tp.user_id = ?
          AND ${UNREAD_THREAD}
        LIMIT ${UNREAD_THREADS_CAP}`,
      conversationId,
      userId,
    )
    .toArray()
    .map((row) => row.root_message_id);
}

/**
 * Counts unread non-Mention Replies across all Threads the acting Member
 * participates in within one Conversation: non-Tombstone Replies by others
 * after each participated Thread's read position, excluding Replies that
 * directly mention the acting Member (already counted in `unreadMentionCount`)
 * so sidebar/tab-title alert unread counts never double-count.
 */
export function countUnreadConversationThreadReplies(
  sql: DomainSqlStorage,
  conversationId: string,
  viewerUserId: string,
): number {
  const row = sql
    .exec<CountRow>(
      // CROSS JOIN fixes the join order: walk the Member's Threads with a Reply
      // after their read position first, then those Replies. Without statistics
      // SQLite otherwise scans every Message in the Conversation.
      `SELECT COUNT(*) AS count
         FROM thread_participants tp
         CROSS JOIN messages m
           ON m.conversation_id = tp.conversation_id
          AND m.root_message_id = tp.root_message_id
        WHERE tp.conversation_id = ?
          AND tp.user_id = ?
          AND tp.newest_reply_sequence > tp.read_sequence
          AND m.deleted_at IS NULL
          AND m.author_id != ?
          AND m.sequence > tp.read_sequence
          AND NOT EXISTS (
            SELECT 1
              FROM message_mentions mm
             WHERE mm.mentioned_user_id = ?
               AND mm.message_id = m.id
          )`,
      conversationId,
      viewerUserId,
      viewerUserId,
      viewerUserId,
    )
    .toArray()[0];
  return Number(row?.count ?? 0);
}

/**
 * Reads the newest Message sequence in one Thread (the root sequence when there
 * are no Replies, including Tombstoned Replies for ordering/capping), or 0 when
 * the root does not exist in the Conversation.
 */
function readThreadLatestSequence(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
): number {
  // One arm per index: the root by primary key, the Replies by the timeline
  // index. `id = ? OR root_message_id = ?` matches neither index, so SQLite
  // walks the Conversation back from its newest Message instead.
  const row = sql
    .exec<ThreadLatestRow>(
      `SELECT MAX(sequence) AS latest_sequence
         FROM (
           SELECT sequence
             FROM messages
            WHERE id = ? AND conversation_id = ?
           UNION ALL
           SELECT MAX(sequence)
             FROM messages
            WHERE conversation_id = ? AND root_message_id = ?
         )`,
      rootMessageId,
      conversationId,
      conversationId,
      rootMessageId,
    )
    .toArray()[0];
  return Number(row?.latest_sequence ?? 0);
}

/** Whether the Message is a root Message of the Conversation, so a Thread can hang on it. */
export function isThreadRoot(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
): boolean {
  return (
    sql
      .exec<RootRow>(
        `SELECT id
           FROM messages
          WHERE id = ? AND conversation_id = ? AND root_message_id IS NULL`,
        rootMessageId,
        conversationId,
      )
      .toArray().length > 0
  );
}

/** Reads a Member's Thread read position, or null when they are not a participant. */
function readThreadReadPosition(
  sql: DomainSqlStorage,
  rootMessageId: string,
  userId: string,
): ReadPosition | null {
  const row = sql
    .exec<ReadPositionRow>(
      `SELECT read_sequence, unread_revision
         FROM thread_participants
        WHERE root_message_id = ? AND user_id = ?`,
      rootMessageId,
      userId,
    )
    .toArray()[0];
  return toReadPosition(row);
}

type ThreadReadStateRow = {
  user_id: string;
  read_sequence: number;
  read_revision: number;
  marked_unread: number;
  unread_reply_count: number;
  unread_mention_count: number;
};

/**
 * Reads viewer-specific Thread read state for a root Message for several
 * Members in one snapshot: one statement for the Thread's newest sequence plus
 * one statement per batch of Members. Returns one entry per distinct input
 * User. Non-participants get `participant: false`, `readSequence: null`, and
 * zero unread counts; participants get their stored position, the unread
 * Replies by others after it (Tombstones excluded), and the unread Reply
 * Mentions after it. Root Mentions belong to the Conversation and never count
 * here.
 */
export function readThreadReadStates(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
  viewerUserIds: readonly string[],
): Map<string, ThreadReadState> {
  const states = new Map<string, ThreadReadState>();
  if (viewerUserIds.length === 0) {
    return states;
  }
  const latestSequence = readThreadLatestSequence(sql, conversationId, rootMessageId);
  for (const userId of viewerUserIds) {
    states.set(userId, {
      conversationId,
      rootMessageId,
      participant: false,
      readSequence: null,
      readRevision: 0,
      markedUnread: false,
      latestSequence,
      unreadReplyCount: 0,
      unreadMentionCount: 0,
    });
  }
  for (const row of queryInBatches<ThreadReadStateRow, string>(
    sql,
    viewerUserIds,
    (_placeholders, batch) => ({
      query: `SELECT
                tp.user_id,
                tp.read_sequence,
                tp.read_revision,
                (tp.unread_revision > 0 AND tp.unread_revision = tp.read_revision) AS marked_unread,
                (SELECT COUNT(*)
                   FROM messages m
                  WHERE m.conversation_id = t.conversation_id
                    AND m.root_message_id = t.root_message_id
                    AND m.deleted_at IS NULL
                    AND m.author_id != tp.user_id
                    AND m.sequence > tp.read_sequence) AS unread_reply_count,
                (SELECT COUNT(*)
                   FROM message_mentions mm
                  WHERE mm.conversation_id = t.conversation_id
                    AND mm.mentioned_user_id = tp.user_id
                    AND mm.root_message_id = t.root_message_id
                    AND mm.sequence > tp.read_sequence) AS unread_mention_count
                FROM (VALUES ${viewerRows(batch)}) v
                CROSS JOIN (SELECT ? AS conversation_id, ? AS root_message_id) t
                JOIN thread_participants tp
                  ON tp.root_message_id = t.root_message_id AND tp.user_id = v.column1`,
      params: [...batch, conversationId, rootMessageId],
    }),
  )) {
    states.set(row.user_id, {
      conversationId,
      rootMessageId,
      participant: true,
      readSequence: Number(row.read_sequence),
      readRevision: Number(row.read_revision),
      markedUnread: row.marked_unread === 1,
      latestSequence,
      unreadReplyCount: Number(row.unread_reply_count),
      unreadMentionCount: Number(row.unread_mention_count),
    });
  }
  return states;
}

/** Reads one Member's viewer-specific Thread read state (see `readThreadReadStates`). */
export function readThreadReadState(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageId: string,
  viewerUserId: string,
): ThreadReadState {
  return readThreadReadStates(sql, conversationId, rootMessageId, [viewerUserId]).get(viewerUserId)!;
}

export interface ThreadViewerState {
  threadParticipant: boolean;
  unreadReplyCount: number;
}

/**
 * Reads viewer-specific Thread participation and unread Reply counts for a page
 * of root Messages in one Conversation, batched to avoid one query per root.
 * Roots with no participant row for the viewer (or no row in the input) get
 * `threadParticipant: false, unreadReplyCount: 0`.
 */
export function readThreadViewerStates(
  sql: DomainSqlStorage,
  conversationId: string,
  rootMessageIds: readonly string[],
  viewerUserId: string,
): Map<string, ThreadViewerState> {
  const states = new Map<string, ThreadViewerState>();
  const uniqueIds = [...new Set(rootMessageIds)];
  for (const id of uniqueIds) {
    states.set(id, { threadParticipant: false, unreadReplyCount: 0 });
  }
  if (uniqueIds.length === 0) {
    return states;
  }

  const participantReads = new Map<string, number>();
  for (const row of queryInBatches<{ root_message_id: string; read_sequence: number }, string>(
    sql,
    uniqueIds,
    (placeholders, batch) => ({
      // The primary key's own index. Left to choose, SQLite reads every Thread the
      // Member takes part in.
      query: `SELECT root_message_id, read_sequence
                FROM thread_participants INDEXED BY sqlite_autoindex_thread_participants_1
               WHERE user_id = ? AND root_message_id IN (${placeholders})`,
      params: [viewerUserId, ...batch],
    }),
  )) {
    participantReads.set(row.root_message_id, Number(row.read_sequence));
  }
  if (participantReads.size === 0) {
    return states;
  }

  const unreadByRoot = new Map<string, number>();
  for (const row of queryInBatches<{ root_message_id: string; unread_count: number }, string>(
    sql,
    [...participantReads.keys()],
    (placeholders, batch) => ({
      query: `SELECT m.root_message_id AS root_message_id, COUNT(*) AS unread_count
                FROM messages m
                JOIN thread_participants tp
                  ON tp.root_message_id = m.root_message_id
                 AND tp.user_id = ?
               WHERE m.conversation_id = ?
                 AND m.root_message_id IN (${placeholders})
                 AND m.deleted_at IS NULL
                 AND m.author_id != ?
                 AND m.sequence > tp.read_sequence
               GROUP BY m.root_message_id`,
      params: [viewerUserId, conversationId, ...batch, viewerUserId],
    }),
  )) {
    unreadByRoot.set(row.root_message_id, Number(row.unread_count));
  }

  for (const [rootMessageId] of participantReads) {
    states.set(rootMessageId, {
      threadParticipant: true,
      unreadReplyCount: unreadByRoot.get(rootMessageId) ?? 0,
    });
  }
  return states;
}

export interface MarkConversationReadInput {
  actingUserId: string;
  conversationId: string;
  /** Submitted sequence, or null to advance to the newest Message. */
  requestedSequence: number | null;
  /** The newest `readRevision` the sender knew; without one it saw none. */
  seenRevision?: number | null;
}

export type MarkConversationReadResult =
  | {
      status: "ok";
      readState: ConversationReadState;
      changed: boolean;
      /** Refused, because the Member marked something unread that the sender had not seen. */
      stale: boolean;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" };

/**
 * Advances the acting Member's Conversation read position monotonically, capped
 * at the newest Message. An older or already-read submission changes nothing
 * and returns the current state. The caller runs this inside one DO
 * transaction, so the position advance and its derived unread count are atomic.
 */
export function markConversationRead(
  sql: DomainSqlStorage,
  input: MarkConversationReadInput,
  nowMs: number = Date.now(),
): MarkConversationReadResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  const latest = readConversationLatestSequence(sql, input.conversationId);
  if (latest === null) {
    return { status: "not_found" };
  }
  const position = readConversationReadPosition(sql, input.conversationId, input.actingUserId);
  const stale = isStaleRead({
    seenRevision: input.seenRevision ?? null,
    unreadRevision: position?.unreadRevision ?? 0,
  });
  const advance = resolveReadAdvance({
    current: position?.readSequence,
    requested: input.requestedSequence,
    latest,
  });
  const changed = advance.changed && !stale;
  if (changed) {
    const now = new Date(nowMs).toISOString();
    sql.exec(
      `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         read_sequence = excluded.read_sequence,
         read_revision = read_revision + 1,
         updated_at = excluded.updated_at`,
      input.conversationId,
      input.actingUserId,
      advance.sequence,
      now,
    );
  }
  return {
    status: "ok",
    readState: readConversationReadState(sql, input.conversationId, input.actingUserId),
    changed,
    stale,
  };
}

export interface MarkThreadReadInput {
  actingUserId: string;
  conversationId: string;
  rootMessageId: string;
  /** Submitted sequence, or null to advance to the Thread's newest Message. */
  requestedSequence: number | null;
  /** The newest `readRevision` the sender knew; without one it saw none. */
  seenRevision?: number | null;
}

export type MarkThreadReadResult =
  | {
      status: "ok";
      threadState: ThreadReadState;
      changed: boolean;
      /** As in `MarkConversationReadResult`. */
      stale: boolean;
      /**
       * Updated Conversation read state when reading the Thread cleared Reply
       * Mention unread (its `unreadMentionCount` changed), so the Member's other
       * tabs can update sidebar mention badges; otherwise null.
       */
      conversationReadState: ConversationReadState | null;
    }
  | { status: "forbidden" }
  | { status: "not_found" }
  | { status: "member_required" }
  | { status: "thread_not_found" };

/**
 * Advances the acting Member's Thread read position monotonically, capped at
 * the Thread's newest Message. Non-participants receive the read-only
 * non-participant state with no write (`participant: false`, `readSequence:
 * null`, `unreadReplyCount: 0`). Unknown roots, Reply IDs, and roots from other
 * Conversations are all `thread_not_found`, matching Thread reads.
 */
export function markThreadRead(
  sql: DomainSqlStorage,
  input: MarkThreadReadInput,
  nowMs: number = Date.now(),
): MarkThreadReadResult {
  const access = checkConversationAccess(sql, input.conversationId, input.actingUserId);
  if (access.status !== "allowed") {
    return access;
  }
  if (!isThreadRoot(sql, input.conversationId, input.rootMessageId)) {
    return { status: "thread_not_found" };
  }
  const latestSequence = readThreadLatestSequence(sql, input.conversationId, input.rootMessageId);
  const position = readThreadReadPosition(sql, input.rootMessageId, input.actingUserId);
  if (position === null) {
    return {
      status: "ok",
      threadState: readThreadReadState(
        sql,
        input.conversationId,
        input.rootMessageId,
        input.actingUserId,
      ),
      changed: false,
      stale: false,
      conversationReadState: null,
    };
  }
  const conversationBefore = readConversationReadState(
    sql,
    input.conversationId,
    input.actingUserId,
  );
  const stale = isStaleRead({
    seenRevision: input.seenRevision ?? null,
    unreadRevision: position.unreadRevision,
  });
  const advance = resolveReadAdvance({
    current: position.readSequence,
    requested: input.requestedSequence,
    latest: latestSequence,
  });
  const changed = advance.changed && !stale;
  if (changed) {
    sql.exec(
      `UPDATE thread_participants
          SET read_sequence = ?, read_revision = read_revision + 1, updated_at = ?
        WHERE root_message_id = ? AND user_id = ?`,
      advance.sequence,
      new Date(nowMs).toISOString(),
      input.rootMessageId,
      input.actingUserId,
    );
  }
  const conversationAfter =
    changed
      ? readConversationReadState(sql, input.conversationId, input.actingUserId)
      : conversationBefore;
  return {
    status: "ok",
    threadState: readThreadReadState(
      sql,
      input.conversationId,
      input.rootMessageId,
      input.actingUserId,
    ),
    changed,
    stale,
    conversationReadState:
      conversationAfter.unreadMentionCount !== conversationBefore.unreadMentionCount
        ? conversationAfter
        : null,
  };
}

/**
 * Initializes a Conversation read position at the newest sequence, replacing
 * any existing position (which is always at or below the newest sequence, so
 * the write never moves it back). Used when a Member joins or is added to a
 * Channel, when a Channel is created, and when a Member rejoins a Channel they
 * previously left. The caller must have already written the membership row.
 */
export function initializeConversationReadPosition(
  sql: DomainSqlStorage,
  conversationId: string,
  userId: string,
  nowMs: number = Date.now(),
): void {
  const latest = readConversationLatestSequence(sql, conversationId);
  if (latest === null) {
    return;
  }
  sql.exec(
    `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(conversation_id, user_id) DO UPDATE SET
       read_sequence = excluded.read_sequence,
       read_revision = read_revision + 1,
       updated_at = excluded.updated_at`,
    conversationId,
    userId,
    latest,
    new Date(nowMs).toISOString(),
  );
}

/**
 * Ensures a Conversation read position exists at the newest sequence without
 * moving an existing position. Used when `#general` membership is ensured on
 * setup, invite acceptance, and Membership reactivation: existing positions
 * (including those preserved across deactivation) stay intact, while a
 * membership created without a position starts at newest so prior history is
 * visible but not Unread.
 */
export function ensureConversationReadPosition(
  sql: DomainSqlStorage,
  conversationId: string,
  userId: string,
  nowMs: number = Date.now(),
): void {
  const latest = readConversationLatestSequence(sql, conversationId);
  if (latest === null) {
    return;
  }
  sql.exec(
    `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(conversation_id, user_id) DO NOTHING`,
    conversationId,
    userId,
    latest,
    new Date(nowMs).toISOString(),
  );
}

export interface RegisterThreadParticipantInput {
  rootMessageId: string;
  conversationId: string;
  userId: string;
  source: "root_author" | "reply_author" | "mention";
  /**
   * Initial Thread read position. Root authors pass the root sequence, Reply
   * authors their own Reply sequence, and ticket 17 mention-created
   * participants the sequence immediately before the mentioning Message
   * (`mentionParticipantReadSequence`).
   */
  readSequence: number;
  nowMs?: number;
}

/**
 * Registers one Thread participant at an initial read position and returns
 * whether a new row was written. An existing participant is never moved
 * backward or re-initialized: root authors keep the root position even after
 * they Reply, Reply authors keep their first Reply position, and an advanced
 * Thread read position survives later Replies. Callers run this in the same DO
 * transaction as the Message write.
 */
export function registerThreadParticipant(
  sql: DomainSqlStorage,
  input: RegisterThreadParticipantInput,
): boolean {
  const existing = readThreadReadPosition(sql, input.rootMessageId, input.userId);
  if (existing !== null) {
    return false;
  }
  const now = new Date(input.nowMs ?? Date.now()).toISOString();
  sql.exec(
    `INSERT INTO thread_participants (
       root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.rootMessageId,
    input.conversationId,
    input.userId,
    input.source,
    input.readSequence,
    now,
    now,
  );
  return true;
}
