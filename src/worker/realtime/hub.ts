/**
 * Workspace DO realtime hub: authenticated `/ws` upgrades with per-User socket
 * quotas, hibernatable socket management, single-pass memoized fanout, and
 * revocation closes.
 *
 * Sockets are accepted with `ctx.acceptWebSocket` and tagged with their User
 * and session id, so they survive DO hibernation/eviction without an in-memory
 * registry. Every publish runs inside one post-commit SQLite transaction,
 * reads session/Membership state and Conversation access for every connected
 * User in batched queries, reads the published Message and the affected
 * Users' read state once per publish rather than once per User, and delivers
 * both Conversation/Message frames and affected-User `read-state.updated`
 * frames in a single snapshot pass. Events are best-effort after commit with no replay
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
import { authenticateRealtimeUpgrade } from "../domain/auth";
import { buildConversationSummaryForUser } from "../domain/conversations";
import { listConversationAccessUserIds } from "../domain/conversation-access";
import { readMessageViews } from "../domain/messages";
import { readConversationReadStates, readThreadReadStates } from "../domain/read-state";
import type { Env } from "../env";
import { errorResponse, rateLimitedResponse, unauthenticatedResponse } from "../http";
import { hashSessionToken } from "../security/tokens";
import {
  appendOfflinePresenceDeliveries,
  partitionAuthorizedSockets,
  socketRevocationReason,
  type SocketCandidate,
  type SocketIdentity,
} from "./delivery";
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

type SocketEntry = SocketCandidate<WebSocket>;

interface DeliveryPlan {
  deliveries: Array<{ webSocket: WebSocket; payload: string }>;
  revocations: Array<{ webSocket: WebSocket; reason: RealtimeRevocationReason }>;
}

interface DeliveryContext {
  readonly sql: SqlStorage;
  /** Distinct authorized User IDs in socket order. */
  readonly userIds: readonly string[];
  /** Conversation access for this pass, read once per Conversation. */
  hasConversationAccess(conversationId: string, userId: string): boolean;
  /** The authorized Users with access to `conversationId`, in socket order. */
  usersWithAccess(conversationId: string): string[];
}

/** Builds one User's serialized frames, in delivery order. */
type PayloadBuilder = (userId: string) => readonly string[];

/**
 * Serializes each distinct event source once: `readMessageViews` shares one
 * Message object between viewers whose views match, so most Users reuse the
 * same frame.
 */
function memoizeJson<T extends object>(buildEvent: (value: T) => unknown): (value: T) => string {
  const cache = new Map<T, string>();
  return (value) => {
    let json = cache.get(value);
    if (json === undefined) {
      json = JSON.stringify(buildEvent(value));
      cache.set(value, json);
    }
    return json;
  };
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
    const { authorized, revocations, onlineUserIds, revokedUserIds } = partitionAuthorizedSockets(
      state.storage.sql,
      otherSockets,
      Date.now(),
    );
    const deliveries: DeliveryPlan["deliveries"] = [];
    const hadOtherActiveSocketForUser = onlineUserIds.has(userId);
    onlineUserIds.add(userId);
    const authorizedOtherSockets = authorized.map((entry) => entry.webSocket);

    const snapshotPayload = JSON.stringify(buildPresenceSnapshotEvent([...onlineUserIds]));
    deliveries.push({ webSocket: acceptedSocket, payload: snapshotPayload });

    if (!hadOtherActiveSocketForUser && authorizedOtherSockets.length > 0) {
      const onlinePayload = JSON.stringify(buildPresenceUpdatedEvent(userId, "online"));
      for (const webSocket of authorizedOtherSockets) {
        deliveries.push({ webSocket, payload: onlinePayload });
      }
    }

    if (revokedUserIds.size > 0) {
      appendOfflinePresenceDeliveries(
        deliveries,
        authorizedOtherSockets,
        revokedUserIds,
        onlineUserIds,
      );
    }

    return { deliveries, revocations };
  });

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
    const { authorized, revocations, onlineUserIds, revokedUserIds } = partitionAuthorizedSockets(
      state.storage.sql,
      remainingSockets,
      Date.now(),
    );
    const deliveries: DeliveryPlan["deliveries"] = [];
    for (const revokedUserId of revokedUserIds) {
      candidates.add(revokedUserId);
    }
    appendOfflinePresenceDeliveries(
      deliveries,
      authorized.map((entry) => entry.webSocket),
      candidates,
      onlineUserIds,
    );
    return { deliveries, revocations };
  });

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

function sendDeliveries(plan: DeliveryPlan): void {
  for (const { webSocket, reason } of plan.revocations) {
    notifiedDisconnectedSockets.add(webSocket);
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
 * reads session/Membership revocation and Conversation access for every
 * connected User in batches, then calls `prepare` once with every authorized
 * User so the publisher can read shared state in batched queries before
 * building each User's frames. Frames are memoized per `userId` so multiple
 * tabs of the same User share one frame set. Passively revoked sockets whose
 * User has no remaining active socket also emit `presence.updated`
 * (`"offline"`).
 */
function deliverToSockets(
  state: DurableObjectState,
  prepare: (ctx: DeliveryContext) => PayloadBuilder,
): void {
  const sockets = listSockets(state);
  if (sockets.length === 0) {
    return;
  }

  const plan = state.storage.transactionSync((): DeliveryPlan => {
    const sql = state.storage.sql;
    const { authorized, revocations, onlineUserIds, revokedUserIds } = partitionAuthorizedSockets(
      sql,
      sockets,
      Date.now(),
    );
    const deliveries: DeliveryPlan["deliveries"] = [];
    const accessByConversation = new Map<string, ReadonlySet<string>>();
    const payloadsByUser = new Map<string, readonly string[]>();
    const userIds = [...new Set(authorized.map((entry) => entry.identity.userId))];

    const accessFor = (conversationId: string): ReadonlySet<string> => {
      let access = accessByConversation.get(conversationId);
      if (access === undefined) {
        access = listConversationAccessUserIds(sql, conversationId);
        accessByConversation.set(conversationId, access);
      }
      return access;
    };
    const ctx: DeliveryContext = {
      sql,
      userIds,
      hasConversationAccess: (conversationId, userId) => accessFor(conversationId).has(userId),
      usersWithAccess: (conversationId) => {
        const access = accessFor(conversationId);
        return userIds.filter((userId) => access.has(userId));
      },
    };
    const buildPayloads = prepare(ctx);

    for (const { webSocket, identity } of authorized) {
      let payloads = payloadsByUser.get(identity.userId);
      if (payloads === undefined) {
        payloads = buildPayloads(identity.userId);
        payloadsByUser.set(identity.userId, payloads);
      }
      for (const payload of payloads) {
        deliveries.push({ webSocket, payload });
      }
    }

    if (revokedUserIds.size > 0) {
      appendOfflinePresenceDeliveries(
        deliveries,
        authorized.map((entry) => entry.webSocket),
        revokedUserIds,
        onlineUserIds,
      );
    }

    return { deliveries, revocations };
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

  deliverToSockets(state, (ctx) => {
    const recipients = ctx.usersWithAccess(conversationId);
    const views = readMessageViews(ctx.sql, message.id, recipients);
    const readStates = readConversationReadStates(
      ctx.sql,
      conversationId,
      recipients.filter((userId) => userId !== authorId || authorSelfMentioned),
    );
    const createdJson = memoizeJson((viewerMessage: Message) =>
      buildMessageCreatedEvent(viewerMessage, null),
    );
    return (userId) => {
      const payloads: string[] = [];
      if (createdConversationUsers !== null && createdConversationUsers.has(userId)) {
        payloads.push(buildConversationSummaryEventJson(ctx.sql, conversationId, userId));
      }
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return payloads;
      }
      if (views !== null) {
        payloads.push(createdJson(views.forViewer(userId)));
      }
      const readState = readStates.get(userId);
      if (readState !== undefined) {
        payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      }
      return payloads;
    };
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

  deliverToSockets(state, (ctx) => {
    const recipients = ctx.usersWithAccess(conversationId);
    const views = readMessageViews(ctx.sql, message.id, recipients);
    const affectedRecipients = recipients.filter((userId) => affectedUserIds.has(userId));
    const readStates = readConversationReadStates(ctx.sql, conversationId, affectedRecipients);
    const threadStates = readThreadReadStates(
      ctx.sql,
      conversationId,
      threadRootId,
      affectedRecipients,
    );
    const updatedJson = memoizeJson((viewerMessage: Message) =>
      buildMessageUpdatedEvent(viewerMessage, rootThread),
    );
    return (userId) => {
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const payloads: string[] = [];
      const viewerMessage = views?.forViewer(userId) ?? null;
      if (viewerMessage !== null && viewerMessage.deletedAt === null) {
        payloads.push(updatedJson(viewerMessage));
      }
      if (affectedUserIds.has(userId)) {
        payloads.push(
          JSON.stringify(buildConversationReadStateUpdatedEvent(readStates.get(userId)!)),
          JSON.stringify(buildThreadReadStateUpdatedEvent(threadStates.get(userId)!)),
        );
      }
      return payloads;
    };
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

  deliverToSockets(state, (ctx) => {
    const recipients = ctx.usersWithAccess(conversationId);
    const views = readMessageViews(ctx.sql, message.id, recipients);
    const nonAuthorRecipients = recipients.filter(
      (userId) => userId !== authorId || authorSelfMentioned,
    );
    const removedMentionRecipients = recipients.filter((userId) => removedMentions.has(userId));
    const readStates = readConversationReadStates(
      ctx.sql,
      conversationId,
      rootMessageId === null ? nonAuthorRecipients : removedMentionRecipients,
    );
    const threadStates = readThreadReadStates(
      ctx.sql,
      conversationId,
      rootMessageId ?? message.id,
      rootMessageId === null ? removedMentionRecipients : nonAuthorRecipients,
    );
    const deletedJson = memoizeJson((viewerMessage: Message) =>
      buildMessageDeletedEvent(viewerMessage, rootThread),
    );
    return (userId) => {
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const payloads: string[] = [];
      if (views !== null) {
        payloads.push(deletedJson(views.forViewer(userId)));
      }
      if (pinUpdatedPayload !== null) {
        payloads.push(pinUpdatedPayload);
      }
      const readState = readStates.get(userId);
      const threadState = threadStates.get(userId);
      if (rootMessageId === null) {
        if (readState !== undefined) {
          payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
        }
        if (threadState !== undefined) {
          payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
        }
      } else {
        if (
          threadState !== undefined &&
          (threadState.participant || removedMentions.has(userId))
        ) {
          payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
        }
        if (readState !== undefined) {
          payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
        }
      }
      return payloads;
    };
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

  deliverToSockets(state, (ctx) => {
    const recipients = ctx.usersWithAccess(conversationId);
    const views = readMessageViews(ctx.sql, message.id, recipients);
    const nonAuthorRecipients =
      rootMessageId === null
        ? []
        : recipients.filter((userId) => userId !== authorId || authorSelfMentioned);
    const threadStates =
      rootMessageId === null
        ? new Map<string, ThreadReadState>()
        : readThreadReadStates(ctx.sql, conversationId, rootMessageId, nonAuthorRecipients);
    const readStates = readConversationReadStates(
      ctx.sql,
      conversationId,
      nonAuthorRecipients.filter((userId) => mentionedUserIds.has(userId)),
    );
    const createdJson = memoizeJson((viewerMessage: Message) =>
      buildMessageCreatedEvent(viewerMessage, rootThread),
    );
    return (userId) => {
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const payloads: string[] = [];
      if (views !== null) {
        payloads.push(createdJson(views.forViewer(userId)));
      }
      const threadState = threadStates.get(userId);
      if (threadState?.participant === true) {
        payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
      }
      const readState = readStates.get(userId);
      if (readState !== undefined) {
        payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
      }
      return payloads;
    };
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
  deliverToSockets(state, (ctx) => {
    const views = readMessageViews(ctx.sql, messageId, ctx.usersWithAccess(conversationId));
    const reactionJson = memoizeJson((viewerMessage: Message) =>
      buildReactionUpdatedEvent(viewerMessage),
    );
    return (userId) => {
      if (views === null || !ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const message = views.forViewer(userId);
      if (message.deletedAt !== null || message.conversationId !== conversationId) {
        return [];
      }
      return [reactionJson(message)];
    };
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
    deliverToSockets(state, (ctx) => (userId) => {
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
  deliverToSockets(state, (ctx) => (userId) => {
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
  deliverToSockets(state, () => (candidateUserId) =>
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
  deliverToSockets(state, () => () => [payload]);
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
  deliverToSockets(state, (ctx) => (userId) =>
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
  deliverToSockets(state, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}
