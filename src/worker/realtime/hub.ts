/**
 * Workspace DO realtime hub: authenticated `/ws` upgrades with per-User socket
 * quotas, hibernatable socket management, single-pass memoized fanout, and
 * revocation closes.
 *
 * Sockets are accepted with `ctx.acceptWebSocket` and tagged with their User
 * and session id, so they survive DO hibernation/eviction without an in-memory
 * registry. Every publish runs inside one post-commit SQLite transaction,
 * memoizes session/Membership revocation per `(sessionId, userId)` and
 * Conversation access per `(conversationId, userId)`, and delivers both
 * Conversation/Message frames and affected-User `read-state.updated` frames in
 * a single snapshot pass. Events are best-effort after commit with no replay
 * log; reconnecting clients re-fetch authoritative state over HTTP.
 */
import type {
  ConversationReadState,
  MemberDirectoryEntry,
  Message,
  NotificationPreferenceLevel,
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
  buildNotificationPreferenceUpdatedEvent,
  buildPinUpdatedEvent,
  buildPresenceSnapshotEvent,
  buildPresenceUpdatedEvent,
  buildReactionUpdatedEvent,
  buildReadStateUpdatedEvent,
  buildSessionRevokedEvent,
  buildThreadReadStateUpdatedEvent,
  buildUserUpdatedEvent,
  type PinUpdatedPayload,
  type RealtimeRevocationReason,
} from "../../shared/realtime";
import { buildSessionCookie, readSessionToken } from "../auth/session";
import {
  resolveClientIpKey,
  resolveCookieSecure,
  resolveMaxWebSocketsPerUser,
  resolveRateLimit,
} from "../config";
import { authenticateRealtimeUpgrade, checkSessionUsability } from "../domain/auth";
import { buildConversationSummaryForUser } from "../domain/conversations";
import { checkConversationAccess } from "../domain/conversation-access";
import { findMessageById } from "../domain/messages";
import { readConversationReadState, readThreadReadState } from "../domain/read-state";
import type { Env } from "../env";
import { errorResponse, rateLimitedResponse, unauthenticatedResponse } from "../http";
import { hashSessionToken } from "../security/tokens";
import { validateRealtimeUpgradeRequest } from "./upgrade";

const SOCKET_USER_TAG_PREFIX = "user:";
const SOCKET_SESSION_TAG_PREFIX = "session:";
const SESSION_ROTATED_CLOSE_CODE = 1000;
const SESSION_ROTATED_CLOSE_REASON = "session_rotated";

/**
 * Deduplicates Presence offline broadcasts when a socket is closed by the
 * server (revocation, rotation, or 1008 policy close) and `workerd` later
 * invokes `webSocketClose` / `webSocketError` for the same live JS instance.
 * Holds weak references only (zero timers, zero SQLite state, zero leaks).
 */
const notifiedDisconnectedSockets = new WeakSet<WebSocket>();

interface SocketIdentity {
  userId: string;
  sessionId: string;
}

interface SocketEntry {
  webSocket: WebSocket;
  /** Null when the socket's tags are missing or malformed; such sockets are never authorized. */
  identity: SocketIdentity | null;
}

interface DeliveryPlan {
  deliveries: Array<{ webSocket: WebSocket; payload: string }>;
  revocations: Array<{ webSocket: WebSocket; reason: RealtimeRevocationReason }>;
}

interface DeliveryContext {
  readonly sql: SqlStorage;
  /** Memoized Conversation access check per `(conversationId, userId)` for this pass. */
  hasConversationAccess(conversationId: string, userId: string): boolean;
}

export interface PublishMessageCreatedInput {
  message: Message;
  /**
   * When a DM Conversation was created alongside its first Message, deliver
   * each participant's `conversation.updated` summary before `message.created`
   * within the same snapshot pass.
   */
  createdConversationUserIds?: readonly string[];
}

export interface PublishMessageEditedInput {
  message: Message;
  rootThread: ThreadSummary | null;
  mentionChanges: {
    readonly addedUserIds: readonly string[];
    readonly removedUserIds: readonly string[];
  };
}

export interface PublishMessageDeletedInput {
  message: Message;
  rootThread: ThreadSummary | null;
  removedMentionUserIds: readonly string[];
  unpinnedPinCount?: number | null;
}

export interface PublishReplyCreatedInput {
  message: Message;
  rootThread: ThreadSummary;
}

export interface PublishReadStateUpdatedInput {
  conversationReadState: ConversationReadState | null;
  threadReadState: ThreadReadState | null;
}

function userSocketTag(userId: string): string {
  return `${SOCKET_USER_TAG_PREFIX}${userId}`;
}

function sessionSocketTag(sessionId: string): string {
  return `${SOCKET_SESSION_TAG_PREFIX}${sessionId}`;
}

function buildSocketTags(identity: SocketIdentity): string[] {
  return [userSocketTag(identity.userId), sessionSocketTag(identity.sessionId)];
}

/**
 * Reads the User and session identity back from hibernatable socket tags.
 * Returns null when either tag is missing, duplicated, or empty so malformed
 * sockets are never treated as authorized.
 */
function parseSocketTags(tags: readonly string[]): SocketIdentity | null {
  let userId: string | null = null;
  let sessionId: string | null = null;
  for (const tag of tags) {
    if (tag.startsWith(SOCKET_USER_TAG_PREFIX)) {
      if (userId !== null) {
        return null;
      }
      userId = tag.slice(SOCKET_USER_TAG_PREFIX.length);
    } else if (tag.startsWith(SOCKET_SESSION_TAG_PREFIX)) {
      if (sessionId !== null) {
        return null;
      }
      sessionId = tag.slice(SOCKET_SESSION_TAG_PREFIX.length);
    }
  }
  if (userId === null || sessionId === null || userId.length === 0 || sessionId.length === 0) {
    return null;
  }
  return { userId, sessionId };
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

function listSockets(
  state: DurableObjectState,
  tag?: string,
  excludeSockets?: ReadonlySet<WebSocket>,
): SocketEntry[] {
  const webSockets = tag === undefined ? state.getWebSockets() : state.getWebSockets(tag);
  const entries: SocketEntry[] = [];
  for (const webSocket of webSockets) {
    if (
      webSocket.readyState === WebSocket.CLOSING ||
      webSocket.readyState === WebSocket.CLOSED ||
      notifiedDisconnectedSockets.has(webSocket) ||
      excludeSockets?.has(webSocket) === true
    ) {
      continue;
    }
    entries.push({
      webSocket,
      identity: parseSocketTags(state.getTags(webSocket)),
    });
  }
  return entries;
}

/**
 * Pushes an immediate `presence.snapshot` frame to a newly accepted socket and
 * broadcasts `presence.updated` (`"online"`) to all other authorized active
 * sockets when the Member transitions from 0 to 1 active sockets.
 */
function publishPresenceOnConnect(
  state: DurableObjectState,
  acceptedSocket: WebSocket,
  userId: string,
): void {
  const otherSockets = listSockets(state, undefined, new Set([acceptedSocket]));
  if (otherSockets.length === 0) {
    try {
      acceptedSocket.send(JSON.stringify(buildPresenceSnapshotEvent([userId])));
    } catch {
      // The socket closed before the initial snapshot could be written.
    }
    return;
  }

  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const revocationBySessionUser = new Map<string, RealtimeRevocationReason | null>();
    const authorizedOtherSockets: WebSocket[] = [];
    const onlineUserIds = new Set<string>([userId]);
    const revokedUserIds = new Set<string>();
    let hadOtherActiveSocketForUser = false;

    for (const { webSocket, identity } of otherSockets) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const sessionKey = `${identity.sessionId}\0${identity.userId}`;
      let revocation = revocationBySessionUser.get(sessionKey);
      if (revocation === undefined) {
        revocation = socketRevocationReason(sql, identity, now);
        revocationBySessionUser.set(sessionKey, revocation);
      }
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        revokedUserIds.add(identity.userId);
        continue;
      }
      authorizedOtherSockets.push(webSocket);
      onlineUserIds.add(identity.userId);
      if (identity.userId === userId) {
        hadOtherActiveSocketForUser = true;
      }
    }

    const snapshotPayload = JSON.stringify(buildPresenceSnapshotEvent([...onlineUserIds]));
    result.deliveries.push({ webSocket: acceptedSocket, payload: snapshotPayload });

    if (!hadOtherActiveSocketForUser && authorizedOtherSockets.length > 0) {
      const onlinePayload = JSON.stringify(buildPresenceUpdatedEvent(userId, "online"));
      for (const webSocket of authorizedOtherSockets) {
        result.deliveries.push({ webSocket, payload: onlinePayload });
      }
    }

    if (authorizedOtherSockets.length > 0 && revokedUserIds.size > 0) {
      const staleOfflineUserIds = [...revokedUserIds]
        .filter((candidateId) => !onlineUserIds.has(candidateId))
        .sort();
      for (const offlineUserId of staleOfflineUserIds) {
        const offlinePayload = JSON.stringify(buildPresenceUpdatedEvent(offlineUserId, "offline"));
        for (const webSocket of authorizedOtherSockets) {
          result.deliveries.push({ webSocket, payload: offlinePayload });
        }
      }
    }

    return result;
  });

  for (const { webSocket } of plan.revocations) {
    notifiedDisconnectedSockets.add(webSocket);
  }
  sendDeliveries(plan);
}

/**
 * Checks remaining live authorized sockets for each candidate User and
 * synchronously broadcasts `presence.updated` (`"offline"`) to all remaining
 * authorized sockets when a Member has 0 active sockets left.
 */
function broadcastPresenceOfflineIfLastSocket(
  state: DurableObjectState,
  candidateUserIds: Iterable<string>,
  excludedSockets?: ReadonlySet<WebSocket>,
): void {
  const candidates = new Set(candidateUserIds);
  if (candidates.size === 0) {
    return;
  }
  const remainingSockets = listSockets(state, undefined, excludedSockets);
  if (remainingSockets.length === 0) {
    return;
  }

  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const revocationBySessionUser = new Map<string, RealtimeRevocationReason | null>();
    const authorizedSockets: WebSocket[] = [];
    const stillOnlineUserIds = new Set<string>();

    for (const { webSocket, identity } of remainingSockets) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const sessionKey = `${identity.sessionId}\0${identity.userId}`;
      let revocation = revocationBySessionUser.get(sessionKey);
      if (revocation === undefined) {
        revocation = socketRevocationReason(sql, identity, now);
        revocationBySessionUser.set(sessionKey, revocation);
      }
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        candidates.add(identity.userId);
        continue;
      }
      authorizedSockets.push(webSocket);
      stillOnlineUserIds.add(identity.userId);
    }

    if (authorizedSockets.length === 0) {
      return result;
    }

    const offlineUserIds = [...candidates]
      .filter((userId) => !stillOnlineUserIds.has(userId))
      .sort();
    for (const offlineUserId of offlineUserIds) {
      const offlinePayload = JSON.stringify(buildPresenceUpdatedEvent(offlineUserId, "offline"));
      for (const webSocket of authorizedSockets) {
        result.deliveries.push({ webSocket, payload: offlinePayload });
      }
    }

    return result;
  });

  for (const { webSocket } of plan.revocations) {
    notifiedDisconnectedSockets.add(webSocket);
  }
  sendDeliveries(plan);
}

/**
 * Handles a WebSocket close, error, or 1008 policy close: marks the socket
 * disconnected and synchronously broadcasts `presence.updated` (`"offline"`) if
 * it was the Member's last active socket.
 */
export function handleSocketDisconnected(state: DurableObjectState, webSocket: WebSocket): void {
  if (notifiedDisconnectedSockets.has(webSocket)) {
    return;
  }
  const identity = parseSocketTags(state.getTags(webSocket));
  notifiedDisconnectedSockets.add(webSocket);
  if (identity === null) {
    return;
  }
  broadcastPresenceOfflineIfLastSocket(state, [identity.userId], new Set([webSocket]));
}

/**
 * Classifies a socket's User/session against current state; null when the
 * socket may still receive events.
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
 * Single-pass post-commit delivery engine shared by every Realtime Hub
 * publisher. Opens one SQLite `transactionSync`, scans accepted sockets once,
 * memoizes session/Membership revocation per `(sessionId, userId)` and
 * Conversation access per `(conversationId, userId)`, and memoizes serialized
 * JSON frames per `userId` so multiple tabs of the same User share one
 * computation and one frame set.
 */
function deliverToSockets(
  state: DurableObjectState,
  buildPayloadsForUser: (ctx: DeliveryContext, userId: string) => readonly string[],
): void {
  const sockets = listSockets(state);
  if (sockets.length === 0) {
    return;
  }

  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const now = Date.now();
    const result: DeliveryPlan = { deliveries: [], revocations: [] };
    const revocationBySessionUser = new Map<string, RealtimeRevocationReason | null>();
    const accessByConversationUser = new Map<string, boolean>();
    const payloadsByUser = new Map<string, readonly string[]>();

    const ctx: DeliveryContext = {
      sql,
      hasConversationAccess(conversationId: string, userId: string): boolean {
        const key = `${conversationId}\0${userId}`;
        const cached = accessByConversationUser.get(key);
        if (cached !== undefined) {
          return cached;
        }
        const allowed = checkConversationAccess(sql, conversationId, userId).status === "allowed";
        accessByConversationUser.set(key, allowed);
        return allowed;
      },
    };

    for (const { webSocket, identity } of sockets) {
      if (identity === null) {
        result.revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
        continue;
      }
      const sessionKey = `${identity.sessionId}\0${identity.userId}`;
      let revocation = revocationBySessionUser.get(sessionKey);
      if (revocation === undefined) {
        revocation = socketRevocationReason(sql, identity, now);
        revocationBySessionUser.set(sessionKey, revocation);
      }
      if (revocation !== null) {
        result.revocations.push({ webSocket, reason: revocation });
        continue;
      }
      let payloads = payloadsByUser.get(identity.userId);
      if (payloads === undefined) {
        payloads = buildPayloadsForUser(ctx, identity.userId);
        payloadsByUser.set(identity.userId, payloads);
      }
      for (const payload of payloads) {
        result.deliveries.push({ webSocket, payload });
      }
    }

    return result;
  });

  sendDeliveries(plan);
}

function buildConversationSummaryEventJson(
  sql: SqlStorage,
  conversationId: string,
  userId: string,
): string {
  const summary = buildConversationSummaryForUser(sql, conversationId, userId);
  const event =
    summary === null
      ? buildConversationRemovedEvent(conversationId)
      : buildConversationUpdatedEvent(summary);
  return JSON.stringify(event);
}

export interface RealtimeUpgradeOutcome {
  readonly response: Response;
  /** Whether session rolling or rate-limit writes mutated SQLite state. */
  readonly stateChanged: boolean;
}

/**
 * Upgrades an authenticated `/ws` request to a hibernatable WebSocket owned by
 * the Workspace DO in a single pass. Re-validates path, HTTP shape, Origin,
 * session cookie, per-IP unauthenticated / per-User authenticated upgrade
 * throttling, and the per-User concurrent WebSocket cap (default 16); excess
 * connections are rejected with `429 rate_limited` without disrupting active
 * sockets.
 */
export async function acceptRealtimeUpgrade(
  state: DurableObjectState,
  env: Env,
  request: Request,
): Promise<RealtimeUpgradeOutcome> {
  const { pathname } = new URL(request.url);
  if (pathname !== "/ws") {
    return { response: errorResponse(404, "not_found", "Not found"), stateChanged: false };
  }

  const rejection = validateRealtimeUpgradeRequest(request, env);
  if (rejection !== null) {
    return { response: rejection, stateChanged: false };
  }

  const sessionToken = readSessionToken(request);
  if (sessionToken === null) {
    return { response: unauthenticatedResponse(), stateChanged: false };
  }
  const tokenHash = await hashSessionToken(sessionToken);
  const clientIp = resolveClientIpKey(request, env);
  const userUpgradeLimit = resolveRateLimit(env, "realtimeUpgrade");
  const ipUpgradeLimit = resolveRateLimit(env, "realtimeUpgradeIp");
  const maxSockets = resolveMaxWebSocketsPerUser(env);
  const staleRevocations: Array<{ webSocket: WebSocket; reason: RealtimeRevocationReason }> = [];
  const authOutcome = state.storage.transactionSync(() => {
    const sql = state.storage.sql;
    const now = Date.now();
    return authenticateRealtimeUpgrade(
      sql,
      {
        tokenHash,
        clientIp,
        userMaxAttempts: userUpgradeLimit.maxAttempts,
        userWindowSeconds: userUpgradeLimit.windowSeconds,
        ipMaxAttempts: ipUpgradeLimit.maxAttempts,
        ipWindowSeconds: ipUpgradeLimit.windowSeconds,
        canAcceptSocket: ({ userId, sessionId }) => {
          const userSockets = state.getWebSockets(userSocketTag(userId));
          if (userSockets.length < maxSockets) {
            return true;
          }
          const revocationBySession = new Map<string, RealtimeRevocationReason | null>();
          let activeCount = 0;
          for (const webSocket of userSockets) {
            if (
              webSocket.readyState === WebSocket.CLOSING ||
              webSocket.readyState === WebSocket.CLOSED
            ) {
              continue;
            }
            const identity = parseSocketTags(state.getTags(webSocket));
            if (identity === null) {
              staleRevocations.push({
                webSocket,
                reason: REALTIME_CLOSE_REASONS.sessionRevoked,
              });
              continue;
            }
            let revocation = revocationBySession.get(identity.sessionId);
            if (revocation === undefined) {
              revocation =
                identity.sessionId === sessionId
                  ? null
                  : socketRevocationReason(sql, identity, now);
              revocationBySession.set(identity.sessionId, revocation);
            }
            if (revocation !== null) {
              staleRevocations.push({ webSocket, reason: revocation });
              continue;
            }
            activeCount += 1;
          }
          return activeCount < maxSockets;
        },
      },
      now,
    );
  });
  for (const { webSocket, reason } of staleRevocations) {
    notifiedDisconnectedSockets.add(webSocket);
    revokeSocket(webSocket, reason);
  }
  if (authOutcome.status === "unauthenticated") {
    return { response: unauthenticatedResponse(), stateChanged: authOutcome.stateChanged };
  }
  if (authOutcome.status === "rate_limited") {
    return {
      response: rateLimitedResponse(
        authOutcome.retryAfterSeconds,
        "Too many realtime connection attempts. Try again later.",
      ),
      stateChanged: authOutcome.stateChanged,
    };
  }
  if (authOutcome.status === "too_many_sockets") {
    return {
      response: errorResponse(
        429,
        "rate_limited",
        "Too many concurrent realtime connections. Close another tab and try again.",
      ),
      stateChanged: authOutcome.stateChanged,
    };
  }
  const { session } = authOutcome;

  const pair = new WebSocketPair();
  state.acceptWebSocket(
    pair[1],
    buildSocketTags({
      userId: session.identity.user.id,
      sessionId: session.sessionId,
    }),
  );
  publishPresenceOnConnect(state, pair[1], session.identity.user.id);
  const headers = session.rolled
    ? {
        "set-cookie": buildSessionCookie(sessionToken, {
          secure: resolveCookieSecure(env),
        }),
      }
    : undefined;
  return {
    response: new Response(null, { status: 101, webSocket: pair[0], headers }),
    stateChanged: authOutcome.stateChanged,
  };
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
  const affectedUserIds = new Set<string>();
  const closedSockets = new Set<WebSocket>();
  for (const { webSocket, identity } of listSockets(state, sessionSocketTag(sessionId))) {
    if (identity?.sessionId === sessionId) {
      notifiedDisconnectedSockets.add(webSocket);
      closedSockets.add(webSocket);
      affectedUserIds.add(identity.userId);
      revokeSocket(webSocket, reason);
    }
  }
  if (affectedUserIds.size > 0) {
    broadcastPresenceOfflineIfLastSocket(state, affectedUserIds, closedSockets);
  }
}

/**
 * Closes every socket belonging to one User, optionally retaining the current
 * session or closing a rotated-in-place current session cleanly without
 * emitting `session.revoked` (so the active browser reconnects with its
 * rotated `Set-Cookie` instead of racing an auth check with the old cookie).
 */
export function closeSocketsForUser(
  state: DurableObjectState,
  userId: string,
  options: {
    exceptSessionId?: string;
    rotatedSessionId?: string;
    reason?: RealtimeRevocationReason;
  } = {},
): void {
  const reason = options.reason ?? REALTIME_CLOSE_REASONS.sessionRevoked;
  const closedSockets = new Set<WebSocket>();
  for (const { webSocket, identity } of listSockets(state, userSocketTag(userId))) {
    if (identity?.userId !== userId) {
      continue;
    }
    if (options.exceptSessionId !== undefined && identity.sessionId === options.exceptSessionId) {
      continue;
    }
    notifiedDisconnectedSockets.add(webSocket);
    closedSockets.add(webSocket);
    if (
      options.rotatedSessionId !== undefined &&
      identity.sessionId === options.rotatedSessionId
    ) {
      closeSocket(webSocket, SESSION_ROTATED_CLOSE_CODE, SESSION_ROTATED_CLOSE_REASON);
      continue;
    }
    revokeSocket(webSocket, reason);
  }
  if (closedSockets.size > 0) {
    broadcastPresenceOfflineIfLastSocket(state, [userId], closedSockets);
  }
}

/**
 * Publishes a newly created root Message (Channel or DM) in one snapshot pass:
 * optional `conversation.updated` for a newly created DM, `message.created`
 * for every currently authorized Member, and `read-state.updated` for every
 * affected Member (including the author only on a self-Mention).
 */
export function publishMessageCreated(
  state: DurableObjectState,
  input: PublishMessageCreatedInput,
): void {
  const { message } = input;
  const conversationId = message.conversationId;
  const authorId = message.author.id;
  const authorSelfMentioned = message.mentions.some((mention) => mention.id === authorId);
  const createdConversationUsers =
    input.createdConversationUserIds === undefined
      ? null
      : new Set(input.createdConversationUserIds);

  deliverToSockets(state, (ctx, userId) => {
    const payloads: string[] = [];
    if (createdConversationUsers !== null && createdConversationUsers.has(userId)) {
      payloads.push(buildConversationSummaryEventJson(ctx.sql, conversationId, userId));
    }
    if (!ctx.hasConversationAccess(conversationId, userId)) {
      return payloads;
    }
    const viewerMessage = findMessageById(ctx.sql, message.id, userId);
    if (viewerMessage !== null) {
      payloads.push(JSON.stringify(buildMessageCreatedEvent(viewerMessage, null)));
    }
    if (userId !== authorId || authorSelfMentioned) {
      const readState = readConversationReadState(ctx.sql, conversationId, userId);
      payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
    }
    return payloads;
  });
}

/**
 * Publishes an edited root or Reply Message in one snapshot pass:
 * `message.updated` for every currently authorized Member (omitted if the
 * Message became a Tombstone concurrently), plus targeted Conversation and
 * Thread `read-state.updated` frames for Members whose Mentions changed
 * (including released mention-only Thread participants).
 */
export function publishMessageEdited(
  state: DurableObjectState,
  input: PublishMessageEditedInput,
): void {
  const { message, rootThread, mentionChanges } = input;
  const conversationId = message.conversationId;
  const threadRootId = message.rootMessageId ?? message.id;
  const affectedUserIds = new Set([
    ...mentionChanges.addedUserIds,
    ...mentionChanges.removedUserIds,
  ]);

  deliverToSockets(state, (ctx, userId) => {
    if (!ctx.hasConversationAccess(conversationId, userId)) {
      return [];
    }
    const payloads: string[] = [];
    const viewerMessage = findMessageById(ctx.sql, message.id, userId);
    if (viewerMessage !== null && viewerMessage.deletedAt === null) {
      payloads.push(JSON.stringify(buildMessageUpdatedEvent(viewerMessage, rootThread)));
    }
    if (affectedUserIds.has(userId)) {
      const readState = readConversationReadState(ctx.sql, conversationId, userId);
      payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      const threadState = readThreadReadState(ctx.sql, conversationId, threadRootId, userId);
      payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
    }
    return payloads;
  });
}

/**
 * Publishes a Tombstoned root or Reply Message in one snapshot pass:
 * `message.deleted` for every currently authorized Member plus affected
 * Conversation and Thread `read-state.updated` frames (including released
 * mention-only Thread participants and self-Mention authors).
 */
export function publishMessageDeleted(
  state: DurableObjectState,
  input: PublishMessageDeletedInput,
): void {
  const { message, rootThread, removedMentionUserIds, unpinnedPinCount = null } = input;
  const conversationId = message.conversationId;
  const rootMessageId = message.rootMessageId;
  const authorId = message.author.id;
  const removedMentions = new Set(removedMentionUserIds);
  const authorSelfMentioned = removedMentions.has(authorId);
  const pinUpdatedPayload =
    unpinnedPinCount !== null
      ? JSON.stringify(
          buildPinUpdatedEvent({
            conversationId,
            action: "unpinned",
            messageId: message.id,
            pinCount: unpinnedPinCount,
          }),
        )
      : null;

  deliverToSockets(state, (ctx, userId) => {
    if (!ctx.hasConversationAccess(conversationId, userId)) {
      return [];
    }
    const payloads: string[] = [];
    const viewerMessage = findMessageById(ctx.sql, message.id, userId);
    if (viewerMessage !== null) {
      payloads.push(JSON.stringify(buildMessageDeletedEvent(viewerMessage, rootThread)));
    }
    if (pinUpdatedPayload !== null) {
      payloads.push(pinUpdatedPayload);
    }
    if (rootMessageId === null) {
      if (userId !== authorId || authorSelfMentioned) {
        const readState = readConversationReadState(ctx.sql, conversationId, userId);
        payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      }
      if (removedMentions.has(userId)) {
        const threadState = readThreadReadState(ctx.sql, conversationId, message.id, userId);
        payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
      }
    } else {
      if (userId !== authorId || authorSelfMentioned) {
        const threadState = readThreadReadState(ctx.sql, conversationId, rootMessageId, userId);
        if (threadState.participant || removedMentions.has(userId)) {
          payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
        }
      }
      if (removedMentions.has(userId)) {
        const readState = readConversationReadState(ctx.sql, conversationId, userId);
        payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      }
    }
    return payloads;
  });
}

/**
 * Publishes a newly created Reply in one snapshot pass: `message.created` with
 * updated `rootThread` for every currently authorized Member, Thread
 * `read-state.updated` for participating Members (excluding the author unless
 * self-mentioned), and Conversation `read-state.updated` for mentioned Members
 * whose derived Conversation mention count increased.
 */
export function publishReplyCreated(
  state: DurableObjectState,
  input: PublishReplyCreatedInput,
): void {
  const { message, rootThread } = input;
  const conversationId = message.conversationId;
  const rootMessageId = message.rootMessageId;
  const authorId = message.author.id;
  const mentionedUserIds = new Set(message.mentions.map((mention) => mention.id));
  const authorSelfMentioned = mentionedUserIds.has(authorId);

  deliverToSockets(state, (ctx, userId) => {
    if (!ctx.hasConversationAccess(conversationId, userId)) {
      return [];
    }
    const payloads: string[] = [];
    const viewerMessage = findMessageById(ctx.sql, message.id, userId);
    if (viewerMessage !== null) {
      payloads.push(JSON.stringify(buildMessageCreatedEvent(viewerMessage, rootThread)));
    }
    if (rootMessageId !== null && (userId !== authorId || authorSelfMentioned)) {
      const threadState = readThreadReadState(ctx.sql, conversationId, rootMessageId, userId);
      if (threadState.participant) {
        payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
      }
      if (mentionedUserIds.has(userId)) {
        const readState = readConversationReadState(ctx.sql, conversationId, userId);
        payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      }
    }
    return payloads;
  });
}

/**
 * Publishes `reaction.updated` for one live Message in one snapshot pass,
 * recomputing `reactions[].reactedByMe` per receiving Member and skipping
 * Tombstones.
 */
export function publishReactionUpdated(
  state: DurableObjectState,
  conversationId: string,
  messageId: string,
): void {
  deliverToSockets(state, (ctx, userId) => {
    if (!ctx.hasConversationAccess(conversationId, userId)) {
      return [];
    }
    const message = findMessageById(ctx.sql, messageId, userId);
    if (
      message === null ||
      message.deletedAt !== null ||
      message.conversationId !== conversationId
    ) {
      return [];
    }
    return [JSON.stringify(buildReactionUpdatedEvent(message))];
  });
}

/**
 * Publishes `conversation.updated` (or removal when access was lost) to the
 * sockets of the affected active Members, or to all currently authorized
 * Conversation members when `affectedUserIds` is omitted (e.g. topic updates).
 */
export function publishConversationUpdated(
  state: DurableObjectState,
  conversationId: string,
  affectedUserIds?: readonly string[],
): void {
  if (affectedUserIds === undefined) {
    deliverToSockets(state, (ctx, userId) => {
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      return [buildConversationSummaryEventJson(ctx.sql, conversationId, userId)];
    });
    return;
  }
  const affected = new Set(affectedUserIds);
  if (affected.size === 0) {
    return;
  }
  deliverToSockets(state, (ctx, userId) => {
    if (!affected.has(userId)) {
      return [];
    }
    return [buildConversationSummaryEventJson(ctx.sql, conversationId, userId)];
  });
}

/**
 * Publishes an explicit Conversation and/or Thread `read-state.updated` frame
 * to every socket of one User (all their tabs) and to no other User.
 */
export function publishReadStateUpdated(
  state: DurableObjectState,
  userId: string,
  readState: PublishReadStateUpdatedInput,
): void {
  const event = buildReadStateUpdatedEvent(
    readState.conversationReadState,
    readState.threadReadState,
  );
  if (event === null) {
    return;
  }
  const payload = JSON.stringify(event);
  deliverToSockets(state, (_ctx, candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/**
 * Publishes one email-free `user.updated` event to every active Workspace
 * WebSocket connection (including all tabs of the acting User and all active
 * teammates). `deliverToSockets` re-validates each socket's active session and
 * Membership inside one snapshot transaction so deactivated Users and revoked
 * sessions never receive the event.
 */
export function publishUserUpdated(
  state: DurableObjectState,
  user: MemberDirectoryEntry,
): void {
  const payload = JSON.stringify(buildUserUpdatedEvent(user));
  deliverToSockets(state, () => [payload]);
}

/**
 * Publishes `pin.updated` to all currently authorized active sockets in
 * `payload.conversationId` (strictly enforcing ADR-0003).
 */
export function publishPinUpdated(
  state: DurableObjectState,
  pinPayload: PinUpdatedPayload,
): void {
  const payload = JSON.stringify(buildPinUpdatedEvent(pinPayload));
  deliverToSockets(state, (ctx, userId) =>
    ctx.hasConversationAccess(pinPayload.conversationId, userId) ? [payload] : [],
  );
}

/**
 * Publishes `notification-preference.updated` strictly to every active socket
 * of the acting Member (all their open tabs) and to no other Member.
 */
export function publishNotificationPreferenceUpdated(
  state: DurableObjectState,
  userId: string,
  conversationId: string,
  level: NotificationPreferenceLevel,
): void {
  const payload = JSON.stringify(buildNotificationPreferenceUpdatedEvent(conversationId, level));
  deliverToSockets(state, (_ctx, candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}
