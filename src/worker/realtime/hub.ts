/**
 * Workspace DO realtime hub: authenticated `/ws` upgrades, hibernatable socket
 * management, access-checked fanout, and revocation closes.
 *
 * Sockets are accepted with `ctx.acceptWebSocket` and tagged with their User
 * and session id, so they survive DO hibernation/eviction without an in-memory
 * registry. Every fanout re-reads current Conversation access from SQLite and
 * every affected socket's session/Membership state before sending, and closes
 * sockets whose session or Membership is no longer active. Events are
 * best-effort after commit with no replay log; reconnecting clients re-fetch
 * authoritative state over HTTP.
 */
import type {
  ConversationReadState,
  Message,
  ThreadReadState,
  ThreadSummary,
} from "../../shared/api";
import {
  REALTIME_CLOSE_CODES,
  REALTIME_CLOSE_REASONS,
  buildConversationReadStateUpdatedEvent,
  buildConversationRemovedEvent,
  buildConversationUpdatedEvent,
  buildMessageCreatedEvent,
  buildMessageDeletedEvent,
  buildMessageUpdatedEvent,
  buildReactionUpdatedEvent,
  buildReadStateUpdatedEvent,
  buildSessionRevokedEvent,
  buildThreadReadStateUpdatedEvent,
  type RealtimeRevocationReason,
} from "../../shared/realtime";
import { unauthenticatedResponse } from "../auth/request";
import { readSessionToken } from "../auth/session";
import { authenticateSession, checkSessionUsability } from "../domain/auth";
import { buildConversationSummaryForUser } from "../domain/conversations";
import { checkConversationAccess } from "../domain/conversation-access";
import { findMessageById } from "../domain/messages";
import { readConversationReadState, readThreadReadState } from "../domain/read-state";
import type { Env } from "../env";
import { errorResponse } from "../http";
import { hashSessionToken } from "../security/tokens";
import {
  buildSocketTags,
  parseSocketTags,
  type SocketIdentity,
} from "./socket-tags";
import { validateRealtimeUpgradeRequest } from "./upgrade";

interface SocketEntry {
  webSocket: WebSocket;
  /** Null when the socket's tags are missing or malformed; such sockets are never authorized. */
  identity: SocketIdentity | null;
}

function closeSocket(webSocket: WebSocket, code: number, reason: string): void {
  try {
    webSocket.close(code, reason);
  } catch {
    // The socket may already be closing or closed; nothing else to do.
  }
}

function closeCodeForReason(reason: RealtimeRevocationReason): number {
  return reason === REALTIME_CLOSE_REASONS.membershipDeactivated
    ? REALTIME_CLOSE_CODES.membershipDeactivated
    : REALTIME_CLOSE_CODES.sessionRevoked;
}

/**
 * Revokes one socket: sends a best-effort `session.revoked` notice so an
 * attached client can re-check auth and return to sign-in immediately, then
 * closes the connection with the matching application close code and reason.
 * The close re-check in fanout and the 401 on any subsequent HTTP request or
 * WebSocket upgrade remain authoritative.
 */
function revokeSocket(webSocket: WebSocket, reason: RealtimeRevocationReason): void {
  try {
    webSocket.send(JSON.stringify(buildSessionRevokedEvent(reason)));
  } catch {
    // A socket that is already closing may reject sends; still attempt close.
  }
  closeSocket(webSocket, closeCodeForReason(reason), reason);
}

/** Snapshot of the DO's accepted sockets with their parsed User/session identity. */
export function listSockets(state: DurableObjectState): SocketEntry[] {
  return state.getWebSockets().map((webSocket) => ({
    webSocket,
    identity: parseSocketTags(state.getTags(webSocket)),
  }));
}

/**
 * Upgrades an authenticated `/ws` request to a hibernatable WebSocket owned by
 * the Workspace DO. The Worker has already rejected obvious bad requests; the
 * DO re-validates Origin, Method, and the session cookie itself so it never
 * trusts a forwarded request without checking, and so a session revoked between
 * the Worker check and the upgrade is rejected. The socket is tagged with the
 * verified User and session id; the response returns the client half of the
 * pair to the caller with `101 Switching Protocols`.
 */
export async function acceptRealtimeUpgrade(
  state: DurableObjectState,
  env: Env,
  request: Request,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname !== "/ws") {
    return errorResponse(404, "not_found", "Not found");
  }

  const rejection = validateRealtimeUpgradeRequest(request, env);
  if (rejection !== null) {
    return rejection;
  }

  const sessionToken = readSessionToken(request);
  if (sessionToken === null) {
    return unauthenticatedResponse();
  }
  const tokenHash = await hashSessionToken(sessionToken);
  const session = state.storage.transactionSync(() =>
    authenticateSession(state.storage.sql, tokenHash, Date.now()),
  );
  if (session === null) {
    return unauthenticatedResponse();
  }

  const pair = new WebSocketPair();
  state.acceptWebSocket(
    pair[1],
    buildSocketTags({
      userId: session.identity.user.id,
      sessionId: session.sessionId,
    }),
  );
  return new Response(null, { status: 101, webSocket: pair[0] });
}

/**
 * Closes every socket authenticated by one server-side session. Used by
 * logout, sign-in rotation, invite-acceptance rotation, other-session password
 * changes, and password resets. Sockets of other sessions (including other
 * Users) are untouched.
 */
export function closeSocketsForSession(
  state: DurableObjectState,
  sessionId: string,
  reason: RealtimeRevocationReason = REALTIME_CLOSE_REASONS.sessionRevoked,
): void {
  for (const { webSocket, identity } of listSockets(state)) {
    if (identity?.sessionId === sessionId) {
      revokeSocket(webSocket, reason);
    }
  }
}

/**
 * Closes every socket belonging to one User, optionally retaining the current
 * session (for a password change that keeps the changing session signed in).
 */
export function closeSocketsForUser(
  state: DurableObjectState,
  userId: string,
  options: {
    exceptSessionId?: string;
    reason?: RealtimeRevocationReason;
  } = {},
): void {
  const reason = options.reason ?? REALTIME_CLOSE_REASONS.sessionRevoked;
  for (const { webSocket, identity } of listSockets(state)) {
    if (identity?.userId !== userId) {
      continue;
    }
    if (options.exceptSessionId !== undefined && identity.sessionId === options.exceptSessionId) {
      continue;
    }
    revokeSocket(webSocket, reason);
  }
}

/**
 * Classifies a socket's User/session against current state; null when the
 * socket may still receive events. Used by every fanout before delivery.
 */
function socketRevocationReason(
  sql: SqlStorage,
  identity: SocketIdentity,
  nowMs: number,
): RealtimeRevocationReason | null {
  const usability = checkSessionUsability(sql, identity.sessionId, identity.userId, nowMs);
  if (usability === "active") {
    return null;
  }
  return usability === "membership_deactivated"
    ? REALTIME_CLOSE_REASONS.membershipDeactivated
    : REALTIME_CLOSE_REASONS.sessionRevoked;
}

interface DeliveryPlan {
  deliveries: Array<{ webSocket: WebSocket; payload: string }>;
  revocations: Array<{ webSocket: WebSocket; reason: RealtimeRevocationReason }>;
}

function sendDeliveries(plan: DeliveryPlan): void {
  for (const { webSocket, reason } of plan.revocations) {
    revokeSocket(webSocket, reason);
  }
  for (const { webSocket, payload } of plan.deliveries) {
    try {
      webSocket.send(payload);
    } catch {
      // The socket closed between the access snapshot and the send; the client
      // reconnects and re-fetches state over HTTP.
    }
  }
}

/**
 * Fans a Conversation-scoped event out to every connected socket whose User
 * currently has access to the Conversation. Access and session state are
 * re-read inside one DO transaction at fanout time, so non-members,
 * non-participants, Admins without access, removed Members, deactivated
 * Members, and revoked sessions never receive the event. Sockets of revoked or
 * deactivated identities are closed instead. Best-effort after commit: no
 * replay log exists, and failures never affect the already-committed write.
 *
 * `buildPayload` runs inside the fanout transaction for each receiving User and
 * must return the JSON payload (or null to skip that User); results are cached
 * per User across that User's tabs. Viewer-neutral events simply ignore its
 * arguments, while viewer-specific events (`reaction.updated`, and edited
 * Messages whose Reaction summaries carry `reactedByMe`) build one payload per
 * User when they first need it.
 */
function fanoutConversationEvent(
  state: DurableObjectState,
  conversationId: string,
  buildPayload: (sql: SqlStorage, userId: string) => string | null,
): void {
  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const payloadByUser = new Map<string, string | null>();
    for (const { webSocket, identity } of listSockets(state)) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const revocation = socketRevocationReason(sql, identity, now);
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      if (checkConversationAccess(sql, conversationId, identity.userId).status !== "allowed") {
        continue;
      }
      let payload: string | null;
      if (payloadByUser.has(identity.userId)) {
        payload = payloadByUser.get(identity.userId) ?? null;
      } else {
        payload = buildPayload(sql, identity.userId);
        payloadByUser.set(identity.userId, payload);
      }
      if (payload === null) {
        continue;
      }
      result.deliveries.push({ webSocket, payload });
    }
    return result;
  });
  sendDeliveries(plan);
}

/**
 * Fans a newly created root or Reply Message out to every connected socket
 * whose User currently has access to the Conversation.
 * `rootThread` is the root's Thread metadata after a Reply (null for a root).
 * `message` already carries its resolved structured Mentions and Attachment metadata.
 *
 * The Message's viewer-specific fields (`reactions` for edits, and the
 * `threadParticipant`/`unreadReplyCount` pair on roots) are computed per
 * receiving User inside the fanout transaction, so every socket receives its
 * own Member's perspective; multiple tabs of one User share one payload.
 */
export function fanoutMessageCreated(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutConversationEvent(state, message.conversationId, (sql, userId) => {
    const viewerMessage = findMessageById(sql, message.id, userId);
    if (viewerMessage === null) {
      return null;
    }
    return JSON.stringify(buildMessageCreatedEvent(viewerMessage, rootThread));
  });
}

/**
 * Fans an edited Message out to every connected socket whose User currently
 * has access to the Conversation. For an edited Reply, `rootThread` carries
 * the root's current Thread summary; for an edited root it is null. Sockets
 * are re-authorized exactly like `message.created`, so a removed Member, an
 * Admin without access, a DM non-participant, or a revoked session never
 * receives the edit.
 *
 * The Message's Reaction summary is viewer-specific (`reactedByMe`), so each
 * receiving User gets the canonical Message recomputed for them inside the
 * fanout transaction; the recomputed Message also carries the reconciled
 * Mentions and Attachments. A Message that became a Tombstone concurrently
 * emits no edit event.
 */
export function fanoutMessageUpdated(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutConversationEvent(state, message.conversationId, (sql, userId) => {
    const viewerMessage = findMessageById(sql, message.id, userId);
    if (viewerMessage === null || viewerMessage.deletedAt !== null) {
      return null;
    }
    return JSON.stringify(buildMessageUpdatedEvent(viewerMessage, rootThread));
  });
}

/**
 * Fans a Tombstone out to every connected socket whose User currently has
 * access to the Conversation. For a deleted Reply, `rootThread` is the root's
 * updated summary (reply count and last-reply metadata can decrease); for a
 * deleted root it is null and the Tombstone carries its preserved Thread
 * summary on `message.thread`. Sockets are re-authorized exactly like
 * `message.created`. A Tombstone is viewer-neutral: its body is empty, its
 * Attachments, Reactions, and Mentions are cleared to `[]`, and
 * `reactionsVersion` is the same for every viewer, so one payload serves every
 * authorized socket.
 */
export function fanoutMessageDeleted(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutConversationEvent(state, message.conversationId, (sql, userId) => {
    const viewerMessage = findMessageById(sql, message.id, userId);
    if (viewerMessage === null) {
      return null;
    }
    return JSON.stringify(buildMessageDeletedEvent(viewerMessage, rootThread));
  });
}

/**
 * Fans `reaction.updated` for one live Message out to every connected socket
 * whose User currently has access to the Conversation. Each receiving User gets
 * the canonical Message recomputed for them inside the fanout transaction, so
 * `reactions[].reactedByMe` is correct for that socket's Member (multiple tabs
 * of the same User share one payload). The Message is re-read after commit: if
 * it no longer exists or has become a Tombstone, nothing is sent so a stale
 * reaction can never resurrect content or Reactions on a deleted Message.
 * Sockets are re-authorized exactly like `message.created`.
 */
export function fanoutReactionUpdated(
  state: DurableObjectState,
  conversationId: string,
  messageId: string,
): void {
  fanoutConversationEvent(state, conversationId, (sql, userId) => {
    const message = findMessageById(sql, messageId, userId);
    if (
      message === null ||
      message.deletedAt !== null ||
      message.conversationId !== conversationId
    ) {
      return null;
    }
    return JSON.stringify(buildReactionUpdatedEvent(message));
  });
}

/**
 * Fans `conversation.updated` to the sockets of the affected active Members
 * only. Each recipient receives their own Conversation summary (so DM
 * counterparts and Channel summaries are per-User); when the Member no longer
 * has access to the Conversation, the event is an explicit removal indication
 * instead. Channel creation, joins, leaves, adds, removals, and DM creation use
 * this; unaffected Members and non-participants (including Admins) receive
 * nothing.
 */
export function fanoutConversationUpdated(
  state: DurableObjectState,
  conversationId: string,
  affectedUserIds: readonly string[],
): void {
  const affected = [...new Set(affectedUserIds)];
  if (affected.length === 0) {
    return;
  }
  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const payloadByUser = new Map<string, string>();
    for (const userId of affected) {
      const summary = buildConversationSummaryForUser(sql, conversationId, userId);
      const event =
        summary === null
          ? buildConversationRemovedEvent(conversationId)
          : buildConversationUpdatedEvent(summary);
      payloadByUser.set(userId, JSON.stringify(event));
    }
    for (const { webSocket, identity } of listSockets(state)) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const revocation = socketRevocationReason(sql, identity, now);
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      const payload = payloadByUser.get(identity.userId);
      if (payload === undefined) {
        continue;
      }
      result.deliveries.push({ webSocket, payload });
    }
    return result;
  });
  sendDeliveries(plan);
}

/**
 * Builds the JSON frame for one Member's read-state update. Both states may be
 * present in one frame (for example a Thread read that also clears Reply Mention
 * unread from the Conversation's derived mention count).
 */
function readStateEventJson(
  conversationReadState: ConversationReadState | null,
  threadReadState: ThreadReadState | null,
): string | null {
  const event = buildReadStateUpdatedEvent(conversationReadState, threadReadState);
  return event === null ? null : JSON.stringify(event);
}

/**
 * Delivers one `read-state.updated` payload to every socket of a single User
 * (all their tabs) and to no other User's sockets. Used for explicit
 * Conversation and Thread read requests, where the acting Member's own
 * connections must stay in sync. Revoked/deactivated sockets are closed like
 * every other fanout; best-effort after commit.
 */
export function fanoutReadStateToUser(
  state: DurableObjectState,
  userId: string,
  readState: {
    conversationReadState: ConversationReadState | null;
    threadReadState: ThreadReadState | null;
  },
): void {
  const payload = readStateEventJson(readState.conversationReadState, readState.threadReadState);
  if (payload === null) {
    return;
  }
  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    for (const { webSocket, identity } of listSockets(state)) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const revocation = socketRevocationReason(sql, identity, now);
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      if (identity.userId !== userId) {
        continue;
      }
      result.deliveries.push({ webSocket, payload });
    }
    return result;
  });
  sendDeliveries(plan);
}

export interface FanoutConversationReadStateOptions {
  /** User IDs skipped entirely (for example the author whose state is unchanged). */
  excludeUserIds?: readonly string[];
  /**
   * When set, deliver only to these User IDs (targeted Mention-count updates
   * for affected Members) instead of every authorized Member with a socket.
   */
  onlyUserIds?: readonly string[];
}

/**
 * Derives and delivers each affected Member's Conversation read state after a
 * root Message is created or Tombstoned, or to only the Members whose Mention
 * counts changed after an edit or Reply deletion. Every targeted currently
 * authorized Member with a connected socket receives their own
 * `read-state.updated` payload (read position, latest sequence, unread/mention
 * counts) on all their tabs; `excludeUserIds` skips the Message author, whose
 * own unread state is normally unchanged, and `onlyUserIds` restricts delivery
 * to a targeted set. Non-members, removed Members, and other Users' sockets
 * receive nothing. Best-effort after commit.
 */
export function fanoutConversationReadState(
  state: DurableObjectState,
  conversationId: string,
  options: FanoutConversationReadStateOptions = {},
): void {
  const excluded = new Set(options.excludeUserIds ?? []);
  const only = options.onlyUserIds === undefined ? null : new Set(options.onlyUserIds);
  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const payloadByUser = new Map<string, string>();
    for (const { webSocket, identity } of listSockets(state)) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const revocation = socketRevocationReason(sql, identity, now);
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      if (excluded.has(identity.userId)) {
        continue;
      }
      if (only !== null && !only.has(identity.userId)) {
        continue;
      }
      if (checkConversationAccess(sql, conversationId, identity.userId).status !== "allowed") {
        continue;
      }
      let payload = payloadByUser.get(identity.userId);
      if (payload === undefined) {
        const readState = readConversationReadState(sql, conversationId, identity.userId);
        payload = JSON.stringify(buildConversationReadStateUpdatedEvent(readState));
        payloadByUser.set(identity.userId, payload);
      }
      result.deliveries.push({ webSocket, payload });
    }
    return result;
  });
  sendDeliveries(plan);
}

export interface FanoutThreadReadStateOptions {
  /** User IDs skipped entirely (for example the Reply author). */
  excludeUserIds?: readonly string[];
  /**
   * When set, deliver only to these User IDs and include their state even when
   * they are not participants (used when an edit adds or removes a Mention so
   * a released participant can clear their Thread indicator live).
   */
  onlyUserIds?: readonly string[];
  /**
   * Additional User IDs to include beyond current participants; unlike
   * `onlyUserIds`, participants still receive their state. Used when a
   * Tombstone removes Mentions from some Members while other participants keep
   * their normal Thread update.
   */
  extraUserIds?: readonly string[];
}

/**
 * Derives and delivers each affected Thread participant's read state after a
 * Reply is created or Tombstoned, or to targeted Members when Mentions change
 * on an edit. Every currently authorized included Member with a connected
 * socket receives their own `read-state.updated` payload (read position, Thread
 * sequence frontier, unread Reply/mention counts) on all their tabs.
 * `excludeUserIds` skips the Reply author (unless they are an affected Mention
 * user); `onlyUserIds` restricts delivery to a targeted set (including
 * non-participants so released participants clear their indicator), and
 * `extraUserIds` adds non-participant Mention targets while participants keep
 * receiving normal updates. Non-members and other Users' sockets receive
 * nothing. Best-effort after commit.
 */
export function fanoutThreadReadState(
  state: DurableObjectState,
  conversationId: string,
  rootMessageId: string,
  options: FanoutThreadReadStateOptions = {},
): void {
  const excluded = new Set(options.excludeUserIds ?? []);
  const only = options.onlyUserIds === undefined ? null : new Set(options.onlyUserIds);
  const extra = new Set(options.extraUserIds ?? []);
  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const payloadByUser = new Map<string, string | null>();
    for (const { webSocket, identity } of listSockets(state)) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const revocation = socketRevocationReason(sql, identity, now);
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      if (excluded.has(identity.userId)) {
        continue;
      }
      if (only !== null && !only.has(identity.userId)) {
        continue;
      }
      if (checkConversationAccess(sql, conversationId, identity.userId).status !== "allowed") {
        continue;
      }
      let payload = payloadByUser.get(identity.userId);
      if (payload === undefined) {
        const threadState = readThreadReadState(sql, conversationId, rootMessageId, identity.userId);
        const included =
          threadState.participant || only !== null || extra.has(identity.userId);
        payload = included ? JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)) : null;
        payloadByUser.set(identity.userId, payload);
      }
      if (payload === null) {
        continue;
      }
      result.deliveries.push({ webSocket, payload });
    }
    return result;
  });
  sendDeliveries(plan);
}
