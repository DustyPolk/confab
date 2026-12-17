import { DurableObject } from "cloudflare:workers";

import {
  resolveAttachmentCleanupSweepSeconds,
  resolveAttachmentPendingTtlSeconds,
  resolveAttachmentQuotas,
  resolveAvatarPendingTtlSeconds,
  resolveRateLimit,
  resolveSetupUrl,
} from "./config";
import {
  createPendingAttachment as createPendingAttachmentInTransaction,
  discardPendingAttachment as discardPendingAttachmentInTransaction,
  expirePendingAttachments as expirePendingAttachmentsInTransaction,
  hasAttachmentMaintenanceWork as hasAttachmentMaintenanceWorkInTransaction,
  listAttachmentCleanupRows as listAttachmentCleanupRowsInTransaction,
  removeAttachmentCleanupRows as removeAttachmentCleanupRowsInTransaction,
  resolveAttachmentDownload as resolveAttachmentDownloadInTransaction,
  type CreatePendingAttachmentInput,
  type CreatePendingAttachmentResult,
  type DiscardPendingAttachmentInput,
  type DiscardPendingAttachmentResult,
  type ResolveAttachmentDownloadInput,
  type ResolveAttachmentDownloadResult,
} from "./domain/attachments";
import {
  deleteQueuedObjectKeys,
  probeAttachmentStorage,
} from "./storage/attachments";
import {
  beginAvatarUpload as beginAvatarUploadInTransaction,
  discardPendingAvatar as discardPendingAvatarInTransaction,
  expirePendingAvatars as expirePendingAvatarsInTransaction,
  hasAvatarMaintenanceWork as hasAvatarMaintenanceWorkInTransaction,
  listAvatarCleanupRows as listAvatarCleanupRowsInTransaction,
  removeAvatarCleanupRows as removeAvatarCleanupRowsInTransaction,
  removeUserAvatar as removeUserAvatarInTransaction,
  resolveAvatarDownload as resolveAvatarDownloadInTransaction,
  setUserAvatar as setUserAvatarInTransaction,
  type BeginAvatarUploadInput,
  type BeginAvatarUploadResult,
  type DiscardPendingAvatarInput,
  type DiscardPendingAvatarResult,
  type RemoveUserAvatarInput,
  type RemoveUserAvatarResult,
  type ResolveAvatarDownloadInput,
  type ResolveAvatarDownloadResult,
  type SetUserAvatarInput,
  type SetUserAvatarResult,
} from "./domain/avatars";
import {
  authenticateSession as readAuthenticatedSession,
  beginSignIn as evaluateSignInAttempt,
  beginPasswordChange as beginPasswordChangeInTransaction,
  completeSignIn as completeSignInInTransaction,
  completePasswordChange as completePasswordChangeInTransaction,
  hasPrunableSessions as hasPrunableSessionsInTransaction,
  nextActiveSessionExpiryMs as nextActiveSessionExpiryMsInTransaction,
  pruneSessions as pruneSessionsInTransaction,
  revokeSessionById as revokeSessionRecord,
  updateDisplayName as updateDisplayNameInTransaction,
  type AuthenticatedSession,
  type BeginSignInInput,
  type BeginSignInResult,
  type BeginPasswordChangeInput,
  type BeginPasswordChangeResult,
  type CompleteSignInInput,
  type CompleteSignInResult,
  type CompletePasswordChangeInput,
  type CompletePasswordChangeResult,
  type UpdateDisplayNameInput,
  type UpdateDisplayNameResult,
} from "./domain/auth";
import {
  hasRateLimitBuckets as hasRateLimitBucketsInTransaction,
  pruneExpiredRateLimitBuckets as pruneExpiredRateLimitBucketsInTransaction,
} from "./domain/rate-limit";
import {
  beginSetupAttempt as evaluateSetupAttempt,
  clearSetupTokenIfPresent,
  completeSetup as completeSetupInTransaction,
  getSetupStatus as readSetupStatus,
  storeSetupToken,
  workspaceExists,
  type CompleteSetupInput,
  type CompleteSetupResult,
  type SetupAttemptInput,
  type SetupAttemptResult,
  type SetupStatus,
} from "./domain/setup";
import {
  beginInviteAccept as beginInviteAcceptInTransaction,
  completeInviteAccept as completeInviteAcceptInTransaction,
  createInvite as createInviteInTransaction,
  inspectInvite as inspectInviteInTransaction,
  listInvites as listInvitesInTransaction,
  revokeInvite as revokeInviteInTransaction,
  type BeginInviteAcceptInput,
  type BeginInviteAcceptResult,
  type CompleteInviteAcceptInput,
  type CompleteInviteAcceptResult,
  type CreateInviteInput,
  type CreateInviteResult,
  type InspectInviteInput,
  type InspectInviteResult,
  type ListInvitesInput,
  type ListInvitesResult,
  type RevokeInviteInput,
  type RevokeInviteResult,
} from "./domain/invites";
import { toUserDirectoryIdentity } from "./auth/presentation";
import {
  addChannelMember as addChannelMemberInTransaction,
  createChannel as createChannelInTransaction,
  joinChannel as joinChannelInTransaction,
  leaveChannel as leaveChannelInTransaction,
  listChannelMembers as listChannelMembersInTransaction,
  listPublicChannels as listPublicChannelsInTransaction,
  removeChannelMember as removeChannelMemberInTransaction,
  type AddChannelMemberInput,
  type AddChannelMemberResult,
  type CreateChannelInput,
  type CreateChannelResult,
  type JoinChannelInput,
  type JoinChannelResult,
  type LeaveChannelInput,
  type LeaveChannelResult,
  type ListChannelMembersInput,
  type ListChannelMembersResult,
  type ListPublicChannelsInput,
  type ListPublicChannelsResult,
  type RemoveChannelMemberInput,
  type RemoveChannelMemberResult,
} from "./domain/channels";
import {
  listConversations as listConversationsInTransaction,
  type ListConversationsInput,
  type ListConversationsResult,
} from "./domain/conversations";
import {
  markConversationRead as markConversationReadInTransaction,
  markThreadRead as markThreadReadInTransaction,
  type MarkConversationReadInput,
  type MarkConversationReadResult,
  type MarkThreadReadInput,
  type MarkThreadReadResult,
} from "./domain/read-state";
import {
  listMentions as listMentionsInTransaction,
  type ListMentionsInput,
  type ListMentionsResult,
} from "./domain/mention-view";
import {
  deleteMessage as deleteMessageInTransaction,
  editMessage as editMessageInTransaction,
  listMessages as listMessagesInTransaction,
  sendMessage as sendMessageInTransaction,
  type DeleteMessageInput,
  type DeleteMessageResult,
  type EditMessageInput,
  type EditMessageResult,
  type ListMessagesInput,
  type ListMessagesResult,
  type SendMessageInput,
  type SendMessageResult,
} from "./domain/messages";
import {
  addReaction as addReactionInTransaction,
  removeReaction as removeReactionInTransaction,
  type AddReactionInput,
  type AddReactionResult,
  type RemoveReactionInput,
  type RemoveReactionResult,
} from "./domain/reactions";
import {
  sendDirectMessage as sendDirectMessageInTransaction,
  type SendDirectMessageInput,
  type SendDirectMessageResult,
} from "./domain/dms";
import {
  getThread as getThreadInTransaction,
  sendReply as sendReplyInTransaction,
  type GetThreadInput,
  type GetThreadResult,
  type SendReplyInput,
  type SendReplyResult,
} from "./domain/threads";
import {
  listAdminMembers as listAdminMembersInTransaction,
  listDirectoryMembers as listDirectoryMembersInTransaction,
  updateMember as updateMemberInTransaction,
  type ListAdminMembersInput,
  type ListAdminMembersResult,
  type UpdateMemberInput,
  type UpdateMemberResult,
} from "./domain/members";
import {
  beginPasswordResetAccept as beginPasswordResetAcceptInTransaction,
  completePasswordResetAccept as completePasswordResetAcceptInTransaction,
  createPasswordReset as createPasswordResetInTransaction,
  inspectPasswordReset as inspectPasswordResetInTransaction,
  type BeginPasswordResetAcceptInput,
  type BeginPasswordResetAcceptResult,
  type CompletePasswordResetAcceptInput,
  type CompletePasswordResetAcceptResult,
  type CreatePasswordResetInput,
  type CreatePasswordResetResult,
  type InspectPasswordResetInput,
  type InspectPasswordResetResult,
} from "./domain/password-resets";
import {
  renameWorkspace as renameWorkspaceInTransaction,
  type RenameWorkspaceInput,
  type RenameWorkspaceResult,
} from "./domain/workspace";
import type { Env } from "./env";
import {
  logHealthCheckFailure,
  logSetupCompleted,
  logSetupRequired,
  logWorkspaceError,
  type WorkspaceErrorMessage,
  type WorkspaceNamedError,
} from "./logging";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, planMigrations } from "./migrations";
import {
  acceptRealtimeUpgrade,
  closeSocketsForSession,
  closeSocketsForUser,
  publishConversationUpdated,
  publishMessageCreated,
  publishMessageDeleted,
  publishMessageEdited,
  publishReactionUpdated,
  publishReadStateUpdated,
  publishReplyCreated,
  publishUserUpdated,
} from "./realtime/hub";
import { generateSetupToken, hashSetupToken } from "./security/tokens";
import { attachmentMaintenanceAt } from "../shared/attachments";
import { REALTIME_CLOSE_REASONS } from "../shared/realtime";
import type { MemberDirectoryEntry } from "../shared/api";

export interface WorkspaceHealth {
  /** The Workspace DO answered an RPC call. */
  workspace: boolean;
  /** The DO's SQLite store is readable and migrated to this build's schema. */
  storage: boolean;
  /** The local R2 `FILES` binding is reachable (non-mutating `head` probe). */
  files: boolean;
}

const CREATE_SCHEMA_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

/**
 * The single Workspace Durable Object: the transaction boundary and single
 * writer for all Workspace state, including SQLite schema migrations.
 */
export class Workspace extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Run migrations and first-run setup state initialization before any RPC
    // is delivered, so a fresh deployment always has a current setup token (and
    // logs it) before the first request is answered.
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.migrate();
        await this.initializeSetupState();
        await this.ensureMaintenanceAlarm();
      } catch (error) {
        logWorkspaceError({ msg: "workspace startup failed", error });
        throw error;
      }
    });
  }

  /**
   * WebSocket upgrade requests forwarded by the Worker for `/ws`. The DO
   * re-validates Origin and the session cookie before accepting a hibernatable
   * socket tagged with the User and session id.
   */
  override async fetch(request: Request): Promise<Response> {
    return acceptRealtimeUpgrade(this.ctx, this.env, request);
  }

  /**
   * Client frames are ignored: the stream is server-push only, and mutations
   * remain HTTP requests. Implemented so hibernated sockets wake the DO without
   * treating arbitrary client data as protocol.
   */
  override async webSocketMessage(
    _webSocket: WebSocket,
    _message: string | ArrayBuffer,
  ): Promise<void> {
    // Intentionally empty: server-push only.
  }

  /** Completes the close handshake for a closing client socket. */
  override async webSocketClose(
    webSocket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      webSocket.close(code, reason);
    } catch {
      // The socket is already closed.
    }
  }

  override async webSocketError(_webSocket: WebSocket, _error: unknown): Promise<void> {
  }

  /**
   * Durable Object maintenance alarm: sweeps expired pending Attachments,
   * prunes expired/revoked sessions and expired rate-limit buckets, and retries
   * queued R2 object deletions, then reschedules if work remains.
   */
  override async alarm(): Promise<void> {
    await this.runMaintenance();
  }

  /**
   * Computes the next maintenance alarm timestamp in ms, or null when nothing
   * requires future cleanup. Cadence work (pending Attachments, queued R2
   * deletes, prunable sessions, or rate-limit buckets) runs on the configured
   * sweep cadence; otherwise, active sessions schedule a wake-up at their
   * earliest expiry.
   */
  private computeNextMaintenanceAlarmAt(nowMs: number): number | null {
    const sql = this.ctx.storage.sql;
    const sweepSeconds = resolveAttachmentCleanupSweepSeconds(this.env);
    const hasCadenceWork =
      hasAttachmentMaintenanceWorkInTransaction(sql) ||
      hasAvatarMaintenanceWorkInTransaction(sql) ||
      hasPrunableSessionsInTransaction(sql, nowMs) ||
      hasRateLimitBucketsInTransaction(sql);
    if (hasCadenceWork) {
      return attachmentMaintenanceAt(nowMs, sweepSeconds);
    }
    const nextSessionExpiry = nextActiveSessionExpiryMsInTransaction(sql);
    if (nextSessionExpiry === null) {
      return null;
    }
    return Math.max(attachmentMaintenanceAt(nowMs, sweepSeconds), nextSessionExpiry);
  }

  /**
   * Ensures a maintenance alarm is scheduled while pending Attachment expiry,
   * queued R2 cleanup, sessions, or rate-limit buckets exist. Never pushes an
   * earlier existing alarm later.
   */
  private async ensureMaintenanceAlarm(): Promise<void> {
    const nextAt = this.ctx.storage.transactionSync(() =>
      this.computeNextMaintenanceAlarmAt(Date.now()),
    );
    if (nextAt === null) {
      return;
    }
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > nextAt) {
      await this.ctx.storage.setAlarm(nextAt);
    }
  }

  /**
   * Drains one SQLite R2 cleanup queue (`attachment_cleanup` or
   * `avatar_cleanup`): deletes queued objects one key at a time, removes only
   * succeeded rows, and logs a safe retry notice if any delete failed.
   */
  private async drainCleanupQueue(queue: {
    listObjectKeys: (sql: SqlStorage) => string[];
    removeObjectKeys: (sql: SqlStorage, objectKeys: readonly string[]) => void;
    retryMessage: WorkspaceErrorMessage;
    retryErrorName: WorkspaceNamedError;
  }): Promise<void> {
    const objectKeys = this.ctx.storage.transactionSync(() =>
      queue.listObjectKeys(this.ctx.storage.sql),
    );
    if (objectKeys.length === 0) {
      return;
    }
    const outcome = await deleteQueuedObjectKeys(this.env.FILES, objectKeys);
    if (outcome.deletedKeys.length > 0) {
      this.ctx.storage.transactionSync(() =>
        queue.removeObjectKeys(this.ctx.storage.sql, outcome.deletedKeys),
      );
    }
    if (outcome.failedKeys.length > 0) {
      // No filenames, keys, or bytes in logs: only that a retry is pending.
      logWorkspaceError({
        msg: queue.retryMessage,
        errorName: queue.retryErrorName,
      });
    }
  }

  /**
   * Runs one maintenance pass: removes expired pending Attachments and expired
   * pending Avatar reservations, prunes expired/revoked sessions and expired
   * rate-limit buckets, and attempts queued R2 object deletions across both
   * cleanup queues. Successfully deleted queue rows are removed; failed keys
   * remain queued and an alarm is scheduled for the next sweep.
   */
  private async runMaintenance(): Promise<void> {
    try {
      const nowMs = Date.now();
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        expirePendingAttachmentsInTransaction(sql, nowMs);
        expirePendingAvatarsInTransaction(sql, nowMs);
        pruneSessionsInTransaction(sql, nowMs);
        pruneExpiredRateLimitBucketsInTransaction(sql, this.env, nowMs);
      });
      await this.drainCleanupQueue({
        listObjectKeys: (sql) =>
          listAttachmentCleanupRowsInTransaction(sql).map((row) => row.object_key),
        removeObjectKeys: removeAttachmentCleanupRowsInTransaction,
        retryMessage: "attachment cleanup retry scheduled",
        retryErrorName: "AttachmentCleanupError",
      });
      await this.drainCleanupQueue({
        listObjectKeys: (sql) =>
          listAvatarCleanupRowsInTransaction(sql).map((row) => row.object_key),
        removeObjectKeys: removeAvatarCleanupRowsInTransaction,
        retryMessage: "avatar cleanup retry scheduled",
        retryErrorName: "AvatarCleanupError",
      });
      const nextAt = this.ctx.storage.transactionSync(() =>
        this.computeNextMaintenanceAlarmAt(Date.now()),
      );
      if (nextAt !== null) {
        await this.ctx.storage.setAlarm(nextAt);
      }
    } catch (error) {
      logWorkspaceError({ msg: "attachment maintenance failed", error });
      try {
        await this.ctx.storage.setAlarm(
          attachmentMaintenanceAt(
            Date.now(),
            resolveAttachmentCleanupSweepSeconds(this.env),
          ),
        );
      } catch {
        // The next mutation or DO restart schedules maintenance again.
      }
    }
  }

  /**
   * Applies pending application migrations inside one SQLite transaction.
   * Idempotent: already-applied migrations are skipped, so it is safe to call
   * again when a DO instance handles a request.
   */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    const appliedAt = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      sql.exec(CREATE_SCHEMA_MIGRATIONS_TABLE);
      const row = sql
        .exec<{ version: number }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
        .one();
      const appliedVersion = Number(row.version);
      for (const migration of planMigrations(appliedVersion, MIGRATIONS)) {
        for (const statement of migration.statements) {
          sql.exec(statement);
        }
        sql.exec(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          migration.version,
          migration.name,
          appliedAt,
        );
      }
    });
  }

  /**
   * While no Workspace exists, generates a fresh setup token, stores only its
   * hash, and logs the setup URL and token to stdout. Restarting the DO before
   * setup therefore rotates the token and invalidates the previous one. Once a
   * Workspace exists, any stale token hash is cleared and nothing is logged.
   */
  private async initializeSetupState(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = new Date().toISOString();

    if (workspaceExists(sql)) {
      this.ctx.storage.transactionSync(() => clearSetupTokenIfPresent(sql, now));
      return;
    }

    const setupToken = generateSetupToken();
    const tokenHash = await hashSetupToken(setupToken);
    this.ctx.storage.transactionSync(() => storeSetupToken(sql, tokenHash, now));

    const setupUrl = resolveSetupUrl(this.env);
    if (setupUrl === null) {
      logWorkspaceError({
        msg: "first-run setup URL unavailable",
        errorName: "ConfigurationError",
      });
    }
    logSetupRequired({ setupUrl, setupToken });
  }

  /** Reports whether first-run setup is still required. */
  async getSetupStatus(): Promise<SetupStatus> {
    return readSetupStatus(this.ctx.storage.sql);
  }

  /** Atomically checks setup state, applies throttling, and verifies the setup token hash. */
  async beginSetupAttempt(input: SetupAttemptInput): Promise<SetupAttemptResult> {
    const result = this.ctx.storage.transactionSync(() =>
      evaluateSetupAttempt(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically creates the Workspace, first Admin, session, and #general
   * Channel, consumes the setup token, and closes setup.
   */
  async completeSetup(input: CompleteSetupInput): Promise<CompleteSetupResult> {
    const result = this.ctx.storage.transactionSync(() =>
      completeSetupInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      logSetupCompleted({
        workspaceId: input.workspaceId,
        adminUserId: input.userId,
      });
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /**
   * Validates a session token hash, rolls the 30-day expiry forward, and
   * returns the acting identity and session id, or null when the session is
   * not usable.
   */
  async authenticateSession(input: { tokenHash: string }): Promise<AuthenticatedSession | null> {
    return this.ctx.storage.transactionSync(() =>
      readAuthenticatedSession(this.ctx.storage.sql, input.tokenHash, Date.now()),
    );
  }

  /**
   * Atomically consumes a sign-in throttling attempt and reads the candidate
   * User's stored password hash and Membership status by normalized email.
   */
  async beginSignIn(input: BeginSignInInput): Promise<BeginSignInResult> {
    const result = this.ctx.storage.transactionSync(() =>
      evaluateSignInAttempt(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically creates a fresh session after the Worker verified the password
   * hash, rotating out any session presented on the sign-in request.
   */
  async completeSignIn(input: CompleteSignInInput): Promise<CompleteSignInResult> {
    const result = this.ctx.storage.transactionSync(() =>
      completeSignInInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      if (result.revokedSessionId !== null) {
        // Signing in from a shared device rotates the presented session out; any
        // socket authenticated by that session must stop receiving events.
        closeSocketsForSession(this.ctx, result.revokedSessionId);
      }
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /**
   * Revokes one server-side session record (used by sign-out) and closes every
   * WebSocket authenticated by that session so a signed-out session cannot keep
   * receiving events.
   */
  async revokeSession(input: { sessionId: string }): Promise<boolean> {
    const revoked = this.ctx.storage.transactionSync(() =>
      revokeSessionRecord(this.ctx.storage.sql, input.sessionId, Date.now()),
    );
    if (revoked) {
      closeSocketsForSession(this.ctx, input.sessionId);
      await this.ensureMaintenanceAlarm();
    }
    return revoked;
  }

  /**
   * Updates the display name of an active User, broadcasts `user.updated` to
   * all active Workspace sockets after commit, and returns the refreshed identity.
   */
  async updateDisplayName(input: UpdateDisplayNameInput): Promise<UpdateDisplayNameResult> {
    const result = this.ctx.storage.transactionSync(() =>
      updateDisplayNameInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "updated") {
      publishUserUpdated(this.ctx, toUserDirectoryIdentity(result.identity.user));
    }
    return result;
  }

  /**
   * Reserves an in-flight Avatar upload in SQLite and enforces per-Member
   * Avatar upload rate limiting before any bytes are written to local R2.
   */
  async beginAvatarUpload(input: BeginAvatarUploadInput): Promise<BeginAvatarUploadResult> {
    const result = this.ctx.storage.transactionSync(() =>
      beginAvatarUploadInTransaction(
        this.ctx.storage.sql,
        input,
        {
          pendingTtlSeconds: resolveAvatarPendingTtlSeconds(this.env),
          uploadRateLimit: resolveRateLimit(this.env, "avatarUpload"),
        },
        Date.now(),
      ),
    );
    if (result.status !== "unauthenticated") {
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /**
   * Discards an in-flight pending Avatar reservation after a failed upload,
   * queues its R2 object key for cleanup, and awaits immediate maintenance.
   */
  async discardPendingAvatar(
    input: DiscardPendingAvatarInput,
  ): Promise<DiscardPendingAvatarResult> {
    const result = this.ctx.storage.transactionSync(() =>
      discardPendingAvatarInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "discarded") {
      await this.runMaintenance();
    }
    return result;
  }

  /**
   * Promotes a reserved Avatar upload for an active User, broadcasts
   * `user.updated` to all active Workspace sockets, and awaits cleanup of
   * any superseded or abandoned R2 object key after commit.
   */
  async setUserAvatar(input: SetUserAvatarInput): Promise<SetUserAvatarResult> {
    const result = this.ctx.storage.transactionSync(() =>
      setUserAvatarInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "updated") {
      publishUserUpdated(this.ctx, toUserDirectoryIdentity(result.identity.user));
    }
    if (result.queuedCleanup) {
      await this.runMaintenance();
    }
    return result;
  }

  /**
   * Removes an active User's custom Avatar so they fall back to generated
   * initials, broadcasts `user.updated` when an Avatar was removed, and
   * awaits cleanup of the removed R2 object key after commit.
   */
  async removeUserAvatar(input: RemoveUserAvatarInput): Promise<RemoveUserAvatarResult> {
    const result = this.ctx.storage.transactionSync(() =>
      removeUserAvatarInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "updated" && result.queuedCleanup) {
      publishUserUpdated(this.ctx, toUserDirectoryIdentity(result.identity.user));
      await this.runMaintenance();
    }
    return result;
  }

  /** Resolves an Avatar image for download by an authenticated active Member. */
  async resolveAvatarDownload(
    input: ResolveAvatarDownloadInput,
  ): Promise<ResolveAvatarDownloadResult> {
    return this.ctx.storage.transactionSync(() =>
      resolveAvatarDownloadInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Atomically re-validates the current session, applies per-User password
   * change throttling, and returns the stored hash for the Worker to verify.
   */
  async beginPasswordChange(input: BeginPasswordChangeInput): Promise<BeginPasswordChangeResult> {
    const result = this.ctx.storage.transactionSync(() =>
      beginPasswordChangeInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically installs a verified new password hash, rotates to a fresh
   * session, revokes every prior session for the User, closes stale sockets
   * bound to revoked sessions, and clears the throttle window.
   */
  async completePasswordChange(
    input: CompletePasswordChangeInput,
  ): Promise<CompletePasswordChangeResult> {
    const result = this.ctx.storage.transactionSync(() =>
      completePasswordChangeInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "changed") {
      // Every prior session for this Member was revoked. Other sessions
      // receive immediate `session.revoked` + 4001 so other devices sign out
      // right away, while sockets bound to the rotated current session
      // (`input.sessionId`) close cleanly with `1000 "session_rotated"` so
      // the active browser tab reconnects with the rotated Set-Cookie header
      // instead of racing `GET /api/auth/me` with the old cookie.
      closeSocketsForUser(this.ctx, input.userId, {
        exceptSessionId: input.newSessionId,
        rotatedSessionId: input.sessionId,
      });
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /**
   * Atomically re-checks Admin authority and the Admin's throttle, rejects
   * emails already owned by a User, and stores a new hashed invite.
   */
  async createInvite(input: CreateInviteInput): Promise<CreateInviteResult> {
    const result = this.ctx.storage.transactionSync(() =>
      createInviteInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /** Lists invite metadata and derived statuses for an active Admin. */
  async listInvites(input: ListInvitesInput): Promise<ListInvitesResult> {
    return this.ctx.storage.transactionSync(() =>
      listInvitesInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
  }

  /** Revokes a pending invite for an active Admin. */
  async revokeInvite(input: RevokeInviteInput): Promise<RevokeInviteResult> {
    const result = this.ctx.storage.transactionSync(() =>
      revokeInviteInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically consumes an inspection throttle attempt and returns bound
   * invite details only when the token hash matches a valid pending invite.
   */
  async inspectInvite(input: InspectInviteInput): Promise<InspectInviteResult> {
    const result = this.ctx.storage.transactionSync(() =>
      inspectInviteInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically consumes an acceptance attempt and checks the pending invite,
   * bound email, and Handle availability before the Worker spends KDF work.
   */
  async beginInviteAccept(input: BeginInviteAcceptInput): Promise<BeginInviteAcceptResult> {
    const result = this.ctx.storage.transactionSync(() =>
      beginInviteAcceptInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically creates the invitee's User, Member Membership, #general
   * membership, and session, and consumes the invite. Accepting while
   * presenting an existing session rotates that session out; any socket
   * authenticated by it is closed so it stops receiving events.
   */
  async completeInviteAccept(
    input: CompleteInviteAcceptInput,
  ): Promise<CompleteInviteAcceptResult> {
    const result = this.ctx.storage.transactionSync(() =>
      completeInviteAcceptInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      if (result.revokedSessionId !== null) {
        // Accepting an invite from an existing browser rotates the presented
        // session out; any socket authenticated by that session must stop
        // receiving events. A presented token matching no active session revokes
        // nothing and closes nothing.
        closeSocketsForSession(this.ctx, result.revokedSessionId);
      }
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /** Lists every Member with email, role, status, timestamps, Avatar, and reset metadata for an active Admin. */
  async listAdminMembers(input: ListAdminMembersInput): Promise<ListAdminMembersResult> {
    return this.ctx.storage.transactionSync(() =>
      listAdminMembersInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
  }

  /** Lists active Members for pickers: ID, Handle, display name, and derived Avatar only. */
  async listMemberDirectory(): Promise<MemberDirectoryEntry[]> {
    return this.ctx.storage.transactionSync(() =>
      listDirectoryMembersInTransaction(this.ctx.storage.sql),
    );
  }

  /** Lists the public Channel directory with joined status for an active Member. */
  async listPublicChannels(input: ListPublicChannelsInput): Promise<ListPublicChannelsResult> {
    return this.ctx.storage.transactionSync(() =>
      listPublicChannelsInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Atomically creates a Channel and auto-joins its creator. The creator's
   * tabs receive a `conversation.updated` summary; there is no global directory
   * broadcast to other Members.
   */
  async createChannel(input: CreateChannelInput): Promise<CreateChannelResult> {
    const result = this.ctx.storage.transactionSync(() =>
      createChannelInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      publishConversationUpdated(this.ctx, result.channel.id, [input.actingUserId]);
    }
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /** Lists the acting Member's sidebar Conversation summaries. */
  async listConversations(input: ListConversationsInput): Promise<ListConversationsResult> {
    return this.ctx.storage.transactionSync(() =>
      listConversationsInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Lists one cursor-paged page of the acting Member's direct Mentions
   * newest-first. Conversation access, Tombstone state, and Mention deletion
   * are re-checked inside the read transaction; this read has no side effects.
   */
  async listMentions(input: ListMentionsInput): Promise<ListMentionsResult> {
    return this.ctx.storage.transactionSync(() =>
      listMentionsInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Atomically advances the acting Member's Conversation read position
   * monotonically, capped at the newest Message, and returns the updated
   * Conversation read state. An older or equal submission is a safe no-op that
   * still reports the current state. Only the requesting Member's position can
   * change.
   */
  async markConversationRead(input: MarkConversationReadInput): Promise<MarkConversationReadResult> {
    const result = this.ctx.storage.transactionSync(() =>
      markConversationReadInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "ok") {
      // Every tab of the requesting Member stays in sync, including safe no-op
      // submissions; no other User's sockets receive this event.
      publishReadStateUpdated(this.ctx, input.actingUserId, {
        conversationReadState: result.readState,
        threadReadState: null,
      });
    }
    return result;
  }

  /**
   * Atomically advances the acting Member's Thread read position monotonically,
   * capped at the Thread's newest Message. Non-participants receive the
   * read-only non-participant state without a write. Only the requesting
   * Member's position can change.
   */
  async markThreadRead(input: MarkThreadReadInput): Promise<MarkThreadReadResult> {
    const result = this.ctx.storage.transactionSync(() =>
      markThreadReadInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "ok" && result.threadState.participant) {
      // Participant tabs (including the requester's other tabs) receive the
      // updated Thread read state; when the Thread read also cleared Reply
      // Mention unread, the same event carries the updated Conversation read
      // state so sidebar mention badges update atomically. A non-participant
      // no-op emits nothing.
      publishReadStateUpdated(this.ctx, input.actingUserId, {
        conversationReadState: result.conversationReadState,
        threadReadState: result.threadState,
      });
    }
    return result;
  }

  /** Lists main-timeline root Messages newest-first for a Conversation member. */
  async listMessages(input: ListMessagesInput): Promise<ListMessagesResult> {
    return this.ctx.storage.transactionSync(() =>
      listMessagesInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Reads one Thread page (root Message with Thread metadata plus Replies) for
   * a Conversation member. Access and root validity are re-checked inside the
   * transaction.
   */
  async getThread(input: GetThreadInput): Promise<GetThreadResult> {
    return this.ctx.storage.transactionSync(() =>
      getThreadInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Atomically assigns the next per-Conversation sequence and stores a root
   * Message, or returns the original Message for an idempotent retry. Message
   * bodies and client keys are never logged or echoed in errors.
   */
  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const result = this.ctx.storage.transactionSync(() =>
      sendMessageInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      publishMessageCreated(this.ctx, { message: result.message });
    }
    return result;
  }

  /**
   * Atomically edits a Message in place as its author (rejecting non-authors,
   * Tombstones, and lost Conversation access), then publishes `message.updated`
   * and any Mention-affected read-state updates in one snapshot pass. Message
   * bodies are never logged. An idempotent edit produces one event per
   * successful request.
   */
  async editMessage(input: EditMessageInput): Promise<EditMessageResult> {
    const result = this.ctx.storage.transactionSync(() =>
      editMessageInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "edited") {
      publishMessageEdited(this.ctx, {
        message: result.message,
        rootThread: result.rootThread,
        mentionChanges: result.mentionChanges,
      });
    }
    return result;
  }

  /**
   * Atomically Tombstones a Message in place (author, or Admin for a public
   * Channel Message), then publishes `message.deleted` and affected read-state
   * updates in one snapshot pass. Deleting a Reply delivers the root's updated
   * Thread summary so counts and last-reply metadata can decrease everywhere;
   * deleting a root keeps its Replies and Thread readable. Message bodies are
   * never logged.
   */
  async deleteMessage(input: DeleteMessageInput): Promise<DeleteMessageResult> {
    const result = this.ctx.storage.transactionSync(() =>
      deleteMessageInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "deleted") {
      // Metadata was removed and R2 object keys were queued in the Tombstone
      // transaction; remove the bytes immediately when R2 is healthy, and keep
      // retrying via the alarm if any delete fails.
      await this.runMaintenance();
      publishMessageDeleted(this.ctx, {
        message: result.message,
        rootThread: result.rootThread,
        removedMentionUserIds: result.removedMentionUserIds,
      });
    }
    return result;
  }

  /**
   * Atomically adds the acting Member's Reaction for one Unicode emoji on a
   * non-Tombstone Message, re-checking Conversation access and rejecting
   * Tombstones, then publishes `reaction.updated` to currently authorized
   * Conversation sockets only when the tuple actually changed. Idempotent
   * no-ops emit no event.
   */
  async addReaction(input: AddReactionInput): Promise<AddReactionResult> {
    const result = this.ctx.storage.transactionSync(() =>
      addReactionInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "ok" && result.changed) {
      publishReactionUpdated(
        this.ctx,
        result.message.conversationId,
        result.message.id,
      );
    }
    return result;
  }

  /**
   * Atomically removes only the acting Member's own Reaction tuple for one
   * emoji on a non-Tombstone Message, then publishes `reaction.updated` to
   * currently authorized Conversation sockets only when a row was removed.
   * Removing an absent own Reaction is an idempotent no-op with no event, and
   * Admins cannot remove other Members' Reactions.
   */
  async removeReaction(input: RemoveReactionInput): Promise<RemoveReactionResult> {
    const result = this.ctx.storage.transactionSync(() =>
      removeReactionInTransaction(this.ctx.storage.sql, input),
    );
    if (result.status === "ok" && result.changed) {
      publishReactionUpdated(
        this.ctx,
        result.message.conversationId,
        result.message.id,
      );
    }
    return result;
  }

  /**
   * Atomically validates the Thread root, assigns the next per-Conversation
   * sequence, stores a Reply, and returns the canonical Reply plus the root's
   * updated Thread summary. A compatible retry returns the original Reply
   * (`replayed`) without consuming a sequence or emitting another event.
   */
  async sendReply(input: SendReplyInput): Promise<SendReplyResult> {
    const result = this.ctx.storage.transactionSync(() =>
      sendReplyInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      publishReplyCreated(this.ctx, {
        message: result.message,
        rootThread: result.thread,
      });
    }
    return result;
  }

  /**
   * Atomically sends a 1:1 DM Message, creating the fixed two-participant DM
   * Conversation with its sequence-1 first Message when the pair has no DM
   * yet, or returning the original result for an idempotent retry. Message
   * bodies and client keys are never logged or echoed in errors.
   */
  async sendDirectMessage(input: SendDirectMessageInput): Promise<SendDirectMessageResult> {
    const result = this.ctx.storage.transactionSync(() =>
      sendDirectMessageInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "created") {
      publishMessageCreated(this.ctx, {
        message: result.message,
        createdConversationUserIds: result.createdConversation
          ? [input.actingUserId, input.recipientUserId]
          : undefined,
      });
    }
    return result;
  }

  /**
   * Idempotently joins a public Channel; refuses `#general` and non-member
   * private joins. A newly joined Member's sockets receive their updated
   * Conversation summary.
   */
  async joinChannel(input: JoinChannelInput): Promise<JoinChannelResult> {
    const result = this.ctx.storage.transactionSync(() =>
      joinChannelInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "joined" && result.changed) {
      publishConversationUpdated(this.ctx, input.channelId, [input.actingUserId]);
    }
    return result;
  }

  /**
   * Idempotently leaves a Channel; refuses `#general` and non-member private
   * leaves. A leaving Member's sockets receive a removal event so their sidebar
   * drops the Conversation.
   */
  async leaveChannel(input: LeaveChannelInput): Promise<LeaveChannelResult> {
    const result = this.ctx.storage.transactionSync(() =>
      leaveChannelInTransaction(this.ctx.storage.sql, input),
    );
    if (result.status === "left" && result.changed) {
      publishConversationUpdated(this.ctx, input.channelId, [input.actingUserId]);
    }
    return result;
  }

  /** Lists the active Members of a Channel for a Channel member. */
  async listChannelMembers(input: ListChannelMembersInput): Promise<ListChannelMembersResult> {
    return this.ctx.storage.transactionSync(() =>
      listChannelMembersInTransaction(this.ctx.storage.sql, input),
    );
  }

  /**
   * Idempotently adds an active Member to a Channel for a Channel member. A
   * newly added Member's sockets receive their updated Conversation summary so
   * the Channel appears in their sidebar live.
   */
  async addChannelMember(input: AddChannelMemberInput): Promise<AddChannelMemberResult> {
    const result = this.ctx.storage.transactionSync(() =>
      addChannelMemberInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "added" && result.changed) {
      publishConversationUpdated(this.ctx, input.channelId, [input.targetUserId]);
    }
    return result;
  }

  /**
   * Idempotently removes a Member from a Channel for a Channel member. A
   * removed Member's sockets receive a removal event so their sidebar drops the
   * Conversation and any open Channel view moves to its access-lost state.
   */
  async removeChannelMember(input: RemoveChannelMemberInput): Promise<RemoveChannelMemberResult> {
    const result = this.ctx.storage.transactionSync(() =>
      removeChannelMemberInTransaction(this.ctx.storage.sql, input),
    );
    if (result.status === "removed" && result.removed) {
      publishConversationUpdated(this.ctx, input.channelId, [input.targetUserId]);
    }
    return result;
  }

  /**
   * Atomically re-checks Admin authority and the Admin's member-mutation
   * throttle, enforces the last-active-Admin invariant, and updates a
   * Membership's role and/or status. Deactivation revokes the User's sessions
   * and pending reset links in the same transaction; reactivation ensures
   * `#general` membership.
   */
  async updateMember(input: UpdateMemberInput): Promise<UpdateMemberResult> {
    const result = this.ctx.storage.transactionSync(() =>
      updateMemberInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "updated" && result.member.status === "deactivated") {
      // Deactivation revokes every session for the Member and closes all their
      // connections; reconnection is blocked because the session and Membership
      // are no longer active.
      closeSocketsForUser(this.ctx, input.targetUserId, {
        reason: REALTIME_CLOSE_REASONS.membershipDeactivated,
      });
    }
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /** Atomically re-checks Admin authority and throttling, then renames the Workspace. */
  async renameWorkspace(input: RenameWorkspaceInput): Promise<RenameWorkspaceResult> {
    const result = this.ctx.storage.transactionSync(() =>
      renameWorkspaceInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically re-checks Admin authority and the Admin's member-mutation
   * throttle, enforces that the target Member is active, revokes any older
   * pending reset link for that Member, and stores a new hashed reset link.
   */
  async createPasswordReset(input: CreatePasswordResetInput): Promise<CreatePasswordResetResult> {
    const result = this.ctx.storage.transactionSync(() =>
      createPasswordResetInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically consumes an inspection throttle attempt and returns bound
   * Member email, Workspace name, and expiry only for a valid pending reset.
   */
  async inspectPasswordReset(input: InspectPasswordResetInput): Promise<InspectPasswordResetResult> {
    const result = this.ctx.storage.transactionSync(() =>
      inspectPasswordResetInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically consumes an acceptance attempt and checks the pending reset
   * link and active Membership before the Worker spends KDF work.
   */
  async beginPasswordResetAccept(
    input: BeginPasswordResetAcceptInput,
  ): Promise<BeginPasswordResetAcceptResult> {
    const result = this.ctx.storage.transactionSync(() =>
      beginPasswordResetAcceptInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    await this.ensureMaintenanceAlarm();
    return result;
  }

  /**
   * Atomically installs the new salted password hash, consumes the reset link,
   * and revokes every session for the User.
   */
  async completePasswordResetAccept(
    input: CompletePasswordResetAcceptInput,
  ): Promise<CompletePasswordResetAcceptResult> {
    const result = this.ctx.storage.transactionSync(() =>
      completePasswordResetAcceptInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "changed") {
      // Accepting a reset revokes every session for the Member.
      closeSocketsForUser(this.ctx, result.userId);
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /** Health RPC used by GET /api/health; never returns sensitive details. */
  async health(): Promise<WorkspaceHealth> {
    this.migrate();
    const sql = this.ctx.storage.sql;
    const probe = sql.exec<{ ok: number }>("SELECT 1 AS ok").one();
    const versionRow = sql
      .exec<{ version: number }>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .one();
    return {
      workspace: true,
      storage: Number(probe.ok) === 1 && Number(versionRow.version) === LATEST_SCHEMA_VERSION,
      files: await this.probeFilesBinding(),
    };
  }

  /**
   * Checks the R2 `FILES` binding with a minimal non-mutating `head` of the
   * sentinel key. A missing object is healthy (the binding answered); any
   * binding or transport failure marks the check unhealthy and logs only a
   * safe error event. `head` is cheap enough for Caddy's active checks.
   */
  private async probeFilesBinding(): Promise<boolean> {
    const result = await probeAttachmentStorage(this.env.FILES);
    if (!result.ok) {
      logHealthCheckFailure(result.error, "files");
      return false;
    }
    return true;
  }

  /**
   * Creates uploader-owned pending Attachment metadata with a pending expiry.
   * The Worker creates this before streaming bytes to R2 so an interrupted
   * upload is still tracked by expiry cleanup, and schedules the maintenance
   * alarm for the sweep cadence.
   */
  async createPendingAttachment(
    input: CreatePendingAttachmentInput,
  ): Promise<CreatePendingAttachmentResult> {
    const result = this.ctx.storage.transactionSync(() =>
      createPendingAttachmentInTransaction(
        this.ctx.storage.sql,
        input,
        {
          pendingTtlSeconds: resolveAttachmentPendingTtlSeconds(this.env),
          uploadRateLimit: resolveRateLimit(this.env, "attachmentUpload"),
          quotas: resolveAttachmentQuotas(this.env),
        },
        Date.now(),
      ),
    );
    if (result.status !== "forbidden") {
      await this.ensureMaintenanceAlarm();
    }
    return result;
  }

  /**
   * Discards an unclaimed pending Attachment after a failed upload: removes
   * metadata, queues the R2 key for deletion, and runs immediate cleanup with
   * alarm retry on failure.
   */
  async discardPendingAttachment(
    input: DiscardPendingAttachmentInput,
  ): Promise<DiscardPendingAttachmentResult> {
    const result = this.ctx.storage.transactionSync(() =>
      discardPendingAttachmentInTransaction(this.ctx.storage.sql, input, Date.now()),
    );
    if (result.status === "discarded") {
      await this.runMaintenance();
    }
    return result;
  }

  /**
   * Authorizes an Attachment download against current Conversation access and
   * live Message state. Every unavailable case (pending, expired, deleted,
   * unknown, inaccessible) returns `not_found` without leaking existence.
   */
  async resolveAttachmentDownload(
    input: ResolveAttachmentDownloadInput,
  ): Promise<ResolveAttachmentDownloadResult> {
    return this.ctx.storage.transactionSync(() =>
      resolveAttachmentDownloadInTransaction(this.ctx.storage.sql, input),
    );
  }
}
