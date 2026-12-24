/**
 * Application-owned SQLite schema migrations for the Workspace Durable Object.
 *
 * workerd never migrates stored Durable Object state, so the application owns
 * every schema change. Migrations are an ordered, contiguous list starting at
 * version 1; the runner in `workspace.ts` applies the pending ones inside a
 * synchronous SQLite transaction and records them in `schema_migrations`.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export class MigrationPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationPlanError";
  }
}

/**
 * Search key layout (Migration 18): key = (SEARCH_KEY_CEILING_MS - ms) *
 * SEARCH_KEY_SLOTS + slot, with ms clamped to 0..SEARCH_KEY_CEILING_MS. The
 * largest key, at ms 0 and slot 1023, is exactly 2^53 - 1.
 */
export const SEARCH_KEY_SLOTS = 1024;
export const SEARCH_KEY_CEILING_MS = 8_796_093_022_207;

/** SQL for the first key of a created_at column's block, or NULL if SQLite cannot read it. */
export function searchKeyBlock(createdAt: string): string {
  const ms = `CAST(round(unixepoch(${createdAt}, 'subsec') * 1000) AS INTEGER)`;
  return `((${SEARCH_KEY_CEILING_MS} - min(max(${ms}, 0), ${SEARCH_KEY_CEILING_MS})) * ${SEARCH_KEY_SLOTS})`;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "baseline",
    statements: [
      `CREATE TABLE app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 2,
    name: "identity_sessions_and_general_channel",
    statements: [
      // Deployment setup state: the hash of the current one-time setup token
      // (never the raw token) and when setup was completed. Whether a Workspace
      // exists is derived from the singleton workspace row.
      `CREATE TABLE setup_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        token_hash TEXT,
        token_issued_at TEXT,
        completed_at TEXT,
        updated_at TEXT NOT NULL
      )`,

      // Singleton Workspace. The row is the source of truth for "setup complete".
      `CREATE TABLE workspace (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,

      // Users are never hard-deleted, and email/handle are immutable because
      // they are stable identity and @mention targets. Both are stored lowercase.
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
        handle TEXT NOT NULL UNIQUE CHECK (
          handle = lower(handle)
          AND length(handle) BETWEEN 2 AND 32
          AND handle NOT GLOB '*[^a-z0-9_-]*'
        ),
        display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TRIGGER users_identity_immutable
      BEFORE UPDATE OF email, handle ON users
      WHEN NEW.email != OLD.email OR NEW.handle != OLD.handle
      BEGIN
        SELECT RAISE(ABORT, 'users.email and users.handle are immutable');
      END`,
      `CREATE TRIGGER users_no_delete
      BEFORE DELETE ON users
      BEGIN
        SELECT RAISE(ABORT, 'users cannot be deleted');
      END`,

      // A User's single relationship to the Workspace. Exactly one active Admin
      // must remain; that invariant is enforced in application transactions.
      `CREATE TABLE memberships (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        workspace_id TEXT NOT NULL REFERENCES workspace(id),
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        status TEXT NOT NULL CHECK (status IN ('active', 'deactivated')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,

      // Server-side sessions. Only the SHA-256 hash of the opaque session token
      // is stored; the raw token exists only in the client's HttpOnly cookie.
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE INDEX sessions_user_id_idx ON sessions(user_id)`,
      `CREATE INDEX sessions_expires_at_idx ON sessions(expires_at)`,

      // A Conversation is the shared identity for a Channel or DM and owns the
      // monotonic per-Conversation Message sequence counter.
      `CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm')),
        last_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
        created_at TEXT NOT NULL
      )`,
      `CREATE TRIGGER conversations_kind_immutable
      BEFORE UPDATE OF id, kind ON conversations
      WHEN NEW.id != OLD.id OR NEW.kind != OLD.kind
      BEGIN
        SELECT RAISE(ABORT, 'conversation id and kind are immutable');
      END`,

      // Channels never change name or visibility and are never archived or
      // deleted. `general` is reserved and can only exist as the single public
      // #general Channel.
      `CREATE TABLE channels (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
        slug TEXT NOT NULL UNIQUE CHECK (
          slug = lower(slug)
          AND length(slug) BETWEEN 1 AND 50
          AND slug NOT GLOB '*[^a-z0-9-]*'
        ),
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
        is_general INTEGER NOT NULL DEFAULT 0 CHECK (is_general IN (0, 1)),
        created_at TEXT NOT NULL,
        CHECK (
          (is_general = 1 AND slug = 'general' AND visibility = 'public')
          OR (is_general = 0 AND slug != 'general')
        )
      )`,
      `CREATE UNIQUE INDEX channels_general_singleton_idx ON channels(is_general) WHERE is_general = 1`,
      `CREATE TRIGGER channels_immutable
      BEFORE UPDATE ON channels
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be modified after creation');
      END`,
      `CREATE TRIGGER channels_no_delete
      BEFORE DELETE ON channels
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be deleted');
      END`,

      // Channel membership is the access boundary for Channel content. #general
      // membership is auto-maintained and cannot be removed.
      `CREATE TABLE channel_members (
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        joined_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, user_id)
      )`,
      `CREATE INDEX channel_members_user_id_idx ON channel_members(user_id)`,
      `CREATE TRIGGER channel_members_general_no_delete
      BEFORE DELETE ON channel_members
      WHEN (SELECT is_general FROM channels WHERE conversation_id = OLD.conversation_id) = 1
      BEGIN
        SELECT RAISE(ABORT, '#general membership cannot be removed');
      END`,

      // Fixed-window throttling state for credential and token endpoints.
      `CREATE TABLE rate_limit_buckets (
        bucket TEXT PRIMARY KEY,
        window_started_at TEXT NOT NULL,
        attempts INTEGER NOT NULL CHECK (attempts >= 0),
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 3,
    name: "invitations",
    statements: [
      // Email-bound, single-use invites created by an Admin with a 7-day
      // expiry. Only the SHA-256 hash of the raw invite token is stored; the
      // raw token is shown once in the invite URL fragment and never persisted
      // or listed. Status (pending/used/revoked/expired) is derived from the
      // timestamps, so there is no mutable status column that can drift.
      `CREATE TABLE invites (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
        token_hash TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by TEXT REFERENCES users(id),
        revoked_at TEXT,
        revoked_by TEXT REFERENCES users(id),
        CHECK (
          (used_at IS NULL AND used_by IS NULL)
          OR (used_at IS NOT NULL AND used_by IS NOT NULL)
        ),
        CHECK (
          (revoked_at IS NULL AND revoked_by IS NULL)
          OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
        ),
        CHECK (used_at IS NULL OR revoked_at IS NULL)
      )`,
      `CREATE INDEX invites_email_idx ON invites(email)`,
      `CREATE INDEX invites_expires_at_idx ON invites(expires_at)`,
      `CREATE INDEX invites_created_at_idx ON invites(created_at)`,
      // Identity of an invite is fixed at creation; only consumption and
      // revocation metadata may ever be written.
      `CREATE TRIGGER invites_identity_immutable
      BEFORE UPDATE OF id, email, token_hash, created_by, created_at, expires_at ON invites
      WHEN NEW.id != OLD.id
        OR NEW.email != OLD.email
        OR NEW.token_hash != OLD.token_hash
        OR NEW.created_by != OLD.created_by
        OR NEW.created_at != OLD.created_at
        OR NEW.expires_at != OLD.expires_at
      BEGIN
        SELECT RAISE(ABORT, 'invites identity fields are immutable');
      END`,
      // A used or revoked invite is terminal and cannot be consumed or revoked
      // again, enforcing single use at the storage layer as well.
      `CREATE TRIGGER invites_terminal_state
      BEFORE UPDATE OF used_at, used_by, revoked_at, revoked_by ON invites
      WHEN OLD.used_at IS NOT NULL OR OLD.revoked_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'used or revoked invites cannot be modified');
      END`,
      `CREATE TRIGGER invites_no_delete
      BEFORE DELETE ON invites
      BEGIN
        SELECT RAISE(ABORT, 'invites cannot be deleted');
      END`,
    ],
  },
  {
    version: 4,
    name: "password_resets",
    statements: [
      // Admin-created, single-use password-reset links bound to one User with a
      // 7-day expiry. Only the SHA-256 hash of the raw reset token is stored;
      // the raw token is shown once in the reset URL fragment and never
      // persisted or listed. Status (pending/used/revoked/expired) is derived
      // from the timestamps, so there is no mutable status column that can
      // drift. Creating a new reset link or deactivating the Membership revokes
      // any pending links for that User.
      `CREATE TABLE password_resets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        token_hash TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT,
        revoked_by TEXT REFERENCES users(id),
        CHECK (
          (revoked_at IS NULL AND revoked_by IS NULL)
          OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL)
        ),
        CHECK (used_at IS NULL OR revoked_at IS NULL)
      )`,
      `CREATE INDEX password_resets_user_id_idx ON password_resets(user_id)`,
      `CREATE INDEX password_resets_expires_at_idx ON password_resets(expires_at)`,
      `CREATE INDEX password_resets_created_at_idx ON password_resets(created_at)`,
      // Identity and binding of a reset link are fixed at creation; only
      // consumption and revocation metadata may ever be written.
      `CREATE TRIGGER password_resets_identity_immutable
      BEFORE UPDATE OF id, user_id, token_hash, created_by, created_at, expires_at ON password_resets
      WHEN NEW.id != OLD.id
        OR NEW.user_id != OLD.user_id
        OR NEW.token_hash != OLD.token_hash
        OR NEW.created_by != OLD.created_by
        OR NEW.created_at != OLD.created_at
        OR NEW.expires_at != OLD.expires_at
      BEGIN
        SELECT RAISE(ABORT, 'password_resets identity fields are immutable');
      END`,
      // A used or revoked reset link is terminal and cannot be consumed or
      // revoked again, enforcing single use at the storage layer as well.
      `CREATE TRIGGER password_resets_terminal_state
      BEFORE UPDATE OF used_at, revoked_at, revoked_by ON password_resets
      WHEN OLD.used_at IS NOT NULL OR OLD.revoked_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'used or revoked password resets cannot be modified');
      END`,
      `CREATE TRIGGER password_resets_no_delete
      BEFORE DELETE ON password_resets
      BEGIN
        SELECT RAISE(ABORT, 'password resets cannot be deleted');
      END`,
    ],
  },
  {
    version: 5,
    name: "messages",
    statements: [
      // Root Messages and (from ticket 11) Replies. Every Message belongs to one
      // Conversation and one author, has a monotonic per-Conversation sequence
      // assigned inside the Workspace DO transaction, and carries the sender's
      // client idempotency key. `root_message_id`, `edited_at`, and `deleted_at`
      // reserve the stable shape for Threads, edits, and Tombstones without
      // rewriting this migration; they stay null until those tickets land.
      // Body length uses SQLite's code-point count, matching the shared 10,000
      // character limit; empty bodies remain representable for Attachment-only
      // Messages in ticket 13 while ticket 08 enforces non-empty text in the API.
      `CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        author_id TEXT NOT NULL REFERENCES users(id),
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        body TEXT NOT NULL CHECK (length(body) <= 10000),
        client_message_id TEXT NOT NULL CHECK (length(client_message_id) BETWEEN 1 AND 128),
        root_message_id TEXT REFERENCES messages(id),
        created_at TEXT NOT NULL,
        edited_at TEXT,
        deleted_at TEXT,
        UNIQUE (conversation_id, sequence),
        UNIQUE (author_id, client_message_id),
        CHECK (root_message_id IS NULL OR root_message_id != id)
      )`,
      // Main-timeline pages filter to roots in one Conversation and order by
      // sequence; the same index serves Thread Reply pages once ticket 11 lands.
      `CREATE INDEX messages_timeline_idx ON messages(conversation_id, root_message_id, sequence)`,
      // Conversation identity and ordering fields are immutable. Only content,
      // edit metadata, and deletion metadata may change in later tickets.
      `CREATE TRIGGER messages_identity_immutable
      BEFORE UPDATE OF id, conversation_id, author_id, sequence, client_message_id, root_message_id, created_at ON messages
      WHEN NEW.id != OLD.id
        OR NEW.conversation_id != OLD.conversation_id
        OR NEW.author_id != OLD.author_id
        OR NEW.sequence != OLD.sequence
        OR NEW.client_message_id != OLD.client_message_id
        OR NEW.root_message_id IS NOT OLD.root_message_id
        OR NEW.created_at != OLD.created_at
      BEGIN
        SELECT RAISE(ABORT, 'messages identity fields are immutable');
      END`,
      // A Reply must reference an existing root Message in the same Conversation;
      // this also enforces the single-level Thread rule at the storage layer.
      `CREATE TRIGGER messages_root_reference_valid
      BEFORE INSERT ON messages
      WHEN NEW.root_message_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
            FROM messages
           WHERE id = NEW.root_message_id
             AND conversation_id = NEW.conversation_id
             AND root_message_id IS NULL
        )
      BEGIN
        SELECT RAISE(ABORT, 'messages.root_message_id must reference a root Message in the same conversation');
      END`,
      // Messages are retained indefinitely: edits and deletions change content
      // and Tombstone metadata in place rather than removing rows.
      `CREATE TRIGGER messages_no_delete
      BEFORE DELETE ON messages
      BEGIN
        SELECT RAISE(ABORT, 'messages cannot be deleted');
      END`,
      // The per-Conversation sequence counter is monotonic; sequence assignment
      // and Message insertion happen in one Workspace DO transaction.
      `CREATE TRIGGER conversations_last_sequence_monotonic
      BEFORE UPDATE OF last_sequence ON conversations
      WHEN NEW.last_sequence < OLD.last_sequence
      BEGIN
        SELECT RAISE(ABORT, 'conversations.last_sequence cannot decrease');
      END`,
    ],
  },
  {
    version: 6,
    name: "direct_messages",
    statements: [
      // Fixed 1:1 DM participants. A DM Conversation has exactly two distinct
      // Users, stored canonically as the lower and higher User ID so an
      // unordered pair has one representation and one unique DM Conversation.
      // `conversations.kind = 'dm'` is the shared Conversation identity; this
      // row is the DM's access boundary. Participants are fixed and retained:
      // there is no update, no delete, no leave, and no group DM.
      `CREATE TABLE dm_conversations (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
        user_low_id TEXT NOT NULL REFERENCES users(id),
        user_high_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        CHECK (user_low_id < user_high_id),
        UNIQUE (user_low_id, user_high_id)
      )`,
      `CREATE INDEX dm_conversations_user_low_idx ON dm_conversations(user_low_id)`,
      `CREATE INDEX dm_conversations_user_high_idx ON dm_conversations(user_high_id)`,
      // A DM participant row requires a DM Conversation and two existing Users.
      `CREATE TRIGGER dm_conversations_requires_dm_conversation
      BEFORE INSERT ON dm_conversations
      WHEN NOT EXISTS (
        SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND kind = 'dm'
      )
      BEGIN
        SELECT RAISE(ABORT, 'dm_conversations requires a dm Conversation');
      END`,
      `CREATE TRIGGER dm_conversations_requires_users
      BEFORE INSERT ON dm_conversations
      WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_low_id)
        OR NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_high_id)
      BEGIN
        SELECT RAISE(ABORT, 'dm_conversations requires two existing Users');
      END`,
      // The participant pair is fixed at creation and retained forever; DMs
      // cannot be left, hidden, or closed in v1.
      `CREATE TRIGGER dm_conversations_immutable
      BEFORE UPDATE ON dm_conversations
      BEGIN
        SELECT RAISE(ABORT, 'dm_conversations cannot be modified after creation');
      END`,
      `CREATE TRIGGER dm_conversations_no_delete
      BEFORE DELETE ON dm_conversations
      BEGIN
        SELECT RAISE(ABORT, 'dm_conversations cannot be deleted');
      END`,
      // A DM Conversation can only contain Messages once its fixed participant
      // pair exists, so no DM content can exist without exactly two participants.
      `CREATE TRIGGER messages_dm_requires_participants
      BEFORE INSERT ON messages
      WHEN (SELECT kind FROM conversations WHERE id = NEW.conversation_id) = 'dm'
        AND NOT EXISTS (
          SELECT 1 FROM dm_conversations WHERE conversation_id = NEW.conversation_id
        )
      BEGIN
        SELECT RAISE(ABORT, 'messages in a dm Conversation require DM participants');
      END`,
    ],
  },
  {
    version: 7,
    name: "thread_metadata_version",
    statements: [
      // Monotonic revision for each root Message's derived Thread metadata.
      // `replyCount`, `lastReplyAt`, and `lastReplyAuthor` are computed from
      // non-Tombstone Replies (ticket 12), so deleting a Reply can lower the
      // count; clients order snapshots and realtime `rootThread` updates by
      // this version instead of assuming counts only increase. Every Reply
      // creation and deletion increments the root's counter in the same DO
      // transaction as the Reply write. Roots start at 0; the `messages`
      // identity-immutable trigger does not cover this column, so only this
      // counter may change without touching identity, ordering, or content.
      `ALTER TABLE messages ADD COLUMN thread_version INTEGER NOT NULL DEFAULT 0 CHECK (thread_version >= 0)`,
    ],
  },
  {
    version: 8,
    name: "attachments",
    statements: [
      // Attachment metadata. Bytes live only in local R2 under an opaque random
      // object key (`object_key`), never in SQLite and never derived from the
      // original filename. A row starts `pending` (owned by its uploader, no
      // Conversation or Message link) and is claimed atomically into an
      // `attached` row with a Conversation, Message, and 0-9 display position
      // when its uploader sends a Message. Pending rows expire after 24 hours
      // (configurable deployment TTL) and are removed by the DO maintenance
      // alarm. Attached rows are removed when their Message is Tombstoned.
      `CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        uploader_id TEXT NOT NULL REFERENCES users(id),
        object_key TEXT NOT NULL UNIQUE,
        filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
        content_type TEXT NOT NULL CHECK (length(content_type) BETWEEN 1 AND 200),
        byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 26214400),
        status TEXT NOT NULL CHECK (status IN ('pending', 'attached')),
        conversation_id TEXT REFERENCES conversations(id),
        message_id TEXT REFERENCES messages(id),
        position INTEGER CHECK (position IS NULL OR (position BETWEEN 0 AND 9)),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attached_at TEXT,
        CHECK (
          (status = 'pending'
            AND conversation_id IS NULL
            AND message_id IS NULL
            AND position IS NULL
            AND attached_at IS NULL)
          OR
          (status = 'attached'
            AND conversation_id IS NOT NULL
            AND message_id IS NOT NULL
            AND position IS NOT NULL
            AND attached_at IS NOT NULL)
        )
      )`,
      // Pending expiry sweeps select pending rows by expiry; Message reads and
      // Tombstone cleanup select attached rows by Message and position.
      `CREATE INDEX attachments_pending_expiry_idx ON attachments(status, expires_at)`,
      `CREATE INDEX attachments_message_position_idx ON attachments(message_id, position)`,
      `CREATE INDEX attachments_uploader_idx ON attachments(uploader_id)`,
      `CREATE UNIQUE INDEX attachments_message_position_unique_idx
        ON attachments(message_id, position)
        WHERE message_id IS NOT NULL`,
      // Identity and byte-storage fields are fixed at upload; only the pending
      // -> attached claim transition may change link and state columns.
      `CREATE TRIGGER attachments_identity_immutable
      BEFORE UPDATE OF id, uploader_id, object_key, filename, content_type, byte_size, created_at, expires_at ON attachments
      WHEN NEW.id != OLD.id
        OR NEW.uploader_id != OLD.uploader_id
        OR NEW.object_key != OLD.object_key
        OR NEW.filename != OLD.filename
        OR NEW.content_type != OLD.content_type
        OR NEW.byte_size != OLD.byte_size
        OR NEW.created_at != OLD.created_at
        OR NEW.expires_at != OLD.expires_at
      BEGIN
        SELECT RAISE(ABORT, 'attachments identity fields are immutable');
      END`,
      // Once claimed, an Attachment is immutable: later edits cannot change its
      // Message, Conversation, position, or metadata. Deleting the row (on
      // Message Tombstone or pending expiry) is the only way it leaves.
      `CREATE TRIGGER attachments_attached_immutable
      BEFORE UPDATE ON attachments
      WHEN OLD.status = 'attached'
      BEGIN
        SELECT RAISE(ABORT, 'attached attachments cannot be modified');
      END`,
      // A claim must target a live Message in the same Conversation; a
      // Tombstoned or cross-Conversation target is rejected at the storage layer.
      `CREATE TRIGGER attachments_claim_target_valid
      BEFORE UPDATE OF status ON attachments
      WHEN NEW.status = 'attached'
        AND NOT EXISTS (
          SELECT 1
            FROM messages m
           WHERE m.id = NEW.message_id
             AND m.conversation_id = NEW.conversation_id
             AND m.deleted_at IS NULL
        )
      BEGIN
        SELECT RAISE(ABORT, 'attachments must attach to a live Message in the same conversation');
      END`,
      // At most 10 Attachments per Message, enforced independently of the API
      // limit. The UPDATE being checked is for a pending row not yet counted.
      `CREATE TRIGGER attachments_message_limit
      BEFORE UPDATE OF status, message_id ON attachments
      WHEN NEW.status = 'attached'
        AND (SELECT COUNT(*) FROM attachments WHERE message_id = NEW.message_id) >= 10
      BEGIN
        SELECT RAISE(ABORT, 'a Message can have at most 10 Attachments');
      END`,
      // Pending-cleanup queue for R2 objects whose metadata has been removed
      // (pending expiry, Message Tombstone, or an abandoned upload). R2 cannot
      // join the SQLite transaction, so the object key is recorded in the same
      // transaction that removes metadata; the Workspace DO then deletes the
      // object and removes the queue row on success, retrying failed deletes on
      // its alarm (at the maintenance sweep cadence, never waiting 24 hours).
      `CREATE TABLE attachment_cleanup (
        object_key TEXT PRIMARY KEY,
        attachment_id TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('expired', 'message_deleted', 'abandoned')),
        queued_at TEXT NOT NULL
      )`,
      `CREATE INDEX attachment_cleanup_queued_at_idx ON attachment_cleanup(queued_at)`,
    ],
  },
  {
    version: 9,
    name: "message_reactions",
    statements: [
      // Monotonic revision for each Message's derived Reaction summary, mirroring
      // `thread_version`. Every successful Reaction add/remove increments it in
      // the same DO transaction as the Reaction write, so clients can order
      // snapshots and realtime `reaction.updated` events and never regress a
      // newer summary from a stale fetch or late event. Rows start at 0; a
      // Tombstone keeps the last revision while clearing its Reactions.
      `ALTER TABLE messages ADD COLUMN reactions_version INTEGER NOT NULL DEFAULT 0 CHECK (reactions_version >= 0)`,

      // One Reaction per (Message, User, Unicode emoji) tuple. Multiple distinct
      // emoji per User per Message are allowed; a User toggles only their own
      // row. `conversation_id` denormalizes the Message's Conversation so the
      // access boundary is explicit and indexed; triggers keep it consistent
      // with the Message, forbid Reactions on Tombstoned Messages, and make
      // rows immutable (Reactions are only inserted or deleted). Custom emoji
      // are never stored: the route validates the Unicode emoji rule and the
      // CHECK bounds emoji length at the storage layer.
      `CREATE TABLE message_reactions (
        message_id TEXT NOT NULL REFERENCES messages(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        emoji TEXT NOT NULL CHECK (length(emoji) BETWEEN 1 AND 32),
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id, emoji)
      )`,
      `CREATE INDEX message_reactions_conversation_idx ON message_reactions(conversation_id, message_id)`,
      `CREATE INDEX message_reactions_user_id_idx ON message_reactions(user_id)`,
      // Reactions belong only to live Messages: a Tombstone exposes no
      // Reactions, and the application clears existing rows inside the same
      // Tombstone transaction via `removeMessageRelations`.
      `CREATE TRIGGER message_reactions_require_live_message
      BEFORE INSERT ON message_reactions
      WHEN NOT EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.message_id AND deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_reactions require a live Message');
      END`,
      // The denormalized Conversation must always match the Message's own.
      `CREATE TRIGGER message_reactions_conversation_matches
      BEFORE INSERT ON message_reactions
      WHEN NOT EXISTS (
        SELECT 1
          FROM messages
         WHERE id = NEW.message_id AND conversation_id = NEW.conversation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_reactions.conversation_id must match the Message conversation');
      END`,
      // A Reaction tuple is fixed at creation; removing and re-adding creates a
      // new row with a new creation time.
      `CREATE TRIGGER message_reactions_immutable
      BEFORE UPDATE ON message_reactions
      BEGIN
        SELECT RAISE(ABORT, 'message_reactions rows are immutable');
      END`,
    ],
  },
  {
    version: 10,
    name: "read_state_and_thread_participants",
    statements: [
      // Per-User, per-Conversation read position: the highest Conversation
      // sequence the Member has marked read. Unread state is always derived
      // from this position, Message authorship, and Tombstone state; no
      // mutable unread counters are stored. A missing row means position 0.
      `CREATE TABLE conversation_read_positions (
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        read_sequence INTEGER NOT NULL DEFAULT 0 CHECK (read_sequence >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, user_id)
      )`,
      `CREATE INDEX conversation_read_positions_user_id_idx ON conversation_read_positions(user_id)`,
      // Positions are monotonic: an older submission can never move a read
      // position backward, even if a caller bypasses the application logic.
      `CREATE TRIGGER conversation_read_positions_monotonic
      BEFORE UPDATE OF read_sequence ON conversation_read_positions
      WHEN NEW.read_sequence < OLD.read_sequence
      BEGIN
        SELECT RAISE(ABORT, 'conversation read position cannot move backward');
      END`,
      // Positions are capped at the Conversation's newest Message sequence.
      `CREATE TRIGGER conversation_read_positions_capped_insert
      BEFORE INSERT ON conversation_read_positions
      WHEN NEW.read_sequence > (
        SELECT last_sequence FROM conversations WHERE id = NEW.conversation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'conversation read position cannot exceed the newest Message');
      END`,
      `CREATE TRIGGER conversation_read_positions_capped_update
      BEFORE UPDATE OF read_sequence ON conversation_read_positions
      WHEN NEW.read_sequence > (
        SELECT last_sequence FROM conversations WHERE id = NEW.conversation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'conversation read position cannot exceed the newest Message');
      END`,

      // Per-Thread participation and Thread read position. A Participant is a
      // root author, a Reply author, or (from ticket 17) a Member mentioned in
      // the Thread; non-participants can read a Thread but have no row, no
      // unread Reply count, and no indicator. `source` records how the Member
      // became a participant so ticket 17 can add mention-created participants
      // initialized immediately before the mentioning Message. `read_sequence`
      // starts at the root sequence for root authors, at the author's own Reply
      // sequence for Reply authors, and is advanced only monotonically and
      // capped at the Thread's newest Message.
      `CREATE TABLE thread_participants (
        root_message_id TEXT NOT NULL REFERENCES messages(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        user_id TEXT NOT NULL REFERENCES users(id),
        source TEXT NOT NULL CHECK (source IN ('root_author', 'reply_author', 'mention')),
        read_sequence INTEGER NOT NULL CHECK (read_sequence >= 0),
        joined_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (root_message_id, user_id)
      )`,
      `CREATE INDEX thread_participants_user_id_idx ON thread_participants(user_id)`,
      `CREATE INDEX thread_participants_conversation_idx ON thread_participants(conversation_id, root_message_id)`,
      // A participant row must target a root Message in the same Conversation
      // (never a Reply, a Message from another Conversation, or a missing row).
      `CREATE TRIGGER thread_participants_root_valid
      BEFORE INSERT ON thread_participants
      WHEN NOT EXISTS (
        SELECT 1
          FROM messages m
         WHERE m.id = NEW.root_message_id
           AND m.conversation_id = NEW.conversation_id
           AND m.root_message_id IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'thread_participants.root_message_id must reference a root Message in the same conversation');
      END`,
      // Participation identity is fixed at creation; only the read position and
      // updated timestamp may change as the participant reads the Thread.
      `CREATE TRIGGER thread_participants_identity_immutable
      BEFORE UPDATE OF root_message_id, conversation_id, user_id, joined_at ON thread_participants
      WHEN NEW.root_message_id != OLD.root_message_id
        OR NEW.conversation_id != OLD.conversation_id
        OR NEW.user_id != OLD.user_id
        OR NEW.joined_at != OLD.joined_at
      BEGIN
        SELECT RAISE(ABORT, 'thread_participants identity fields are immutable');
      END`,
      // Thread read positions never move backward.
      `CREATE TRIGGER thread_participants_read_sequence_monotonic
      BEFORE UPDATE OF read_sequence ON thread_participants
      WHEN NEW.read_sequence < OLD.read_sequence
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot move backward');
      END`,
      // Thread read positions are capped at the Thread's newest Message (the
      // newest Reply, or the root when there are no Replies; Tombstoned
      // Replies remain Messages for ordering and capping).
      `CREATE TRIGGER thread_participants_read_capped_insert
      BEFORE INSERT ON thread_participants
      WHEN NEW.read_sequence > (
        SELECT MAX(m.sequence)
          FROM messages m
         WHERE m.conversation_id = NEW.conversation_id
           AND (m.id = NEW.root_message_id OR m.root_message_id = NEW.root_message_id)
      )
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot exceed the newest Message in the Thread');
      END`,
      `CREATE TRIGGER thread_participants_read_capped_update
      BEFORE UPDATE OF read_sequence ON thread_participants
      WHEN NEW.read_sequence > (
        SELECT MAX(m.sequence)
          FROM messages m
         WHERE m.conversation_id = NEW.conversation_id
           AND (m.id = NEW.root_message_id OR m.root_message_id = NEW.root_message_id)
      )
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot exceed the newest Message in the Thread');
      END`,

      // Backfill: existing Channel memberships start at the newest sequence so
      // prior history is visible but not Unread after upgrading.
      `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
      SELECT
        cm.conversation_id,
        cm.user_id,
        c.last_sequence,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM channel_members cm
      JOIN conversations c ON c.id = cm.conversation_id`,
      // Backfill: existing DM participants (both sides of the fixed pair) start
      // at the newest sequence so pre-feature DM history is not Unread. DMs
      // created after this migration follow the creator-at-first-Message and
      // recipient-unread rule instead.
      `INSERT INTO conversation_read_positions (conversation_id, user_id, read_sequence, updated_at)
      SELECT
        p.conversation_id,
        p.user_id,
        c.last_sequence,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM (
        SELECT conversation_id, user_low_id AS user_id FROM dm_conversations
        UNION
        SELECT conversation_id, user_high_id AS user_id FROM dm_conversations
      ) p
      JOIN conversations c ON c.id = p.conversation_id`,
      // Backfill Thread participants: every existing root author starts at the
      // root sequence (including Tombstoned roots and roots with no Replies).
      `INSERT INTO thread_participants (
        root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at
      )
      SELECT
        m.id,
        m.conversation_id,
        m.author_id,
        'root_author',
        m.sequence,
        m.created_at,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM messages m
      WHERE m.root_message_id IS NULL`,
      // Backfill Thread participants: every existing Reply author starts at
      // their earliest own Reply sequence (earlier Replies are not newly
      // Unread; later Replies are). Root authors are already participants and
      // keep the earlier root position; a Member who replied multiple times
      // keeps the first Reply position so replies that arrived between their
      // own Replies remain Unread.
      `INSERT INTO thread_participants (
        root_message_id, conversation_id, user_id, source, read_sequence, joined_at, updated_at
      )
      SELECT
        m.root_message_id,
        m.conversation_id,
        m.author_id,
        'reply_author',
        MIN(m.sequence),
        MIN(m.created_at),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM messages m
      WHERE m.root_message_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
            FROM thread_participants tp
           WHERE tp.root_message_id = m.root_message_id
             AND tp.user_id = m.author_id
        )
      GROUP BY m.root_message_id, m.conversation_id, m.author_id`,
    ],
  },
  {
    version: 11,
    name: "message_mentions",
    statements: [
      // Structured direct Mentions: one row per (Message, mentioned Member).
      // Rows are resolved inside the Message send/edit transaction from direct
      // `@handle` tokens, only for active Members with access to the
      // Conversation; unknown, inactive, non-member, and reserved channel-wide
      // handles create no row and stay plain text. `conversation_id`
      // denormalizes the Message's Conversation so Mention reads and future
      // Mentions-view queries can enforce the Conversation access boundary
      // through an explicit indexed column. Editing a Message replaces its rows
      // atomically through `reconcileMessageRelations`; Tombstoning deletes them
      // through `removeMessageRelations`. Ticket 17 builds the Mentions view,
      // unread Mentions, and mention-based Thread participation on these rows;
      // this migration stores no derived unread counters.
      `CREATE TABLE message_mentions (
        message_id TEXT NOT NULL REFERENCES messages(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        mentioned_user_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, mentioned_user_id)
      )`,
      // Mention reads select rows by Message page; future per-Member Mention
      // queries select by mentioned User (newest-first through Message
      // sequence); Conversation lookups use the denormalized Conversation.
      `CREATE INDEX message_mentions_user_idx ON message_mentions(mentioned_user_id, message_id)`,
      `CREATE INDEX message_mentions_conversation_idx ON message_mentions(conversation_id, message_id)`,
      // Mentions belong only to live Messages: a Tombstone exposes no Mentions,
      // and the application clears existing rows in the same Tombstone
      // transaction via `removeMessageRelations`.
      `CREATE TRIGGER message_mentions_require_live_message
      BEFORE INSERT ON message_mentions
      WHEN NOT EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.message_id AND deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions require a live Message');
      END`,
      // The denormalized Conversation must always match the Message's own.
      `CREATE TRIGGER message_mentions_conversation_matches
      BEFORE INSERT ON message_mentions
      WHEN NOT EXISTS (
        SELECT 1
          FROM messages
         WHERE id = NEW.message_id AND conversation_id = NEW.conversation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions.conversation_id must match the Message conversation');
      END`,
      // Only active Members can be mentioned; the application also enforces
      // Conversation access before inserting. Existing rows are retained if a
      // Member is later deactivated or loses access, so history and the
      // Mentions view can decide visibility with current access at read time.
      `CREATE TRIGGER message_mentions_require_active_member
      BEFORE INSERT ON message_mentions
      WHEN NOT EXISTS (
        SELECT 1 FROM memberships WHERE user_id = NEW.mentioned_user_id AND status = 'active'
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions require an active Member');
      END`,
      // A Mention tuple is fixed at creation; reconciliation replaces rows by
      // deleting and reinserting them inside the edit transaction.
      `CREATE TRIGGER message_mentions_immutable
      BEFORE UPDATE ON message_mentions
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions rows are immutable');
      END`,
    ],
  },
  {
    version: 12,
    name: "mention_thread_participation",
    statements: [
      // Mentions view ordering index: one Member's Mentions are paged
      // newest-first by Mention creation time and then Message ID. Message
      // Mentions are unique per (Message, Member), so this index also backs the
      // stable, gap-free cursor used by `GET /api/mentions`.
      `CREATE INDEX message_mentions_user_created_idx
        ON message_mentions(mentioned_user_id, created_at DESC, message_id DESC)`,
      // Backfill mention-created Thread participants for T16 Mention rows that
      // already exist when upgrading. A Member mentioned in a Thread root or
      // Reply becomes a participant whose Thread read position starts
      // immediately before the earliest mentioning Message in that Thread, so
      // that mentioning Message and later Replies are unread while earlier
      // Replies are not newly unread. Root and Reply authors and any existing
      // participant rows keep their advanced positions (`INSERT OR IGNORE`
      // skips the primary-key conflict); Tombstoned Messages are skipped, and
      // the window function picks exactly one row per (Thread root, Member).
      // Access and activity are enforced at Mention write time and re-checked
      // when Mentions and Thread unread are read, so rows retained for Members
      // who later lost access or were deactivated are still backfilled.
      `INSERT OR IGNORE INTO thread_participants (
         root_message_id,
         conversation_id,
         user_id,
         source,
         read_sequence,
         joined_at,
         updated_at
       )
       SELECT
         mention.root_message_id,
         mention.conversation_id,
         mention.user_id,
         'mention',
         CASE WHEN mention.sequence > 0 THEN mention.sequence - 1 ELSE 0 END,
         mention.first_mentioned_at,
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       FROM (
         SELECT
           COALESCE(m.root_message_id, m.id) AS root_message_id,
           m.conversation_id AS conversation_id,
           mm.mentioned_user_id AS user_id,
           m.sequence AS sequence,
           mm.created_at AS first_mentioned_at,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE(m.root_message_id, m.id), mm.mentioned_user_id
             ORDER BY m.sequence ASC, mm.created_at ASC, m.id ASC
           ) AS mention_rank
         FROM message_mentions mm
         JOIN messages m ON m.id = mm.message_id
         WHERE m.deleted_at IS NULL
       ) mention
       WHERE mention.mention_rank = 1`,
    ],
  },
  {
    version: 13,
    name: "user_avatars",
    statements: [
      // Optional uploaded User Avatar metadata stored on the User row. Bytes
      // live in local R2 (`FILES`) under an opaque `avatar_object_key`; the
      // versioned `avatar_id` powers immutable authenticated URLs
      // (`/api/avatars/:avatarId`). All five columns are NULL when a User uses
      // the generated initials fallback, or all five are populated together.
      `ALTER TABLE users ADD COLUMN avatar_id TEXT`,
      `ALTER TABLE users ADD COLUMN avatar_object_key TEXT`,
      `ALTER TABLE users ADD COLUMN avatar_content_type TEXT`,
      `ALTER TABLE users ADD COLUMN avatar_byte_size INTEGER`,
      `ALTER TABLE users ADD COLUMN avatar_updated_at TEXT`,
      `CREATE UNIQUE INDEX users_avatar_id_idx
        ON users(avatar_id)
        WHERE avatar_id IS NOT NULL`,
      `CREATE UNIQUE INDEX users_avatar_object_key_idx
        ON users(avatar_object_key)
        WHERE avatar_object_key IS NOT NULL`,
      // Keep the five Avatar columns consistent (all null or all valid) on any
      // insert or update. Safe static raster formats only (PNG, JPEG, WebP) up
      // to 5 MiB.
      `CREATE TRIGGER users_avatar_columns_consistent_insert
      BEFORE INSERT ON users
      WHEN NOT (
        (
          NEW.avatar_id IS NULL
          AND NEW.avatar_object_key IS NULL
          AND NEW.avatar_content_type IS NULL
          AND NEW.avatar_byte_size IS NULL
          AND NEW.avatar_updated_at IS NULL
        )
        OR (
          NEW.avatar_id IS NOT NULL AND length(NEW.avatar_id) > 0
          AND NEW.avatar_object_key IS NOT NULL AND length(NEW.avatar_object_key) > 0
          AND NEW.avatar_content_type IN ('image/png', 'image/jpeg', 'image/webp')
          AND NEW.avatar_byte_size BETWEEN 1 AND 5242880
          AND NEW.avatar_updated_at IS NOT NULL AND length(NEW.avatar_updated_at) > 0
        )
      )
      BEGIN
        SELECT RAISE(ABORT, 'users avatar columns must be all null or all valid');
      END`,
      `CREATE TRIGGER users_avatar_columns_consistent_update
      BEFORE UPDATE OF avatar_id, avatar_object_key, avatar_content_type, avatar_byte_size, avatar_updated_at ON users
      WHEN NOT (
        (
          NEW.avatar_id IS NULL
          AND NEW.avatar_object_key IS NULL
          AND NEW.avatar_content_type IS NULL
          AND NEW.avatar_byte_size IS NULL
          AND NEW.avatar_updated_at IS NULL
        )
        OR (
          NEW.avatar_id IS NOT NULL AND length(NEW.avatar_id) > 0
          AND NEW.avatar_object_key IS NOT NULL AND length(NEW.avatar_object_key) > 0
          AND NEW.avatar_content_type IN ('image/png', 'image/jpeg', 'image/webp')
          AND NEW.avatar_byte_size BETWEEN 1 AND 5242880
          AND NEW.avatar_updated_at IS NOT NULL AND length(NEW.avatar_updated_at) > 0
        )
      )
      BEGIN
        SELECT RAISE(ABORT, 'users avatar columns must be all null or all valid');
      END`,
      // Durable async cleanup queue for superseded or removed Avatar objects
      // in local R2 so no R2 delete ever runs inside a SQLite transaction.
      `CREATE TABLE avatar_cleanup (
        object_key TEXT PRIMARY KEY,
        avatar_id TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('replaced', 'removed', 'abandoned')),
        queued_at TEXT NOT NULL
      )`,
      `CREATE INDEX avatar_cleanup_queued_idx ON avatar_cleanup(queued_at)`,
    ],
  },
  {
    version: 14,
    name: "pending_avatars",
    statements: [
      // Pre-write reservation table for in-flight User Avatar uploads. Every
      // upload records its opaque R2 object key here before any bytes are
      // written to local R2 so a Worker crash, disconnect, or failed commit
      // never leaks an untracked orphan object on disk. Expired reservations
      // are swept into `avatar_cleanup` by the Workspace DO maintenance pass.
      `CREATE TABLE pending_avatars (
        avatar_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        object_key TEXT NOT NULL UNIQUE,
        content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
        byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 5242880),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE INDEX pending_avatars_expires_idx ON pending_avatars(expires_at)`,
      `CREATE INDEX pending_avatars_user_idx ON pending_avatars(user_id)`,
    ],
  },
  {
    version: 15,
    name: "abuse_control_and_reaction_cap",
    statements: [
      // Indexed expiry column on rate-limit buckets so maintenance sweeps
      // prune expired windows in bounded batches instead of scanning the full
      // table. Legacy pre-migration rows keep NULL until lazily pruned or
      // backfilled during maintenance.
      `ALTER TABLE rate_limit_buckets ADD COLUMN expires_at TEXT`,
      `CREATE INDEX rate_limit_buckets_expires_at_idx ON rate_limit_buckets(expires_at)`,
      // Hard storage-layer cap of 50 distinct Reaction emoji per Message.
      // Additional Members reacting with an emoji already present on that
      // Message remain allowed even when the Message is at 50 distinct emoji.
      `CREATE TRIGGER message_reactions_distinct_emoji_limit
      BEFORE INSERT ON message_reactions
      WHEN NOT EXISTS (
        SELECT 1
          FROM message_reactions
         WHERE message_id = NEW.message_id
           AND emoji = NEW.emoji
      )
        AND (
          SELECT COUNT(DISTINCT emoji)
            FROM message_reactions
           WHERE message_id = NEW.message_id
        ) >= 50
      BEGIN
        SELECT RAISE(ABORT, 'a Message can have at most 50 distinct Reaction emoji');
      END`,
    ],
  },
  {
    version: 16,
    name: "v02_search_topics_pins_notifications",
    statements: [
      // In-DO SQLite FTS5 full-text search index (ADR-0006). Stores only live
      // Messages (`deleted_at IS NULL`), maintained atomically inside Message
      // create/edit/Tombstone transactions. `message_id` and `conversation_id`
      // are UNINDEXED so FTS5 queries never match opaque IDs.
      `CREATE VIRTUAL TABLE message_search_fts USING fts5(
        message_id UNINDEXED,
        conversation_id UNINDEXED,
        body,
        attachment_names,
        tokenize='unicode61'
      )`,
      // Backfill existing live Messages with their ordered attached filenames.
      `INSERT INTO message_search_fts (message_id, conversation_id, body, attachment_names)
      SELECT
        m.id,
        m.conversation_id,
        m.body,
        COALESCE((
          SELECT GROUP_CONCAT(a.filename, ' ' ORDER BY a.position ASC)
            FROM attachments a
           WHERE a.message_id = m.id
             AND a.status = 'attached'
        ), '')
      FROM messages m
      WHERE m.deleted_at IS NULL`,
      // Supports newest-first search pagination ordered by `(created_at DESC, id DESC)`.
      `CREATE INDEX messages_created_id_idx ON messages(created_at DESC, id DESC)`,
      // Optional Channel topic (NULL when unset, 1-250 Unicode code points when set).
      // Replace the blanket `channels_immutable` trigger so only `topic` is mutable
      // while identity fields remain strictly immutable.
      `ALTER TABLE channels ADD COLUMN topic TEXT DEFAULT NULL
        CHECK (topic IS NULL OR (length(topic) BETWEEN 1 AND 250))`,
      `DROP TRIGGER channels_immutable`,
      `CREATE TRIGGER channels_immutable
      BEFORE UPDATE OF conversation_id, slug, visibility, is_general, created_at ON channels
      WHEN NEW.conversation_id != OLD.conversation_id
        OR NEW.slug != OLD.slug
        OR NEW.visibility != OLD.visibility
        OR NEW.is_general != OLD.is_general
        OR NEW.created_at != OLD.created_at
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be modified after creation');
      END`,
      // Conversation-level Pins (any live Message in that Conversation, up to 25).
      `CREATE TABLE conversation_pins (
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        message_id TEXT NOT NULL REFERENCES messages(id),
        pinned_by TEXT NOT NULL REFERENCES users(id),
        pinned_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, message_id)
      )`,
      `CREATE INDEX conversation_pins_conversation_pinned_idx
        ON conversation_pins(conversation_id, pinned_at DESC, message_id DESC)`,
      `CREATE TRIGGER conversation_pins_require_live_message
      BEFORE INSERT ON conversation_pins
      WHEN NOT EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.message_id AND deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'conversation_pins require a live Message');
      END`,
      `CREATE TRIGGER conversation_pins_conversation_matches
      BEFORE INSERT ON conversation_pins
      WHEN NOT EXISTS (
        SELECT 1
          FROM messages
         WHERE id = NEW.message_id AND conversation_id = NEW.conversation_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'conversation_pins.conversation_id must match the Message conversation');
      END`,
      `CREATE TRIGGER conversation_pins_limit
      BEFORE INSERT ON conversation_pins
      WHEN NOT EXISTS (
        SELECT 1
          FROM conversation_pins
         WHERE conversation_id = NEW.conversation_id
           AND message_id = NEW.message_id
      )
        AND (
          SELECT COUNT(*)
            FROM conversation_pins
           WHERE conversation_id = NEW.conversation_id
        ) >= 25
      BEGIN
        SELECT RAISE(ABORT, 'a Conversation can have at most 25 Pins');
      END`,
      `CREATE TRIGGER conversation_pins_immutable
      BEFORE UPDATE ON conversation_pins
      BEGIN
        SELECT RAISE(ABORT, 'conversation_pins rows are immutable');
      END`,
      // Per-(Membership, Conversation) Notification preference. Absence of a row
      // resolves to 'all' for DMs and 'mentions' for Channels.
      `CREATE TABLE conversation_notification_preferences (
        user_id TEXT NOT NULL REFERENCES users(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        level TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'muted')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, conversation_id)
      )`,
    ],
  },
  {
    version: 17,
    name: "unread_count_indexes",
    statements: [
      // Unread counts (Conversation, Thread, and sidebar Thread Reply counts)
      // filter Messages by Conversation, Thread root, and sequence range, then
      // skip Tombstones and the viewer's own Messages. The original timeline
      // index lacked `deleted_at` and `author_id`, so every counted row cost a
      // table read. This index extends it with both columns so the counts walk
      // the index alone; it serves every timeline and Thread page query the
      // original served, so the original is dropped.
      `CREATE INDEX messages_timeline_covering_idx
        ON messages(conversation_id, root_message_id, sequence, deleted_at, author_id)`,
      `DROP INDEX messages_timeline_idx`,
      // Conversation unread counts subtract the viewer's own live roots after
      // their read position; this index finds exactly those rows.
      `CREATE INDEX messages_author_timeline_idx
        ON messages(conversation_id, author_id, root_message_id, sequence, deleted_at)`,
      // Sidebar unread Thread Reply counts walk one Member's participated
      // Threads inside one Conversation. This index finds them directly and
      // carries the Thread read position; it also serves every lookup the
      // User-only index served, so that index is dropped.
      `CREATE INDEX thread_participants_user_conversation_idx
        ON thread_participants(user_id, conversation_id, root_message_id, read_sequence)`,
      `DROP INDEX thread_participants_user_id_idx`,
      // Unread Mention counts select one Member's Mentions inside one
      // Conversation; without this index SQLite walks every Mention in the
      // Conversation (or every Mention of the Member) to find them.
      `CREATE INDEX message_mentions_conversation_user_idx
        ON message_mentions(conversation_id, mentioned_user_id, message_id)`,
    ],
  },
  {
    version: 18,
    name: "search_index_order_keys",
    statements: [
      // Each Message gets a search key, the rowid of its search index entry.
      // Keys sort newest first: key = (8796093022207 - ms) * 1024 + slot,
      // where ms is created_at in Unix milliseconds clamped to 0 through
      // 8796093022207 (1970-01-01T00:00:00.000Z through
      // 2248-09-26T15:10:22.207Z) and the slot (0-1023) tells apart Messages
      // in the same millisecond. Keys run from 0 to 2^53 - 1, so JavaScript
      // reads them exactly. FTS5 walks its index in ascending rowid order, so
      // a page of Search is the first rows FTS5 returns rather than a sort of
      // every match. A key never changes, so an edit or Tombstone finds its
      // index entry by rowid. Messages outside the range share the block of
      // the nearest end, still newer or older than every Message inside it;
      // Search sorts a block exactly when a page ends inside it. A Message
      // whose created_at SQLite cannot read, or whose block already holds
      // 1,024 keys, keeps a NULL key and is listed in
      // search_unindexed_messages instead: text Search cannot find it, and
      // Search with only filters reads it from that table.
      //
      // The migration only changes the schema. Existing Messages are indexed
      // afterwards by maintenance alarms, newest first, one committed unit at
      // a time (rebuildSearchIndexUnit), while search_index_rebuild holds a
      // row; until then Search answers that it is unavailable. A large
      // Workspace therefore starts at once, and a crash keeps every committed
      // unit.
      `ALTER TABLE messages ADD COLUMN search_key INTEGER`,
      `CREATE UNIQUE INDEX messages_search_key_idx ON messages(search_key)`,
      `CREATE TRIGGER messages_search_key_immutable
      BEFORE UPDATE OF search_key ON messages
      WHEN OLD.search_key IS NOT NULL AND NEW.search_key IS NOT OLD.search_key
      BEGIN
        SELECT RAISE(ABORT, 'messages.search_key cannot change once assigned');
      END`,
      // The Migration 16 index kept the Conversation as an UNINDEXED column, so
      // FTS5 visited every match in the Workspace, and deleted entries by an
      // UNINDEXED Message ID, so every edit and Tombstone scanned the index.
      // The new index stores the Conversation as one token,
      // 'c' || hex(conversation_id), so a query names the caller's
      // Conversations and FTS5 skips every other match.
      `DROP TABLE message_search_fts`,
      `CREATE VIRTUAL TABLE message_search_index USING fts5(
        conversation,
        body,
        attachment_names,
        tokenize='unicode61'
      )`,
      // Index writes keep the Migration 16 shape, one row per Message keyed by
      // Message ID, through this view. Its triggers assign a Message's search
      // key on first index and translate the Conversation to its token, so no
      // writer can store an entry under the wrong rowid or token.
      `CREATE VIEW message_search_fts (message_id, conversation_id, body, attachment_names) AS
      SELECT m.id, m.conversation_id, f.body, f.attachment_names
        FROM message_search_index f
        JOIN messages m ON m.search_key = f.rowid`,
      // A Message that cannot get a key (see above) is left out of the index
      // and listed in search_unindexed_messages rather than failing the send.
      `CREATE TRIGGER message_search_fts_insert
      INSTEAD OF INSERT ON message_search_fts
      BEGIN
        SELECT RAISE(ABORT, 'message_search_fts requires an existing Message in the same Conversation')
         WHERE NOT EXISTS (
           SELECT 1 FROM messages WHERE id = NEW.message_id AND conversation_id = NEW.conversation_id
         );
        UPDATE messages
           SET search_key = COALESCE(
             (SELECT MAX(k.search_key) + 1
                FROM messages k
               WHERE k.search_key BETWEEN ${searchKeyBlock("messages.created_at")}
                                      AND ${searchKeyBlock("messages.created_at")} + ${SEARCH_KEY_SLOTS - 1}),
             ${searchKeyBlock("messages.created_at")}
           )
         WHERE id = NEW.message_id
           AND search_key IS NULL
           AND ${searchKeyBlock("messages.created_at")} IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM messages k
              WHERE k.search_key = ${searchKeyBlock("messages.created_at")} + ${SEARCH_KEY_SLOTS - 1}
           );
        INSERT INTO message_search_index (rowid, conversation, body, attachment_names)
        SELECT search_key, 'c' || hex(conversation_id), NEW.body, NEW.attachment_names
          FROM messages
         WHERE id = NEW.message_id AND search_key IS NOT NULL;
        INSERT OR IGNORE INTO search_unindexed_messages (message_id)
        SELECT id FROM messages WHERE id = NEW.message_id AND search_key IS NULL;
      END`,
      `CREATE TRIGGER message_search_fts_delete
      INSTEAD OF DELETE ON message_search_fts
      BEGIN
        DELETE FROM message_search_index
         WHERE rowid = (SELECT search_key FROM messages WHERE id = OLD.message_id);
      END`,
      // Live Messages with no search key. Only a failed key assignment adds
      // one, and its Tombstone removes it, so the table is empty unless
      // something went wrong and Search reads it without scanning Messages.
      `CREATE TABLE search_unindexed_messages (
        message_id TEXT PRIMARY KEY REFERENCES messages(id)
      ) WITHOUT ROWID`,
      `CREATE TRIGGER messages_tombstone_unindexed
      AFTER UPDATE OF deleted_at ON messages
      WHEN NEW.deleted_at IS NOT NULL
      BEGIN
        DELETE FROM search_unindexed_messages WHERE message_id = NEW.id;
      END`,
      // The rebuild has indexed every Message newer than (created_at,
      // message_id), or none yet while both are NULL, and has walked `done`
      // of the `total` Messages there were at the migration. The row exists
      // only while a rebuild is unfinished, so a new Workspace has none.
      `CREATE TABLE search_index_rebuild (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        created_at TEXT,
        message_id TEXT,
        done INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL,
        CHECK ((created_at IS NULL) = (message_id IS NULL))
      )`,
      `INSERT INTO search_index_rebuild (singleton, total)
      SELECT 1, count(*) FROM messages HAVING count(*) > 0`,
    ],
  },
  {
    version: 19,
    name: "thread_read_cap_indexed",
    statements: [
      // The Thread read-position caps read the Thread's newest sequence with
      // `id = root OR root_message_id = root`, which matches no index, so every
      // capped write walked the Conversation back from its newest Message. The
      // same cap, one arm per index: the root by primary key, the Replies by
      // the timeline index. NULL when the root is absent, as before.
      `DROP TRIGGER thread_participants_read_capped_insert`,
      `DROP TRIGGER thread_participants_read_capped_update`,
      `CREATE TRIGGER thread_participants_read_capped_insert
      BEFORE INSERT ON thread_participants
      WHEN NEW.read_sequence > (
        SELECT MAX(sequence)
          FROM (
            SELECT m.sequence
              FROM messages m
             WHERE m.id = NEW.root_message_id AND m.conversation_id = NEW.conversation_id
            UNION ALL
            SELECT MAX(m.sequence)
              FROM messages m
             WHERE m.conversation_id = NEW.conversation_id AND m.root_message_id = NEW.root_message_id
          )
      )
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot exceed the newest Message in the Thread');
      END`,
      `CREATE TRIGGER thread_participants_read_capped_update
      BEFORE UPDATE OF read_sequence ON thread_participants
      WHEN NEW.read_sequence > (
        SELECT MAX(sequence)
          FROM (
            SELECT m.sequence
              FROM messages m
             WHERE m.id = NEW.root_message_id AND m.conversation_id = NEW.conversation_id
            UNION ALL
            SELECT MAX(m.sequence)
              FROM messages m
             WHERE m.conversation_id = NEW.conversation_id AND m.root_message_id = NEW.root_message_id
          )
      )
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot exceed the newest Message in the Thread');
      END`,
    ],
  },
  {
    version: 20,
    name: "live_root_index",
    statements: [
      // Conversation unread counts stop at a cap, so each walks the live roots
      // after a read position until it finds the cap's worth by others. On the
      // timeline index that walk also passes every root Tombstone in the
      // range. This index holds live roots only. `root_message_id` and
      // `deleted_at` lead the key although every entry has them NULL: the
      // planner then matches them as equalities and prefers this index over
      // the timeline index for live-root range scans.
      `CREATE INDEX messages_live_root_idx
        ON messages(conversation_id, root_message_id, deleted_at, sequence, author_id)
        WHERE root_message_id IS NULL AND deleted_at IS NULL`,
    ],
  },
  {
    version: 21,
    name: "mention_positions",
    statements: [
      // Unread Mention counts walked every Mention of a Member in the
      // Conversation and read each Mention's Message for its position. A
      // Mention row now carries its Message's Thread root and sequence, so a
      // count walks only the Mentions after a read position. Both are copied
      // from the Message and checked on insert; a Message's root and sequence
      // never change. A row left on a Tombstone (no code path leaves one) keeps
      // a NULL sequence, so it stays out of every unread count as before.
      `DROP TRIGGER message_mentions_immutable`,
      `DROP TRIGGER message_mentions_conversation_matches`,
      `ALTER TABLE message_mentions ADD COLUMN root_message_id TEXT`,
      `ALTER TABLE message_mentions ADD COLUMN sequence INTEGER`,
      `UPDATE message_mentions
          SET root_message_id = m.root_message_id,
              sequence = CASE WHEN m.deleted_at IS NULL THEN m.sequence END
         FROM messages m
        WHERE m.id = message_mentions.message_id`,
      `CREATE TRIGGER message_mentions_immutable
      BEFORE UPDATE ON message_mentions
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions rows are immutable');
      END`,
      `CREATE TRIGGER message_mentions_message_matches
      BEFORE INSERT ON message_mentions
      WHEN NOT EXISTS (
        SELECT 1
          FROM messages
         WHERE id = NEW.message_id
           AND conversation_id = NEW.conversation_id
           AND root_message_id IS NEW.root_message_id
           AND sequence = NEW.sequence
      )
      BEGIN
        SELECT RAISE(ABORT, 'message_mentions conversation_id, root_message_id, and sequence must match the Message');
      END`,
      // Root Mentions after the Conversation read position, and one Thread's
      // Reply Mentions after the Thread read position, are each one range of
      // this index. It serves every lookup the index it replaces served.
      `CREATE INDEX message_mentions_unread_idx
        ON message_mentions(conversation_id, mentioned_user_id, root_message_id, sequence)`,
      `DROP INDEX message_mentions_conversation_user_idx`,
      // Reply Mentions are read against each Thread's own read position, so
      // walking a Member's Reply Mentions would still pass every read one. A
      // participant row now holds the sequence of the Member's newest live
      // Reply Mention in that Thread (NULL when none), kept by the triggers
      // below, and a partial index lists only the Threads where it is after
      // the Thread read position: the Threads with an unread Reply Mention.
      `ALTER TABLE thread_participants ADD COLUMN mention_sequence INTEGER`,
      `UPDATE thread_participants
          SET mention_sequence = r.mention_sequence
         FROM (
           SELECT root_message_id, mentioned_user_id, MAX(sequence) AS mention_sequence
             FROM message_mentions
            WHERE root_message_id IS NOT NULL
            GROUP BY root_message_id, mentioned_user_id
         ) r
        WHERE thread_participants.root_message_id = r.root_message_id
          AND thread_participants.user_id = r.mentioned_user_id`,
      `CREATE TRIGGER message_mentions_reply_mention_added
      AFTER INSERT ON message_mentions
      WHEN NEW.root_message_id IS NOT NULL
      BEGIN
        UPDATE thread_participants
           SET mention_sequence = NEW.sequence
         WHERE root_message_id = NEW.root_message_id
           AND user_id = NEW.mentioned_user_id
           AND (mention_sequence IS NULL OR mention_sequence < NEW.sequence);
      END`,
      `CREATE TRIGGER message_mentions_reply_mention_removed
      AFTER DELETE ON message_mentions
      WHEN OLD.root_message_id IS NOT NULL
      BEGIN
        UPDATE thread_participants
           SET mention_sequence = (
             SELECT MAX(mm.sequence)
               FROM message_mentions mm
              WHERE mm.conversation_id = OLD.conversation_id
                AND mm.mentioned_user_id = OLD.mentioned_user_id
                AND mm.root_message_id = OLD.root_message_id
           )
         WHERE root_message_id = OLD.root_message_id
           AND user_id = OLD.mentioned_user_id
           AND mention_sequence = OLD.sequence;
      END`,
      // A send writes its Mention rows before it registers the mentioned
      // Members as participants, so a new participant row picks up its Reply
      // Mentions here.
      `CREATE TRIGGER thread_participants_mention_sequence_initialized
      AFTER INSERT ON thread_participants
      WHEN EXISTS (
        SELECT 1
          FROM message_mentions
         WHERE conversation_id = NEW.conversation_id
           AND mentioned_user_id = NEW.user_id
           AND root_message_id = NEW.root_message_id
      )
      BEGIN
        UPDATE thread_participants
           SET mention_sequence = (
             SELECT MAX(sequence)
               FROM message_mentions
              WHERE conversation_id = NEW.conversation_id
                AND mentioned_user_id = NEW.user_id
                AND root_message_id = NEW.root_message_id
           )
         WHERE root_message_id = NEW.root_message_id
           AND user_id = NEW.user_id;
      END`,
      // Unread Reply Mentions are counted through participant rows, so a row
      // must outlive its Member's live Reply Mentions in the Thread.
      `CREATE TRIGGER thread_participants_keep_mentioned
      BEFORE DELETE ON thread_participants
      WHEN OLD.mention_sequence IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'thread_participants rows cannot be removed while the Member has a live Reply Mention in the Thread');
      END`,
      `CREATE INDEX thread_participants_unread_mention_idx
        ON thread_participants(conversation_id, user_id, root_message_id, read_sequence, mention_sequence)
        WHERE mention_sequence > read_sequence`,
    ],
  },
  {
    version: 22,
    name: "deactivated_members_leave_private_channels",
    statements: [
      // Deactivation now removes a Member from every private Channel. Members
      // deactivated before that rule still hold those seats; this removes them
      // the way a removal does, deleting only the membership row. Thread
      // participant rows stay, so thread_participants_keep_mentioned never
      // fires. A second run finds nothing to delete.
      `DELETE FROM channel_members
        WHERE user_id IN (SELECT user_id FROM memberships WHERE status = 'deactivated')
          AND conversation_id IN (SELECT conversation_id FROM channels WHERE visibility = 'private')`,
    ],
  },
  {
    version: 23,
    name: "backup_contract_and_r2_delete_grace",
    statements: [
      // The two views are the whole interface between this schema and the
      // backup scripts, which read a snapshot of this database from outside
      // the Worker. `backup_contract.version` changes only when the shape of a
      // view does. `r2_object_references` lists every R2 object key the
      // database references; `required` is 1 for an object that exists in the
      // snapshot's moment and so, with the delete grace, for the grace after
      // it: an Attachment whose bytes landed (`stored`), and a set Avatar
      // (`users` is written only after the put). It is 0 for an object that
      // may not be written yet: an Attachment upload still streaming, and an
      // in-flight Avatar upload. A schema change that adds or moves an object
      // key must change this view.
      // Nothing here rewrites a table: a view and two small tables are
      // metadata, the columns below are added with constant defaults, and the
      // one UPDATE touches only pending Attachments, which expire within a day.
      `CREATE TABLE r2_delete_grace (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        seconds INTEGER NOT NULL CHECK (seconds > 0)
      )`,
      // The Worker rewrites the value from its configuration at every start,
      // so the view reports the grace in force.
      `INSERT INTO r2_delete_grace (singleton, seconds) VALUES (1, 21600)`,
      `CREATE VIEW backup_contract AS
        SELECT 1 AS version, seconds AS r2_delete_grace_seconds
          FROM r2_delete_grace`,
      // An Attachment row is created before its bytes are written, so the
      // Worker can track an interrupted upload; `stored` becomes 1 only once
      // the put succeeded, and a Message may claim only a stored Attachment
      // (the trigger below makes `attached` imply `stored`). Rows from before this
      // migration: an attached row answered 201 under the old flow before a
      // Message could claim it, unless a client claimed it with an id it did
      // not get from that 201 (the id is sent nowhere else), so it reads as
      // stored. A pending row may belong to an upload that workerd's restart
      // for this upgrade cut off, so it is marked not stored: it can no longer
      // be claimed (the client uploads the file again) and it expires. The
      // rule is a trigger rather than a CHECK, because ADD COLUMN tests a
      // CHECK against every existing row and `attachments` can be large; a
      // claim is the only way a row becomes attached, and an attached row
      // cannot change (attachments_attached_immutable).
      `ALTER TABLE attachments ADD COLUMN stored INTEGER NOT NULL DEFAULT 1`,
      `UPDATE attachments SET stored = 0 WHERE status = 'pending'`,
      `CREATE TRIGGER attachments_claim_requires_stored
      BEFORE UPDATE OF status ON attachments
      WHEN NEW.status = 'attached' AND NEW.stored != 1
      BEGIN
        SELECT RAISE(ABORT, 'an Attachment can be attached only once its bytes are stored');
      END`,
      `CREATE VIEW r2_object_references AS
        SELECT object_key, 'attachment' AS kind, stored AS required
          FROM attachments
        UNION ALL
        SELECT avatar_object_key, 'avatar', 1
          FROM users
         WHERE avatar_object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'pending_avatar', 0
          FROM pending_avatars`,
      // An R2 object is deleted only once its queue row is older than the
      // grace (see backup_contract). A delete that fails is retried with a
      // growing delay, so a key that keeps failing cannot hold the oldest
      // place in the queue and starve the rest.
      `ALTER TABLE attachment_cleanup ADD COLUMN failures INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE attachment_cleanup ADD COLUMN retry_at TEXT`,
      `CREATE INDEX attachment_cleanup_retry_idx ON attachment_cleanup(retry_at) WHERE retry_at IS NOT NULL`,
      `ALTER TABLE avatar_cleanup ADD COLUMN failures INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE avatar_cleanup ADD COLUMN retry_at TEXT`,
      `CREATE INDEX avatar_cleanup_retry_idx ON avatar_cleanup(retry_at) WHERE retry_at IS NOT NULL`,
      // A queued object stays on disk for the grace, so the storage quota
      // counts it. Each queue row records its object's size; triggers keep
      // one running total per queue, so measuring the quota on every upload
      // reads two rows instead of summing the queues. Rows queued before this
      // migration record 0: their sizes are gone with the rows that held
      // them, and the old code deleted their objects at once, so a queue held
      // only keys whose delete failed.
      `ALTER TABLE attachment_cleanup ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0)`,
      `ALTER TABLE avatar_cleanup ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0 CHECK (byte_size >= 0)`,
      `CREATE TABLE r2_queued_bytes (
        queue TEXT PRIMARY KEY CHECK (queue IN ('attachment_cleanup', 'avatar_cleanup')),
        bytes INTEGER NOT NULL
      )`,
      `INSERT INTO r2_queued_bytes (queue, bytes) VALUES ('attachment_cleanup', 0), ('avatar_cleanup', 0)`,
      `CREATE TRIGGER attachment_cleanup_bytes_queued AFTER INSERT ON attachment_cleanup
      BEGIN
        UPDATE r2_queued_bytes SET bytes = bytes + NEW.byte_size WHERE queue = 'attachment_cleanup';
      END`,
      `CREATE TRIGGER attachment_cleanup_bytes_released AFTER DELETE ON attachment_cleanup
      BEGIN
        UPDATE r2_queued_bytes SET bytes = bytes - OLD.byte_size WHERE queue = 'attachment_cleanup';
      END`,
      `CREATE TRIGGER avatar_cleanup_bytes_queued AFTER INSERT ON avatar_cleanup
      BEGIN
        UPDATE r2_queued_bytes SET bytes = bytes + NEW.byte_size WHERE queue = 'avatar_cleanup';
      END`,
      `CREATE TRIGGER avatar_cleanup_bytes_released AFTER DELETE ON avatar_cleanup
      BEGIN
        UPDATE r2_queued_bytes SET bytes = bytes - OLD.byte_size WHERE queue = 'avatar_cleanup';
      END`,
    ],
  },
  {
    version: 24,
    name: "projects_and_tasks",
    statements: [
      // Projects belong to a Channel; a DM has none. Counts are derived from
      // tasks. `version` grows with every change to the Project or its Tasks.
      `CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES channels(conversation_id),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1)
      )`,
      `CREATE INDEX projects_conversation_idx ON projects(conversation_id, created_at, id)`,
      // position orders Tasks within one status. It is fractional, so a move
      // usually writes one row; the domain renumbers a column that runs out.
      `CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
        description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
        status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'blocked', 'done')),
        priority TEXT NOT NULL CHECK (priority IN ('none', 'low', 'medium', 'high')),
        assignee_id TEXT REFERENCES users(id),
        due_date TEXT CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
        position REAL NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT CHECK ((status = 'done') = (completed_at IS NOT NULL)),
        version INTEGER NOT NULL CHECK (version >= 1)
      )`,
      `CREATE INDEX tasks_project_status_position_idx ON tasks(project_id, status, position, id)`,
    ],
  },
  {
    version: 25,
    name: "whiteboards",
    statements: [
      // Whiteboards belong to a Channel; a DM has none. `version` grows with
      // every change. element_count (deleted ones excluded) and size are
      // running totals, so a save never has to add up the whole drawing.
      `CREATE TABLE whiteboards (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES channels(conversation_id),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1),
        element_count INTEGER NOT NULL CHECK (element_count >= 0),
        size INTEGER NOT NULL CHECK (size >= 0)
      )`,
      `CREATE INDEX whiteboards_conversation_idx
        ON whiteboards(conversation_id, created_at, id)`,
      // One Excalidraw element per row. version and version_nonce are the
      // element's own; revision is the Whiteboard version that stored it.
      `CREATE TABLE whiteboard_elements (
        whiteboard_id TEXT NOT NULL REFERENCES whiteboards(id),
        element_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        version_nonce INTEGER NOT NULL,
        deleted_at TEXT,
        revision INTEGER NOT NULL,
        size INTEGER NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (whiteboard_id, element_id)
      )`,
      `CREATE INDEX whiteboard_elements_revision_idx
        ON whiteboard_elements(whiteboard_id, revision)`,
      `CREATE INDEX whiteboard_elements_deleted_idx
        ON whiteboard_elements(whiteboard_id, deleted_at) WHERE deleted_at IS NOT NULL`,
    ],
  },
  {
    version: 26,
    name: "push_subscriptions",
    statements: [
      // The key pair that identifies this server to browsers' push services.
      // Browsers subscribe with the public half, so losing the pair would
      // silence every device; it lives here to be in every backup.
      `CREATE TABLE push_server_key (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      // One device per session. Ending the session ends its notifications, and
      // pruning the session row removes this one.
      `CREATE TABLE push_subscriptions (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE CHECK (length(endpoint) BETWEEN 1 AND 2048),
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 27,
    name: "project_charts",
    statements: [
      // The Charts of a Project, as a JSON list of their settings. They are
      // always read and sent with the Project. Every Project starts with three.
      `ALTER TABLE projects ADD COLUMN charts TEXT NOT NULL CHECK (json_valid(charts)) DEFAULT '[
        {"id":"status","type":"donut","groupBy":"status","splitBy":null},
        {"id":"assignee","type":"bar","groupBy":"assignee","splitBy":"status"},
        {"id":"progress","type":"line","groupBy":null,"splitBy":null}
      ]'`,
    ],
  },
  {
    version: 28,
    name: "backup_status",
    statements: [
      // The last status the host's backup script posted: one row, replaced by each post.
      `CREATE TABLE backup_status (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        received_at TEXT NOT NULL,
        record TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 29,
    name: "notes",
    statements: [
      // Notes belong to a Channel; a DM has none. `version` grows with every change.
      `CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES channels(conversation_id),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_by TEXT NOT NULL REFERENCES users(id),
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1)
      )`,
      `CREATE INDEX notes_conversation_idx ON notes(conversation_id, created_at, id)`,
      // The text, as Yjs updates. revision is the Note version that stored one.
      // When there are many, one row with all of them merged takes their place.
      `CREATE TABLE note_updates (
        note_id TEXT NOT NULL REFERENCES notes(id),
        revision INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (note_id, revision)
      )`,
    ],
  },
  {
    version: 30,
    name: "session_devices_and_maximum_age",
    statements: [
      // The device's browser and system names, for the Member's own list of sessions.
      `ALTER TABLE sessions ADD COLUMN browser TEXT`,
      `ALTER TABLE sessions ADD COLUMN system TEXT`,
      // A session ends 90 days after sign-in, whatever its use had extended it to.
      `UPDATE sessions
          SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+90 days')
        WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+90 days')`,
    ],
  },
  {
    version: 31,
    name: "session_device_copy_choice",
    statements: [
      // 0 when the Member chose at sign-in that nothing is kept on the device.
      // Kept here because a browser may clear its storage and still be signed in.
      `ALTER TABLE sessions ADD COLUMN keeps_device_copy INTEGER NOT NULL DEFAULT 1
         CHECK (keeps_device_copy IN (0, 1))`,
    ],
  },
  {
    version: 32,
    name: "two_factor_sign_in",
    statements: [
      // Two-factor sign-in is on for a User exactly while they have a row here.
      // The key has to be readable to check a code (ADR-0014). last_step is the
      // newest 30-second step whose code was used, so none works twice.
      `CREATE TABLE two_factor (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        secret TEXT NOT NULL,
        last_step INTEGER NOT NULL,
        turned_on_at TEXT NOT NULL
      )`,
      // A new key that no code has confirmed yet. Only the session that asked for it can.
      `CREATE TABLE two_factor_setups (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        session_id TEXT NOT NULL,
        secret TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      // Unused recovery codes, as SHA-256 hashes.
      `CREATE TABLE two_factor_recovery_codes (
        user_id TEXT NOT NULL REFERENCES users(id),
        code_hash TEXT NOT NULL,
        PRIMARY KEY (user_id, code_hash)
      ) WITHOUT ROWID`,
      // What the User's other sessions show. session_id did it; null for the operator.
      // Rows are never deleted, so a later one always has a higher id.
      `CREATE TABLE two_factor_notices (
        id INTEGER PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        kind TEXT NOT NULL
          CHECK (kind IN ('turned_on', 'turned_off', 'turned_off_by_operator', 'recovery_code_used')),
        session_id TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX two_factor_notices_user_idx ON two_factor_notices(user_id, id)`,
      // The newest notice that the Member dismissed in this session.
      `ALTER TABLE sessions ADD COLUMN two_factor_notice_seen INTEGER NOT NULL DEFAULT 0`,
      // The Handle in TURN_OFF_TWO_FACTOR_FOR that a start has already acted on.
      `CREATE TABLE two_factor_operator_setting (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        handle TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 33,
    name: "channel_mentions",
    statements: [
      // How the Message mentioned the Member: by Handle, as part of the Channel
      // (@channel or @here), or both. Every row so far is by Handle. Only a root
      // Message can mention a whole Channel.
      `ALTER TABLE message_mentions ADD COLUMN by_handle INTEGER NOT NULL DEFAULT 1
        CHECK (by_handle IN (0, 1))`,
      `ALTER TABLE message_mentions ADD COLUMN by_channel INTEGER NOT NULL DEFAULT 0
        CHECK (by_channel IN (0, 1) AND by_handle + by_channel > 0
          AND (by_channel = 0 OR root_message_id IS NULL))`,
      // The Channel-wide Mention that alerted someone when the Message was sent.
      // Older Messages alerted nobody, so theirs stays NULL.
      `ALTER TABLE messages ADD COLUMN channel_mention TEXT
        CHECK (channel_mention IN ('channel', 'here'))`,
    ],
  },
  {
    version: 34,
    name: "channel_rename_and_archive",
    statements: [
      // Members can rename every Channel but #general, whose name the table's CHECK fixes.
      `DROP TRIGGER channels_immutable`,
      `CREATE TRIGGER channels_immutable
      BEFORE UPDATE OF conversation_id, visibility, is_general, created_at ON channels
      WHEN NEW.conversation_id != OLD.conversation_id
        OR NEW.visibility != OLD.visibility
        OR NEW.is_general != OLD.is_general
        OR NEW.created_at != OLD.created_at
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be modified after creation');
      END`,
      // Names that links to a Channel may still use. Two Channels can have had the same
      // name, one after the other.
      `CREATE TABLE channel_previous_slugs (
        conversation_id TEXT NOT NULL REFERENCES channels(conversation_id),
        slug TEXT NOT NULL,
        until TEXT NOT NULL,
        PRIMARY KEY (conversation_id, slug)
      ) WITHOUT ROWID`,
      `CREATE INDEX channel_previous_slugs_slug_idx ON channel_previous_slugs(slug)`,
      // Set while the Channel is archived, which makes it read-only.
      `ALTER TABLE channels ADD COLUMN archived_at TEXT DEFAULT NULL
        CHECK (archived_at IS NULL OR is_general = 0)`,
    ],
  },
  {
    version: 35,
    name: "group_direct_messages",
    statements: [
      // A DM of 3 to 9 people. DMs of two stay in `dm_conversations`.
      // `participants_key` is the sorted User IDs, so the same people have one group.
      `CREATE TABLE group_dms (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),
        participants_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE group_dm_participants (
        conversation_id TEXT NOT NULL REFERENCES group_dms(conversation_id),
        user_id TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY (conversation_id, user_id)
      ) WITHOUT ROWID`,
      `CREATE INDEX group_dm_participants_user_idx ON group_dm_participants(user_id)`,
      `CREATE TRIGGER group_dms_requires_unused_dm
      BEFORE INSERT ON group_dms
      WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND kind = 'dm')
        OR EXISTS (SELECT 1 FROM dm_conversations WHERE conversation_id = NEW.conversation_id)
      BEGIN
        SELECT RAISE(ABORT, 'group_dms requires a dm Conversation without participants');
      END`,
      `CREATE TRIGGER dm_conversations_not_a_group
      BEFORE INSERT ON dm_conversations
      WHEN EXISTS (SELECT 1 FROM group_dms WHERE conversation_id = NEW.conversation_id)
      BEGIN
        SELECT RAISE(ABORT, 'a group DM cannot also be a DM of two');
      END`,
      // Who is in a group never changes: a new person would see what was said before.
      `CREATE TRIGGER group_dms_immutable
      BEFORE UPDATE ON group_dms
      BEGIN
        SELECT RAISE(ABORT, 'group_dms cannot be modified after creation');
      END`,
      `CREATE TRIGGER group_dms_no_delete
      BEFORE DELETE ON group_dms
      BEGIN
        SELECT RAISE(ABORT, 'group_dms cannot be deleted');
      END`,
      `CREATE TRIGGER group_dm_participants_fixed
      BEFORE INSERT ON group_dm_participants
      WHEN (SELECT last_sequence FROM conversations WHERE id = NEW.conversation_id) > 0
      BEGIN
        SELECT RAISE(ABORT, 'nobody can join a group DM');
      END`,
      `CREATE TRIGGER group_dm_participants_immutable
      BEFORE UPDATE ON group_dm_participants
      BEGIN
        SELECT RAISE(ABORT, 'group_dm_participants cannot be modified after creation');
      END`,
      `CREATE TRIGGER group_dm_participants_no_delete
      BEFORE DELETE ON group_dm_participants
      BEGIN
        SELECT RAISE(ABORT, 'nobody can leave a group DM');
      END`,
      `DROP TRIGGER messages_dm_requires_participants`,
      `CREATE TRIGGER messages_dm_requires_participants
      BEFORE INSERT ON messages
      WHEN (SELECT kind FROM conversations WHERE id = NEW.conversation_id) = 'dm'
        AND NOT EXISTS (
          SELECT 1 FROM dm_conversations WHERE conversation_id = NEW.conversation_id
        )
        AND (
          SELECT COUNT(*) FROM group_dm_participants WHERE conversation_id = NEW.conversation_id
        ) NOT BETWEEN 3 AND 9
      BEGIN
        SELECT RAISE(ABORT, 'messages in a dm Conversation require DM participants');
      END`,
      // Everyone in every DM, of two or more. Access to a DM is decided from this.
      `CREATE VIEW dm_participants (conversation_id, user_id) AS
        SELECT conversation_id, user_low_id FROM dm_conversations
        UNION ALL
        SELECT conversation_id, user_high_id FROM dm_conversations
        UNION ALL
        SELECT conversation_id, user_id FROM group_dm_participants`,
    ],
  },
  {
    version: 36,
    name: "incoming_webhooks",
    statements: [
      // `id` is also a row in `users`, the author of the webhook's Messages, which has no
      // Membership. Deleting a webhook leaves that row, so its Messages keep their name.
      `CREATE TABLE webhooks (
        id TEXT PRIMARY KEY REFERENCES users(id),
        conversation_id TEXT NOT NULL REFERENCES channels(conversation_id),
        token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      ) WITHOUT ROWID`,
      `CREATE INDEX webhooks_conversation_idx ON webhooks(conversation_id)`,
    ],
  },
  {
    version: 37,
    name: "bots",
    statements: [
      // `id` is also a row in `users` and in `memberships`, so that access checks, Mentions, and
      // Threads work for a bot. The triggers below hold what must never happen, whichever code
      // writes (ADR-0016). A bot is stopped when its Membership is deactivated.
      `CREATE TABLE bots (
        id TEXT PRIMARY KEY REFERENCES users(id),
        created_by TEXT NOT NULL REFERENCES users(id),
        token_hash TEXT UNIQUE CHECK (length(token_hash) = 64),
        created_at TEXT NOT NULL
      ) WITHOUT ROWID`,
      `CREATE INDEX bots_created_by_idx ON bots(created_by)`,

      // A bot is in a Channel only while its maker is.
      `CREATE TRIGGER channel_members_bot_needs_maker
      BEFORE INSERT ON channel_members
      WHEN EXISTS (
        SELECT 1 FROM bots b
         WHERE b.id = NEW.user_id
           AND NOT EXISTS (
             SELECT 1 FROM channel_members m
              WHERE m.conversation_id = NEW.conversation_id AND m.user_id = b.created_by
           )
      )
      BEGIN
        SELECT RAISE(ABORT, 'a bot can only join a Channel its maker is in');
      END`,
      `CREATE TRIGGER channel_members_bots_leave_with_maker
      AFTER DELETE ON channel_members
      BEGIN
        DELETE FROM channel_members
         WHERE conversation_id = OLD.conversation_id
           AND user_id IN (SELECT id FROM bots WHERE created_by = OLD.user_id);
      END`,
      `DROP TRIGGER channel_members_general_no_delete`,
      `CREATE TRIGGER channel_members_general_no_delete
      BEFORE DELETE ON channel_members
      WHEN (SELECT is_general FROM channels WHERE conversation_id = OLD.conversation_id) = 1
        AND NOT EXISTS (SELECT 1 FROM bots WHERE id = OLD.user_id)
      BEGIN
        SELECT RAISE(ABORT, '#general membership cannot be removed');
      END`,

      // A maker's bots stop with them, and a stopped bot is nowhere and never starts again.
      `CREATE TRIGGER memberships_bots_stop_with_maker
      AFTER UPDATE OF status ON memberships
      WHEN NEW.status = 'deactivated' AND OLD.status = 'active'
      BEGIN
        UPDATE memberships SET status = 'deactivated', updated_at = NEW.updated_at
         WHERE status = 'active' AND user_id IN (SELECT id FROM bots WHERE created_by = NEW.user_id);
      END`,
      `CREATE TRIGGER memberships_bot_stopped
      AFTER UPDATE OF status ON memberships
      WHEN NEW.status = 'deactivated' AND EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        UPDATE bots SET token_hash = NULL WHERE id = NEW.user_id;
        DELETE FROM channel_members WHERE user_id = NEW.user_id;
      END`,
      `CREATE TRIGGER memberships_bot_fixed
      BEFORE UPDATE ON memberships
      WHEN (NEW.role != 'member' OR (OLD.status = 'deactivated' AND NEW.status = 'active'))
        AND EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        SELECT RAISE(ABORT, 'a bot cannot be an Admin or start again');
      END`,

      // Whoever had the old password may have a key.
      `CREATE TRIGGER users_password_ends_bot_keys
      AFTER UPDATE OF password_hash ON users
      BEGIN
        UPDATE bots SET token_hash = NULL WHERE created_by = NEW.id;
      END`,

      // What is only for people.
      `CREATE TRIGGER sessions_not_for_bots
      BEFORE INSERT ON sessions
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        SELECT RAISE(ABORT, 'a bot cannot sign in');
      END`,
      `CREATE TRIGGER password_resets_not_for_bots
      BEFORE INSERT ON password_resets
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        SELECT RAISE(ABORT, 'a bot has no password');
      END`,
      `CREATE TRIGGER bots_not_made_by_bots
      BEFORE INSERT ON bots
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.created_by)
      BEGIN
        SELECT RAISE(ABORT, 'a bot cannot make bots');
      END`,
      `CREATE TRIGGER dm_conversations_not_for_bots
      BEFORE INSERT ON dm_conversations
      WHEN EXISTS (SELECT 1 FROM bots WHERE id IN (NEW.user_low_id, NEW.user_high_id))
      BEGIN
        SELECT RAISE(ABORT, 'a bot cannot be in a DM');
      END`,
      `CREATE TRIGGER group_dm_participants_not_for_bots
      BEFORE INSERT ON group_dm_participants
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        SELECT RAISE(ABORT, 'a bot cannot be in a DM');
      END`,
    ],
  },
  {
    version: 38,
    name: "bot_reads",
    statements: [
      `ALTER TABLE bots ADD COLUMN reads TEXT NOT NULL DEFAULT 'mentions'
        CHECK (reads IN ('mentions', 'all'))`,
    ],
  },
  {
    version: 39,
    name: "task_messages",
    statements: [
      // The Message a Task was made from, in the same Channel. It never changes,
      // and stays when the Message becomes a Tombstone.
      `ALTER TABLE tasks ADD COLUMN message_id TEXT REFERENCES messages(id)`,
      `CREATE TRIGGER tasks_message_in_channel
      BEFORE INSERT ON tasks
      WHEN NEW.message_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM messages m
          JOIN projects p ON p.conversation_id = m.conversation_id
         WHERE m.id = NEW.message_id AND m.deleted_at IS NULL AND p.id = NEW.project_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'a Task can only come from a live Message in its own Channel');
      END`,
      `CREATE TRIGGER tasks_message_fixed
      BEFORE UPDATE OF message_id ON tasks
      WHEN NEW.message_id IS NOT OLD.message_id
      BEGIN
        SELECT RAISE(ABORT, 'the Message of a Task cannot change');
      END`,
    ],
  },
  {
    version: 40,
    name: "later_list",
    statements: [
      // The Messages a Member put on their private Later list. An entry copies
      // nothing from the Message, and goes when the Message is deleted.
      `CREATE TABLE later_entries (
        user_id TEXT NOT NULL REFERENCES users(id),
        message_id TEXT NOT NULL REFERENCES messages(id),
        saved_at TEXT NOT NULL,
        PRIMARY KEY (user_id, message_id)
      ) WITHOUT ROWID`,
      `CREATE INDEX later_entries_newest_idx
        ON later_entries(user_id, saved_at DESC, message_id DESC)`,
      `CREATE INDEX later_entries_message_idx ON later_entries(message_id)`,
      `CREATE TRIGGER later_entries_require_live_message
      BEFORE INSERT ON later_entries
      WHEN NOT EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.message_id AND deleted_at IS NULL
      )
      BEGIN
        SELECT RAISE(ABORT, 'later_entries require a live Message');
      END`,
      `CREATE TRIGGER later_entries_limit
      BEFORE INSERT ON later_entries
      WHEN (SELECT COUNT(*) FROM later_entries WHERE user_id = NEW.user_id) >= 500
      BEGIN
        SELECT RAISE(ABORT, 'a Later list can have at most 500 entries');
      END`,
    ],
  },
  {
    version: 41,
    name: "reminders",
    statements: [
      // When Confab reminds the Member of an entry, and whether that time came
      // and the Member has not dealt with it. The list now starts with what is
      // due, so the index on the saved time no longer gives its order.
      `ALTER TABLE later_entries ADD COLUMN remind_at TEXT`,
      `ALTER TABLE later_entries ADD COLUMN is_due INTEGER NOT NULL DEFAULT 0
        CHECK (is_due = 0 OR (is_due = 1 AND remind_at IS NOT NULL))`,
      `CREATE INDEX later_entries_waiting_idx ON later_entries(remind_at)
        WHERE is_due = 0 AND remind_at IS NOT NULL`,
      `DROP INDEX later_entries_newest_idx`,
    ],
  },
  {
    version: 42,
    name: "threads_by_newest_reply",
    statements: [
      // The newest live Reply of the Thread, on every participant row (NULL
      // without one), kept by the triggers below. It is here and not on the
      // root because every root Message makes its author a participant: a
      // Member has far more rows than Threads with Replies, and only one index
      // on this table can hold a Member's Threads in order.
      `ALTER TABLE thread_participants ADD COLUMN newest_reply_sequence INTEGER`,
      `ALTER TABLE thread_participants ADD COLUMN newest_reply_at TEXT`,
      `UPDATE thread_participants
          SET newest_reply_sequence = r.sequence, newest_reply_at = r.created_at
         FROM (
           SELECT m.root_message_id, m.sequence, m.created_at
             FROM messages m
             JOIN (
               SELECT conversation_id, MAX(sequence) AS sequence
                 FROM messages
                WHERE root_message_id IS NOT NULL AND deleted_at IS NULL
                GROUP BY conversation_id, root_message_id
             ) newest
               ON newest.conversation_id = m.conversation_id AND newest.sequence = m.sequence
         ) r
        WHERE thread_participants.root_message_id = r.root_message_id`,
      `CREATE TRIGGER messages_reply_added
      AFTER INSERT ON messages
      WHEN NEW.root_message_id IS NOT NULL AND NEW.deleted_at IS NULL
      BEGIN
        UPDATE thread_participants
           SET newest_reply_sequence = NEW.sequence, newest_reply_at = NEW.created_at
         WHERE root_message_id = NEW.root_message_id
           AND (newest_reply_sequence IS NULL OR newest_reply_sequence < NEW.sequence);
      END`,
      `CREATE TRIGGER messages_reply_deleted
      AFTER UPDATE OF deleted_at ON messages
      WHEN NEW.root_message_id IS NOT NULL AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
      BEGIN
        UPDATE thread_participants
           SET (newest_reply_sequence, newest_reply_at) = (
             SELECT m.sequence, m.created_at
               FROM messages m
              WHERE m.conversation_id = NEW.conversation_id
                AND m.root_message_id = NEW.root_message_id
                AND m.deleted_at IS NULL
              ORDER BY m.sequence DESC
              LIMIT 1
           )
         WHERE root_message_id = NEW.root_message_id
           AND newest_reply_sequence = NEW.sequence;
      END`,
      // Someone can join a Thread that has Replies already.
      `CREATE TRIGGER thread_participants_newest_reply_initialized
      AFTER INSERT ON thread_participants
      BEGIN
        UPDATE thread_participants
           SET (newest_reply_sequence, newest_reply_at) = (
             SELECT m.sequence, m.created_at
               FROM messages m
              WHERE m.conversation_id = NEW.conversation_id
                AND m.root_message_id = NEW.root_message_id
                AND m.deleted_at IS NULL
              ORDER BY m.sequence DESC
              LIMIT 1
           )
         WHERE root_message_id = NEW.root_message_id
           AND user_id = NEW.user_id
           AND EXISTS (
             SELECT 1 FROM messages m
              WHERE m.conversation_id = NEW.conversation_id
                AND m.root_message_id = NEW.root_message_id
           );
      END`,
      `CREATE INDEX thread_participants_newest_reply_idx
        ON thread_participants(user_id, newest_reply_at, root_message_id)
        WHERE newest_reply_at IS NOT NULL`,
      `CREATE INDEX thread_participants_unread_idx
        ON thread_participants(conversation_id, user_id, root_message_id, read_sequence, newest_reply_sequence)
        WHERE newest_reply_sequence > read_sequence`,
    ],
  },
  {
    version: 43,
    name: "mark_unread",
    statements: [
      // A Member can mark a Message unread, which moves a read position back. The
      // revision grows with every change of the position, in either direction, and
      // says which of two states is newer. `unread_revision` is the revision at which
      // something was last marked unread.
      `ALTER TABLE conversation_read_positions ADD COLUMN read_revision INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE conversation_read_positions ADD COLUMN unread_revision INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE thread_participants ADD COLUMN read_revision INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE thread_participants ADD COLUMN unread_revision INTEGER NOT NULL DEFAULT 0`,
      // A position still can't move back by accident, and that of a bot can't at all:
      // it is the bot's place in the Channel (ADR-0016).
      `DROP TRIGGER conversation_read_positions_monotonic`,
      `CREATE TRIGGER conversation_read_positions_moves_back
      BEFORE UPDATE OF read_sequence ON conversation_read_positions
      WHEN NEW.read_sequence < OLD.read_sequence
        AND (
          NEW.read_revision <= OLD.read_revision
          OR EXISTS (SELECT 1 FROM bots b WHERE b.id = NEW.user_id)
        )
      BEGIN
        SELECT RAISE(ABORT, 'conversation read position cannot move backward');
      END`,
      `CREATE TRIGGER conversation_read_positions_revision_grows
      BEFORE UPDATE OF read_revision ON conversation_read_positions
      WHEN NEW.read_revision < OLD.read_revision
      BEGIN
        SELECT RAISE(ABORT, 'conversation read revision cannot fall');
      END`,
      `DROP TRIGGER thread_participants_read_sequence_monotonic`,
      `CREATE TRIGGER thread_participants_moves_back
      BEFORE UPDATE OF read_sequence ON thread_participants
      WHEN NEW.read_sequence < OLD.read_sequence
        AND (
          NEW.read_revision <= OLD.read_revision
          OR EXISTS (SELECT 1 FROM bots b WHERE b.id = NEW.user_id)
        )
      BEGIN
        SELECT RAISE(ABORT, 'thread read position cannot move backward');
      END`,
      `CREATE TRIGGER thread_participants_revision_grows
      BEFORE UPDATE OF read_revision ON thread_participants
      WHEN NEW.read_revision < OLD.read_revision
      BEGIN
        SELECT RAISE(ABORT, 'thread read revision cannot fall');
      END`,
    ],
  },
  {
    version: 44,
    name: "custom_statuses",
    statements: [
      // What a Member says they are up to. One that has ended stays until somebody
      // sets another one, and no read gives it out.
      `CREATE TABLE custom_statuses (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        emoji TEXT CHECK (length(emoji) BETWEEN 1 AND 16),
        text TEXT NOT NULL CHECK (length(text) <= 80),
        ends_at TEXT,
        updated_at TEXT NOT NULL,
        CHECK (emoji IS NOT NULL OR text <> '')
      ) WITHOUT ROWID`,
      `CREATE TRIGGER custom_statuses_of_active_people
      BEFORE INSERT ON custom_statuses
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
        OR NOT EXISTS (
          SELECT 1 FROM memberships WHERE user_id = NEW.user_id AND status = 'active'
        )
      BEGIN
        SELECT RAISE(ABORT, 'only an active Member can have a Custom status');
      END`,
      `CREATE TRIGGER custom_statuses_go_with_membership
      AFTER UPDATE OF status ON memberships
      WHEN NEW.status = 'deactivated'
      BEGIN
        DELETE FROM custom_statuses WHERE user_id = NEW.user_id;
      END`,
    ],
  },
  {
    version: 45,
    name: "alert_settings",
    statements: [
      // When a Member wants no alerts. Private to them. quiet_days has a digit for
      // each day of the week that Quiet hours start on, 0 for Sunday.
      `CREATE TABLE alert_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id),
        quiet_start TEXT CHECK (quiet_start GLOB '[0-2][0-9]:[0-5][0-9]'),
        quiet_end TEXT CHECK (quiet_end GLOB '[0-2][0-9]:[0-5][0-9]'),
        quiet_days TEXT CHECK (length(quiet_days) BETWEEN 1 AND 7 AND quiet_days NOT GLOB '*[^0-6]*'),
        time_zone TEXT CHECK (length(time_zone) BETWEEN 1 AND 64),
        paused_until TEXT,
        alerts_on_until TEXT,
        updated_at TEXT NOT NULL,
        CHECK (quiet_start <> quiet_end),
        CHECK (
          (quiet_start IS NULL) = (quiet_end IS NULL)
          AND (quiet_start IS NULL) = (quiet_days IS NULL)
          AND (quiet_start IS NULL) = (time_zone IS NULL)
        )
      ) WITHOUT ROWID`,
      `CREATE TRIGGER alert_settings_of_people
      BEFORE INSERT ON alert_settings
      WHEN EXISTS (SELECT 1 FROM bots WHERE id = NEW.user_id)
      BEGIN
        SELECT RAISE(ABORT, 'a bot gets no alerts');
      END`,
    ],
  },
  {
    version: 46,
    name: "custom_emoji",
    statements: [
      // Messages and Reactions hold `:name:`, so a name never changes and removing
      // an emoji touches neither.
      `CREATE TABLE custom_emoji (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (
          length(name) BETWEEN 2 AND 30
          AND name NOT GLOB '*[^a-z0-9_-]*'
          AND name GLOB '*[a-z]*'
        ),
        object_key TEXT NOT NULL UNIQUE,
        content_type TEXT NOT NULL CHECK (
          content_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')
        ),
        byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 262144),
        added_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL
      )`,
      // No Unicode emoji starts with a colon.
      `CREATE TRIGGER message_reactions_custom_emoji_exists
      BEFORE INSERT ON message_reactions
      WHEN NEW.emoji GLOB ':*'
        AND NOT EXISTS (SELECT 1 FROM custom_emoji WHERE ':' || name || ':' = NEW.emoji)
      BEGIN
        SELECT RAISE(ABORT, 'no Custom emoji has this name');
      END`,
      // An upload in progress is a 'pending_avatar', like an Avatar's.
      `DROP VIEW r2_object_references`,
      `CREATE VIEW r2_object_references AS
        SELECT object_key, 'attachment' AS kind, stored AS required
          FROM attachments
        UNION ALL
        SELECT avatar_object_key, 'avatar', 1
          FROM users
         WHERE avatar_object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'custom_emoji', 1
          FROM custom_emoji
        UNION ALL
        SELECT object_key, 'pending_avatar', 0
          FROM pending_avatars`,
      // The shape of the view is the same, but backup scripts from before the
      // new kind refuse it. With a new version they do so right after the
      // upgrade, and say to upgrade them. With the old one they would work until
      // somebody added the first emoji, and then fail with no advice.
      `DROP VIEW backup_contract`,
      `CREATE VIEW backup_contract AS
        SELECT 2 AS version, seconds AS r2_delete_grace_seconds
          FROM r2_delete_grace`,
    ],
  },
  {
    version: 47,
    name: "link_previews",
    statements: [
      `ALTER TABLE messages ADD COLUMN link_preview_version INTEGER NOT NULL DEFAULT 0`,
      // A preview that the author removed keeps its row without content, so that
      // an edit that keeps the link doesn't bring it back.
      `CREATE TABLE link_previews (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
        url TEXT NOT NULL,
        title TEXT,
        description TEXT,
        object_key TEXT UNIQUE,
        content_type TEXT,
        byte_size INTEGER CHECK (byte_size BETWEEN 1 AND 2097152),
        width INTEGER,
        height INTEGER,
        removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
        created_at TEXT NOT NULL,
        CHECK (removed = (title IS NULL AND object_key IS NULL)),
        CHECK (
          (object_key IS NULL) = (content_type IS NULL)
          AND (object_key IS NULL) = (byte_size IS NULL)
          AND (object_key IS NULL) = (width IS NULL)
          AND (object_key IS NULL) = (height IS NULL)
        )
      )`,
      // An upload in progress is a 'pending_avatar', like a Custom emoji's. The
      // version goes up for the reason that Migration 46 gives.
      `DROP VIEW r2_object_references`,
      `CREATE VIEW r2_object_references AS
        SELECT object_key, 'attachment' AS kind, stored AS required
          FROM attachments
        UNION ALL
        SELECT avatar_object_key, 'avatar', 1
          FROM users
         WHERE avatar_object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'custom_emoji', 1
          FROM custom_emoji
        UNION ALL
        SELECT object_key, 'link_preview', 1
          FROM link_previews
         WHERE object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'pending_avatar', 0
          FROM pending_avatars`,
      `DROP VIEW backup_contract`,
      `CREATE VIEW backup_contract AS
        SELECT 3 AS version, seconds AS r2_delete_grace_seconds
          FROM r2_delete_grace`,
    ],
  },
  {
    version: 48,
    name: "scheduled_messages",
    statements: [
      // Messages that wait for their time. A row goes away in the transaction that
      // sends its Message. failure says why the last try did not work; such a row
      // waits for the Member, not for its time. seen_sequence is the newest Message of
      // the Conversation when it was scheduled: what came later, its author may not have read.
      `CREATE TABLE scheduled_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        root_message_id TEXT REFERENCES messages(id),
        body TEXT NOT NULL CHECK (body <> ''),
        client_message_id TEXT NOT NULL,
        send_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        seen_sequence INTEGER NOT NULL,
        failure TEXT CHECK (
          failure IN ('no_access', 'archived', 'no_recipient', 'thread_deleted', 'failed')
        ),
        UNIQUE (user_id, client_message_id)
      )`,
      `CREATE INDEX scheduled_messages_waiting_idx ON scheduled_messages(send_at)
        WHERE failure IS NULL`,
      `CREATE TRIGGER scheduled_messages_limit
      BEFORE INSERT ON scheduled_messages
      WHEN (SELECT COUNT(*) FROM scheduled_messages WHERE user_id = NEW.user_id) >= 100
      BEGIN
        SELECT RAISE(ABORT, 'a Member can have at most 100 scheduled Messages');
      END`,
    ],
  },
  {
    version: 49,
    name: "favorite_conversations",
    statements: [
      // A Member's Favorites. A row stays when the Member loses the Conversation, like
      // their Notification preference, and counts again if they get back in.
      `CREATE TABLE favorite_conversations (
        user_id TEXT NOT NULL REFERENCES users(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        added_at TEXT NOT NULL,
        PRIMARY KEY (user_id, conversation_id)
      ) WITHOUT ROWID`,
    ],
  },
  {
    version: 50,
    name: "voice_messages",
    statements: [
      // The length of an Attachment that was recorded as a Voice message; null for other files.
      // The recorder measures it, because browsers write no length into what they record.
      `ALTER TABLE attachments ADD COLUMN voice_duration_ms INTEGER
        CHECK (voice_duration_ms IS NULL OR voice_duration_ms BETWEEN 1 AND 300000)`,
    ],
  },
  {
    version: 51,
    name: "polls",
    statements: [
      // The choices never change, so they are one JSON list, and a vote names the place of its choice in it.
      `CREATE TABLE polls (
        message_id TEXT PRIMARY KEY REFERENCES messages(id),
        options TEXT NOT NULL,
        multiple INTEGER NOT NULL CHECK (multiple IN (0, 1)),
        closed_at TEXT,
        version INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID`,
      `CREATE TABLE poll_votes (
        message_id TEXT NOT NULL REFERENCES polls(message_id),
        user_id TEXT NOT NULL REFERENCES users(id),
        option_index INTEGER NOT NULL,
        voted_at TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id, option_index)
      ) WITHOUT ROWID`,
    ],
  },
  {
    version: 52,
    name: "slack_import",
    statements: [
      `CREATE TABLE slack_imports (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('importing', 'publishing', 'published', 'removing')),
        created_by TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        published_at TEXT
      ) WITHOUT ROWID`,
      `CREATE UNIQUE INDEX slack_imports_one_at_a_time_idx ON slack_imports((1)) WHERE status != 'published'`,
      `CREATE TABLE slack_import_people (
        import_id TEXT NOT NULL REFERENCES slack_imports(id),
        slack_key TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY (import_id, slack_key)
      ) WITHOUT ROWID`,
      `CREATE INDEX slack_import_people_user_idx ON slack_import_people(user_id)`,
      // `members` is a JSON list of User IDs, who join when the import is published. The Channel is
      // deleted before its row here, which is what allows that, so the row can't refer to it.
      `CREATE TABLE slack_import_channels (
        import_id TEXT NOT NULL REFERENCES slack_imports(id),
        slack_key TEXT NOT NULL,
        conversation_id TEXT NOT NULL UNIQUE,
        archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
        members TEXT NOT NULL,
        messages INTEGER NOT NULL DEFAULT 0,
        last_ts TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (import_id, slack_key)
      ) WITHOUT ROWID`,
      // Without it, deleting a Message looks through all of them for Replies to it.
      `CREATE INDEX messages_root_idx ON messages(root_message_id) WHERE root_message_id IS NOT NULL`,
      // Finds what was edited since an import, which nobody may remove.
      `CREATE INDEX messages_edited_idx ON messages(conversation_id, edited_at) WHERE edited_at IS NOT NULL`,
      // Nothing is ever deleted, except what an import brought, while that import is being removed (ADR-0020).
      "DROP TRIGGER messages_no_delete",
      `CREATE TRIGGER messages_no_delete
      BEFORE DELETE ON messages
      WHEN NOT EXISTS (
        SELECT 1 FROM slack_import_channels c JOIN slack_imports i ON i.id = c.import_id
         WHERE c.conversation_id = OLD.conversation_id AND i.status = 'removing'
      )
      BEGIN
        SELECT RAISE(ABORT, 'messages cannot be deleted');
      END`,
      "DROP TRIGGER channels_no_delete",
      `CREATE TRIGGER channels_no_delete
      BEFORE DELETE ON channels
      WHEN NOT EXISTS (
        SELECT 1 FROM slack_import_channels c JOIN slack_imports i ON i.id = c.import_id
         WHERE c.conversation_id = OLD.conversation_id AND i.status = 'removing'
      )
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be deleted');
      END`,
      "DROP TRIGGER users_no_delete",
      `CREATE TRIGGER users_no_delete
      BEFORE DELETE ON users
      WHEN substr(OLD.id, 1, 4) != 'imp_'
      BEGIN
        SELECT RAISE(ABORT, 'users cannot be deleted');
      END`,
      // An imported Channel is private and without members, so hidden from everyone, except while it is published.
      "DROP TRIGGER channels_immutable",
      `CREATE TRIGGER channels_immutable
      BEFORE UPDATE OF conversation_id, visibility, is_general, created_at ON channels
      WHEN NEW.conversation_id != OLD.conversation_id
        OR NEW.is_general != OLD.is_general
        OR NEW.created_at != OLD.created_at
        OR (NEW.visibility != OLD.visibility AND NOT EXISTS (
          SELECT 1 FROM slack_import_channels c JOIN slack_imports i ON i.id = c.import_id
           WHERE c.conversation_id = OLD.conversation_id
             AND i.status = CASE NEW.visibility WHEN 'public' THEN 'publishing' ELSE 'removing' END
        ))
      BEGIN
        SELECT RAISE(ABORT, 'channels cannot be modified after creation');
      END`,
    ],
  },
  {
    version: 53,
    name: "attachment_previews",
    statements: [
      // The small picture that stands for a large photo in a Conversation, made by the browser that uploads it.
      `ALTER TABLE attachments ADD COLUMN preview_object_key TEXT`,
      `ALTER TABLE attachments ADD COLUMN preview_content_type TEXT`,
      `ALTER TABLE attachments ADD COLUMN preview_byte_size INTEGER
        CHECK (preview_byte_size IS NULL OR preview_byte_size BETWEEN 1 AND 262144)`,
      `ALTER TABLE attachments ADD COLUMN preview_width INTEGER
        CHECK (preview_width IS NULL OR preview_width BETWEEN 1 AND 1024)`,
      // On the last column, so that it can name all of them.
      `ALTER TABLE attachments ADD COLUMN preview_height INTEGER
        CHECK (preview_height IS NULL OR preview_height BETWEEN 1 AND 1024)
        CHECK (
          (preview_object_key IS NULL) = (preview_content_type IS NULL)
          AND (preview_object_key IS NULL) = (preview_byte_size IS NULL)
          AND (preview_object_key IS NULL) = (preview_width IS NULL)
          AND (preview_object_key IS NULL) = (preview_height IS NULL)
        )`,
      `CREATE UNIQUE INDEX attachments_preview_object_key_idx ON attachments(preview_object_key)
        WHERE preview_object_key IS NOT NULL`,
      // An upload in progress is a 'pending_avatar', like a Custom emoji's. The
      // version goes up for the reason that Migration 46 gives.
      `DROP VIEW r2_object_references`,
      // In two levels, because workerd allows five SELECTs in one UNION.
      `CREATE VIEW r2_object_references AS
        SELECT object_key, kind, required
          FROM (
            SELECT object_key, 'attachment' AS kind, stored AS required
              FROM attachments
            UNION ALL
            SELECT preview_object_key, 'attachment_preview', 1
              FROM attachments
             WHERE preview_object_key IS NOT NULL
          )
        UNION ALL
        SELECT avatar_object_key, 'avatar', 1
          FROM users
         WHERE avatar_object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'custom_emoji', 1
          FROM custom_emoji
        UNION ALL
        SELECT object_key, 'link_preview', 1
          FROM link_previews
         WHERE object_key IS NOT NULL
        UNION ALL
        SELECT object_key, 'pending_avatar', 0
          FROM pending_avatars`,
      `DROP VIEW backup_contract`,
      `CREATE VIEW backup_contract AS
        SELECT 4 AS version, seconds AS r2_delete_grace_seconds
          FROM r2_delete_grace`,
    ],
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export class SchemaMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaMismatchError";
  }
}

/**
 * Throws if a database recorded at schema 18 lacks what the released
 * Migration 18 creates. Development databases that ran an unreleased form of
 * Migration 18 are at schema 18 without it, and would otherwise fail later
 * with a bare "no such table" or "no such column".
 */
export function assertMigration18Schema(
  sql: { exec(query: string): { toArray(): Array<Record<string, unknown>> } },
): void {
  const tables = new Map(
    sql
      .exec(
        "SELECT name, sql FROM sqlite_master WHERE name IN ('search_index_rebuild', 'search_unindexed_messages')",
      )
      .toArray()
      .map((row) => [String(row.name), String(row.sql)]),
  );
  if (!tables.has("search_unindexed_messages") || !/\btotal\b/.test(tables.get("search_index_rebuild") ?? "")) {
    throw new SchemaMismatchError(
      "The database is at schema 18 but lacks tables the released Migration 18 creates, so an unreleased form of Migration 18 wrote it. No release ships that form; reset the development database.",
    );
  }
}

function validateMigrations(migrations: readonly Migration[]): void {
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index];
    if (migration === undefined) {
      continue;
    }
    const expectedVersion = index + 1;
    if (migration.version !== expectedVersion) {
      throw new MigrationPlanError(
        `Migration at index ${index} has version ${migration.version}; expected ${expectedVersion} (versions must be contiguous from 1).`,
      );
    }
    if (migration.name.trim().length === 0) {
      throw new MigrationPlanError(`Migration version ${migration.version} must have a name.`);
    }
    if (
      migration.statements.length === 0 ||
      migration.statements.some((statement) => statement.trim().length === 0)
    ) {
      throw new MigrationPlanError(
        `Migration version ${migration.version} (${migration.name}) must contain at least one non-empty SQL statement.`,
      );
    }
  }
}

/**
 * Returns the migrations that still need to run for a database whose highest
 * applied migration is `appliedVersion`.
 *
 * Refuses to run if the stored schema is newer than this build knows about:
 * downgrading an application against newer data is not safe.
 */
export function planMigrations(
  appliedVersion: number,
  migrations: readonly Migration[] = MIGRATIONS,
): Migration[] {
  validateMigrations(migrations);

  if (!Number.isInteger(appliedVersion) || appliedVersion < 0) {
    throw new MigrationPlanError(
      `Applied schema version must be a non-negative integer; received ${String(appliedVersion)}.`,
    );
  }

  const latestVersion = migrations.length;
  if (appliedVersion > latestVersion) {
    throw new MigrationPlanError(
      `Database schema version ${appliedVersion} is newer than the newest migration ${latestVersion} in this build; refusing to run an older application against newer data.`,
    );
  }

  return migrations.filter((migration) => migration.version > appliedVersion);
}
