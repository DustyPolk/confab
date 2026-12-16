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
import type { Message, ThreadSummary } from "../../shared/api";
import {
  REALTIME_CLOSE_CODES,
  REALTIME_CLOSE_REASONS,
  buildConversationRemovedEvent,
  buildConversationUpdatedEvent,
  buildMessageCreatedEvent,
  buildMessageDeletedEvent,
  buildMessageUpdatedEvent,
  buildSessionRevokedEvent,
  type RealtimeRevocationReason,
} from "../../shared/realtime";
import { unauthenticatedResponse } from "../auth/request";
import { readSessionToken } from "../auth/session";
import { authenticateSession, checkSessionUsability } from "../domain/auth";
import { buildConversationSummaryForUser } from "../domain/conversations";
import { checkConversationAccess } from "../domain/conversation-access";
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
 * logout, sign-in rotation, other-session password changes, and password
 * resets. Sockets of other sessions (including other Users) are untouched.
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
 * Fans a serialized Message event out to every connected socket whose User
 * currently has access to the Conversation. Access and session state are
 * re-read inside one DO transaction at fanout time, so non-members,
 * non-participants, Admins without access, removed Members, deactivated
 * Members, and revoked sessions never receive the event. Sockets of revoked or
 * deactivated identities are closed instead. Best-effort after commit: no
 * replay log exists, and failures never affect the already-committed Message.
 */
function fanoutMessageEvent(
  state: DurableObjectState,
  conversationId: string,
  payload: string,
): void {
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
      if (checkConversationAccess(sql, conversationId, identity.userId).status !== "allowed") {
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
 */
export function fanoutMessageCreated(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutMessageEvent(
    state,
    message.conversationId,
    JSON.stringify(buildMessageCreatedEvent(message, rootThread)),
  );
}

/**
 * Fans an edited Message out to every connected socket whose User currently
 * has access to the Conversation. For an edited Reply, `rootThread` carries
 * the root's current Thread summary; for an edited root it is null. Sockets
 * are re-authorized exactly like `message.created`, so a removed Member, an
 * Admin without access, a DM non-participant, or a revoked session never
 * receives the edit.
 */
export function fanoutMessageUpdated(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutMessageEvent(
    state,
    message.conversationId,
    JSON.stringify(buildMessageUpdatedEvent(message, rootThread)),
  );
}

/**
 * Fans a Tombstone out to every connected socket whose User currently has
 * access to the Conversation. For a deleted Reply, `rootThread` is the root's
 * updated summary (reply count and last-reply metadata can decrease); for a
 * deleted root it is null and the Tombstone carries its preserved Thread
 * summary on `message.thread`. Sockets are re-authorized exactly like
 * `message.created`.
 */
export function fanoutMessageDeleted(
  state: DurableObjectState,
  message: Message,
  rootThread: ThreadSummary | null = null,
): void {
  fanoutMessageEvent(
    state,
    message.conversationId,
    JSON.stringify(buildMessageDeletedEvent(message, rootThread)),
  );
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
