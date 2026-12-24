/**
 * Workspace DO realtime hub: authenticated `/ws` upgrades with per-User socket
 * quotas, hibernatable socket management, single-pass memoized fanout, and
 * revocation closes.
 *
 * Sockets are accepted with `ctx.acceptWebSocket` and tagged with their User
 * and session id, so they survive DO hibernation/eviction without an in-memory
 * registry. Every publish names its `Audience` (the Workspace, some Users, or
 * a Conversation's members) and looks up only those Users' sockets, by their
 * `user:<id>` tag, or by listing every socket once when the audience is a
 * large share of them. Inside one post-commit SQLite transaction it reads
 * session/Membership state and Conversation access for those sockets in
 * batched queries, reads the published Message and the affected Users' read
 * state once per publish rather than once per User, and delivers both
 * Conversation/Message frames and affected-User `read-state.updated` frames
 * in a single snapshot pass. Events are best-effort after commit with no
 * replay log; reconnecting clients re-fetch authoritative state over HTTP, and
 * so does a first connection that is told `opening.outdated`.
 */
import type {
  AdminResetNotice,
  AlertSettings,
  ConversationReadState,
  MemberDirectoryEntry,
  Message,
  NotificationPreferenceLevel,
  ScheduledMessageCounts,
  ThreadReadState,
  ThreadSummary,
} from "../../shared/api";
import {
  REALTIME_CLOSE_CODES,
  REALTIME_CLOSE_REASONS,
  buildChannelMembersUpdatedEvent,
  buildConversationReadStateUpdatedEvent,
  buildConversationRemovedEvent,
  buildConversationUpdatedEvent,
  buildMessageCreatedEvent,
  buildMessageDeletedEvent,
  buildMessageUpdatedEvent,
  buildAdminResetUpdatedEvent,
  buildAlertSettingsUpdatedEvent,
  buildLaterUpdatedEvent,
  buildFavoriteUpdatedEvent,
  buildNotificationPreferenceUpdatedEvent,
  buildOpeningOutdatedEvent,
  buildTwoFactorUpdatedEvent,
  buildPinUpdatedEvent,
  buildMessageRefreshedEvent,
  buildReadStateUpdatedEvent,
  buildSessionRevokedEvent,
  buildThreadReadStateUpdatedEvent,
  buildUserUpdatedEvent,
  OPENED_QUERY_PARAM,
  PRESENCE_CHANGES,
  PRESENCE_QUERY_PARAM,
  type ChannelContentEvent,
  type CustomEmojiEvent,
  type MessageRefreshedType,
  type PinUpdatedPayload,
  type PresenceStatus,
  type RealtimeRevocationReason,
  type FavoriteUpdatedPayload,
  type LaterUpdatedPayload,
  type ScheduledMessagesUpdatedEvent,
} from "../../shared/realtime";
import { readSessionDevice } from "../auth/device";
import { buildSessionCookie, readSessionToken } from "../auth/session";
import {
  resolveClientIpKey,
  resolveCookieSecure,
  resolveMaxWebSocketsPerUser,
  resolveRateLimit,
} from "../config";
import { authenticateRealtimeUpgrade } from "../domain/auth";
import { checkConversationAccess } from "../domain/conversation-access";
import { buildConversationSummaryForUser } from "../domain/conversations";
import { readCustomStatus } from "../domain/custom-status";
import { readMessageViews } from "../domain/messages";
import { readConversationReadStates, readThreadReadStates } from "../domain/read-state";
import type { DomainSqlStorage } from "../domain/sql-storage";
import type { Env } from "../env";
import { errorResponse, rateLimitedResponse, unauthenticatedResponse } from "../http";
import { hashSessionToken } from "../security/tokens";
import {
  audienceUserIds,
  memoizeJson,
  partitionAuthorizedSockets,
  planDeliveries,
  planPresence,
  socketRevocationReason,
  type Audience,
  type ConversationAccessCache,
  type DeliveryContext,
  type DeliveryPlan,
  type PayloadBuilder,
  type PendingPresence,
  type SocketCandidate,
  type SocketIdentity,
} from "./delivery";
import { createRecentChanges, type RecentChanges } from "./recent-changes";
import { validateRealtimeUpgradeRequest } from "./upgrade";

const SOCKET_USER_TAG_PREFIX = "user:";
const SOCKET_SESSION_TAG_PREFIX = "session:";
/** On the sockets of clients that take `presence.changed` (see `PRESENCE_QUERY_PARAM`). */
const PRESENCE_CHANGES_SOCKET_TAG = "presence:changes";
const SESSION_ROTATED_CLOSE_CODE = 1000;
const SESSION_ROTATED_CLOSE_REASON = "session_rotated";

/**
 * Deduplicates Presence offline broadcasts when a socket is closed by the
 * server (revocation, rotation, or 1008 policy close) and `workerd` later
 * invokes `webSocketClose` / `webSocketError` for the same live JS instance.
 * Holds weak references only (zero timers, zero SQLite state, zero leaks).
 */
const notifiedDisconnectedSockets = new WeakSet<WebSocket>();

const recentChangesByWorkspace = new WeakMap<DurableObjectState, RecentChanges>();

/** What this Workspace announced lately (see `recent-changes.ts`). */
export function recentChangesOf(state: DurableObjectState): RecentChanges {
  let changes = recentChangesByWorkspace.get(state);
  if (changes === undefined) {
    changes = createRecentChanges();
    recentChangesByWorkspace.set(state, changes);
  }
  return changes;
}

type SocketEntry = SocketCandidate<WebSocket>;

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

/** The open, not yet disconnected sockets among `webSockets`, with their identity. */
function listSockets(
  state: DurableObjectState,
  webSockets: readonly WebSocket[],
  excludeSockets?: ReadonlySet<WebSocket>,
): SocketEntry[] {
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

/** The Users who have Confab open right now. The caller holds the transaction. */
export function readOnlineUserIds(
  state: DurableObjectState,
  sql: DomainSqlStorage,
  nowMs: number,
): ReadonlySet<string> {
  return partitionAuthorizedSockets(sql, listSockets(state, state.getWebSockets()), nowMs)
    .onlineUserIds;
}

/**
 * The least time between two Presence announcements. A change after a quiet
 * moment is announced at once. Changes that follow it closely wait for the
 * next announcement and share it, so N Members reconnecting together cost a
 * few passes over the open sockets instead of N.
 */
export const PRESENCE_ANNOUNCEMENT_GAP_MS = 250;

interface PresenceAnnouncer extends PendingPresence<WebSocket> {
  lastAnnouncedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * In memory only. The timer keeps the Workspace DO from hibernating while an
 * announcement waits, and a restart closes every socket, so nothing is lost.
 */
const presenceAnnouncers = new WeakMap<DurableObjectState, PresenceAnnouncer>();

function presenceAnnouncerOf(state: DurableObjectState): PresenceAnnouncer {
  let announcer = presenceAnnouncers.get(state);
  if (announcer === undefined) {
    announcer = { newSockets: new Set(), announced: new Map(), lastAnnouncedAt: 0, timer: null };
    presenceAnnouncers.set(state, announcer);
  }
  return announcer;
}

/** Announces the pending Presence news now, or once the gap since the last announcement is over. */
function announcePresenceSoon(state: DurableObjectState): void {
  const announcer = presenceAnnouncerOf(state);
  if (announcer.timer !== null) {
    return;
  }
  const waitMs = announcer.lastAnnouncedAt + PRESENCE_ANNOUNCEMENT_GAP_MS - Date.now();
  if (waitMs <= 0) {
    announcePresence(state);
    return;
  }
  // A clock set back must not hold Presence for longer than the gap.
  announcer.timer = setTimeout(
    () => announcePresence(state),
    Math.min(waitMs, PRESENCE_ANNOUNCEMENT_GAP_MS),
  );
}

/** Checks every open socket, closes the ones that fail, and announces the pending Presence news. */
function announcePresence(state: DurableObjectState): void {
  const announcer = presenceAnnouncerOf(state);
  if (announcer.timer !== null) {
    clearTimeout(announcer.timer);
    announcer.timer = null;
  }
  announcer.lastAnnouncedAt = Date.now();
  const sockets = listSockets(state, state.getWebSockets());
  const plan = state.storage.transactionSync(() =>
    planPresence(
      state.storage.sql,
      sockets,
      announcer,
      (webSocket) => state.getTags(webSocket).includes(PRESENCE_CHANGES_SOCKET_TAG),
      Date.now(),
    ),
  );
  announcer.newSockets.clear();
  announcer.announced.clear();
  sendDeliveries(plan);
}

/** Whether the User has an open socket with a usable session, other than `except`. */
function hasUsableSocket(state: DurableObjectState, userId: string, except?: WebSocket): boolean {
  const sockets = listSockets(
    state,
    state.getWebSockets(userSocketTag(userId)),
    except === undefined ? undefined : new Set([except]),
  );
  return (
    sockets.length > 0 &&
    state.storage.transactionSync(
      () => partitionAuthorizedSockets(state.storage.sql, sockets, Date.now()).authorized.length > 0,
    )
  );
}

/** Remembers what the open tabs believe about a Member, unless a change to them is already waiting. */
function notePresenceChange(state: DurableObjectState, userId: string, before: PresenceStatus): void {
  const { announced } = presenceAnnouncerOf(state);
  if (!announced.has(userId)) {
    announced.set(userId, before);
  }
}

/** Gives a new socket its `presence.snapshot`, and tells the others when it is the Member's first. */
function publishPresenceOnConnect(
  state: DurableObjectState,
  acceptedSocket: WebSocket,
  userId: string,
): void {
  presenceAnnouncerOf(state).newSockets.add(acceptedSocket);
  if (!hasUsableSocket(state, userId, acceptedSocket)) {
    notePresenceChange(state, userId, "offline");
  }
  announcePresenceSoon(state);
}

/** Announces each of these Users offline, unless another of their sockets is still open. */
function publishPresenceOnDisconnect(state: DurableObjectState, userIds: Iterable<string>): void {
  let changed = false;
  for (const userId of userIds) {
    if (!hasUsableSocket(state, userId)) {
      notePresenceChange(state, userId, "online");
      changed = true;
    }
  }
  if (changed) {
    announcePresenceSoon(state);
  }
}

/**
 * Closes every socket whose session expired or was revoked, or whose Member
 * was deactivated, and announces offline any Member left with no socket. The
 * maintenance alarm runs it, so a stale socket outside every publish's
 * audience is still closed soon after its session ends.
 */
export function closeUnauthorizedSockets(state: DurableObjectState): void {
  announcePresence(state);
}

/**
 * Handles a WebSocket close, error, or 1008 policy close: marks the socket
 * disconnected and announces the Member offline if it was their last active
 * socket.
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
  publishPresenceOnDisconnect(state, [identity.userId]);
}

function sendDeliveries(plan: DeliveryPlan<WebSocket>): void {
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
 * Audiences up to this many Users always use one `user:<id>` tag lookup per
 * User, about 0.03 ms at this size in `pnpm bench:fanout`. Only larger ones
 * count the connected sockets, which in workerd means listing them all, so a
 * read marker, DM, or small Channel never pays for that count.
 */
export const MAX_USERS_FOR_TAG_LOOKUP_ONLY = 64;

/**
 * An audience with more Users than this share of the connected sockets is
 * found by listing every socket once instead of one tag lookup per User. With
 * 2,000 Users on 2,200 sockets, `pnpm bench:fanout --users 2000` measured
 * 0.23 ms to list every socket and about 0.39 µs per User for tag lookups, a
 * crossover near 0.27.
 */
export const FULL_LISTING_AUDIENCE_SHARE = 0.25;

/** The open sockets of an audience's Users, or every open socket. */
function listAudienceSockets(
  state: DurableObjectState,
  audience: Audience,
  access: ConversationAccessCache,
): SocketEntry[] {
  const userIds = audienceUserIds(state.storage.sql, audience, access);
  if (userIds === null) {
    return listSockets(state, state.getWebSockets());
  }
  if (userIds.size > MAX_USERS_FOR_TAG_LOOKUP_ONLY) {
    const webSockets = state.getWebSockets();
    if (userIds.size > webSockets.length * FULL_LISTING_AUDIENCE_SHARE) {
      return listSockets(state, webSockets).filter(
        (entry) => entry.identity !== null && userIds.has(entry.identity.userId),
      );
    }
  }
  const webSockets = new Set<WebSocket>();
  for (const userId of userIds) {
    for (const webSocket of state.getWebSockets(userSocketTag(userId))) {
      webSockets.add(webSocket);
    }
  }
  return listSockets(state, [...webSockets]);
}

/**
 * Runs one publisher's `prepare` over the sockets of its audience inside one
 * SQLite `transactionSync` (see `planDeliveries`), then sends the resulting
 * frames and revocation closes. A revoked socket's User who has no socket left
 * is announced offline to the whole Workspace, as Presence is Workspace-wide.
 * The announcement is remembered for Members whose first socket is on its way.
 */
function deliverToAudience(
  state: DurableObjectState,
  audience: Audience,
  prepare: (ctx: DeliveryContext<SqlStorage>) => PayloadBuilder,
): void {
  recentChangesOf(state).record(audience);
  const plan = state.storage.transactionSync(() => {
    const access: ConversationAccessCache = new Map();
    const sockets = listAudienceSockets(state, audience, access);
    return sockets.length === 0
      ? null
      : planDeliveries(state.storage.sql, sockets, prepare, Date.now(), access);
  });
  if (plan === null) {
    return;
  }
  sendDeliveries(plan);
  if (plan.revokedUserIds.size > 0) {
    publishPresenceOnDisconnect(state, plan.revokedUserIds);
  }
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
  const { pathname, searchParams } = new URL(request.url);
  if (pathname !== "/ws") {
    return { response: errorResponse(404, "not_found", "Not found"), stateChanged: false };
  }

  const rejection = validateRealtimeUpgradeRequest(request, env);
  if (rejection !== null) {
    return { response: rejection, stateChanged: false };
  }

  const sessionToken = readSessionToken(request, { secure: resolveCookieSecure(env) });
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
        device: readSessionDevice(request),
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
    [
      ...buildSocketTags({
        userId: session.identity.user.id,
        sessionId: session.sessionId,
      }),
      ...(searchParams.get(PRESENCE_QUERY_PARAM) === PRESENCE_CHANGES
        ? [PRESENCE_CHANGES_SOCKET_TAG]
        : []),
    ],
  );
  // Checked with the socket already accepted and nothing awaited in between, so
  // each change is either found here or announced on the socket.
  const mark = searchParams.get(OPENED_QUERY_PARAM);
  const userId = session.identity.user.id;
  if (
    mark !== null &&
    recentChangesOf(state).mayHaveChanged(
      mark,
      userId,
      (conversationId) =>
        checkConversationAccess(state.storage.sql, conversationId, userId).status === "allowed",
    )
  ) {
    pair[1].send(JSON.stringify(buildOpeningOutdatedEvent()));
  }
  publishPresenceOnConnect(state, pair[1], userId);
  const headers = session.rolled
    ? {
        "set-cookie": buildSessionCookie(
          { token: sessionToken, createdAt: session.sessionCreatedAt },
          { secure: resolveCookieSecure(env) },
        ),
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
  const sessionSockets = listSockets(state, state.getWebSockets(sessionSocketTag(sessionId)));
  for (const { webSocket, identity } of sessionSockets) {
    if (identity?.sessionId === sessionId) {
      notifiedDisconnectedSockets.add(webSocket);
      affectedUserIds.add(identity.userId);
      revokeSocket(webSocket, reason);
    }
  }
  if (affectedUserIds.size > 0) {
    publishPresenceOnDisconnect(state, affectedUserIds);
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
  let closedAny = false;
  const userSockets = listSockets(state, state.getWebSockets(userSocketTag(userId)));
  for (const { webSocket, identity } of userSockets) {
    if (identity?.userId !== userId) {
      continue;
    }
    if (options.exceptSessionId !== undefined && identity.sessionId === options.exceptSessionId) {
      continue;
    }
    notifiedDisconnectedSockets.add(webSocket);
    closedAny = true;
    if (
      options.rotatedSessionId !== undefined &&
      identity.sessionId === options.rotatedSessionId
    ) {
      closeSocket(webSocket, SESSION_ROTATED_CLOSE_CODE, SESSION_ROTATED_CLOSE_REASON);
      continue;
    }
    revokeSocket(webSocket, reason);
  }
  if (closedAny) {
    publishPresenceOnDisconnect(state, [userId]);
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

  // A new DM's participants are its members, so the Conversation audience
  // already holds every `createdConversationUserIds` entry.
  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => {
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

  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => {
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

  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => {
    const recipients = ctx.usersWithAccess(conversationId);
    const views = readMessageViews(ctx.sql, message.id, recipients);
    const nonAuthorRecipients = recipients.filter(
      (userId) => userId !== authorId || authorSelfMentioned,
    );
    const removedMentionRecipients = recipients.filter((userId) => removedMentions.has(userId));
    const deletedJson = memoizeJson((viewerMessage: Message) =>
      buildMessageDeletedEvent(viewerMessage, rootThread),
    );
    const leadingFrames = (userId: string): string[] => {
      const payloads: string[] = [];
      if (views !== null) {
        payloads.push(deletedJson(views.forViewer(userId)));
      }
      if (pinUpdatedPayload !== null) {
        payloads.push(pinUpdatedPayload);
      }
      return payloads;
    };

    if (rootMessageId === null) {
      const readStates = readConversationReadStates(ctx.sql, conversationId, nonAuthorRecipients);
      const threadStates = readThreadReadStates(
        ctx.sql,
        conversationId,
        message.id,
        removedMentionRecipients,
      );
      return (userId) => {
        if (!ctx.hasConversationAccess(conversationId, userId)) {
          return [];
        }
        const payloads = leadingFrames(userId);
        const readState = readStates.get(userId);
        if (readState !== undefined) {
          payloads.push(JSON.stringify(buildConversationReadStateUpdatedEvent(readState)));
        }
        const threadState = threadStates.get(userId);
        if (threadState !== undefined) {
          payloads.push(JSON.stringify(buildThreadReadStateUpdatedEvent(threadState)));
        }
        return payloads;
      };
    }

    const readStates = readConversationReadStates(ctx.sql, conversationId, removedMentionRecipients);
    const threadStates = readThreadReadStates(
      ctx.sql,
      conversationId,
      rootMessageId,
      nonAuthorRecipients,
    );
    return (userId) => {
      if (!ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const payloads = leadingFrames(userId);
      const threadState = threadStates.get(userId);
      if (threadState !== undefined && (threadState.participant || removedMentions.has(userId))) {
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

  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => {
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
export function publishMessageRefreshed(
  state: DurableObjectState,
  type: MessageRefreshedType,
  conversationId: string,
  messageId: string,
): void {
  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => {
    const views = readMessageViews(ctx.sql, messageId, ctx.usersWithAccess(conversationId));
    const refreshedJson = memoizeJson((viewerMessage: Message) =>
      buildMessageRefreshedEvent(type, viewerMessage),
    );
    return (userId) => {
      if (views === null || !ctx.hasConversationAccess(conversationId, userId)) {
        return [];
      }
      const message = views.forViewer(userId);
      if (message.deletedAt !== null || message.conversationId !== conversationId) {
        return [];
      }
      return [refreshedJson(message)];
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
    deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => (userId) => {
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
  deliverToAudience(state, { kind: "users", userIds: [...affected] }, (ctx) => (userId) => {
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
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/**
 * Publishes one email-free `user.updated` event, with the Custom status that
 * counts now, to every active Workspace WebSocket connection (including all tabs of the acting User and all active
 * teammates). `deliverToAudience` re-validates each socket's active session and
 * Membership inside one snapshot transaction so deactivated Users and revoked
 * sessions never receive the event.
 */
export function publishUserUpdated(
  state: DurableObjectState,
  user: MemberDirectoryEntry,
): void {
  deliverToAudience(state, { kind: "workspace" }, ({ sql }) => {
    const customStatus = readCustomStatus(sql, user.id, Date.now());
    const payload = JSON.stringify(buildUserUpdatedEvent(user, customStatus));
    return () => [payload];
  });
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
  deliverToAudience(
    state,
    { kind: "conversation", conversationId: pinPayload.conversationId },
    (ctx) => (userId) =>
      ctx.hasConversationAccess(pinPayload.conversationId, userId) ? [payload] : [],
  );
}

/**
 * Publishes `channel-members.updated` to the Channel's current members only
 * (ADR-0003). Someone who just left or was removed is no longer one of them.
 */
export function publishChannelMembersUpdated(state: DurableObjectState, channelId: string): void {
  const payload = JSON.stringify(buildChannelMembersUpdatedEvent(channelId));
  deliverToAudience(
    state,
    { kind: "conversation", conversationId: channelId },
    (ctx) => (userId) => (ctx.hasConversationAccess(channelId, userId) ? [payload] : []),
  );
}

/**
 * Publishes a Channel content change to every authorized active socket of its
 * Channel (strictly enforcing ADR-0003).
 */
export function publishChannelContentEvent(
  state: DurableObjectState,
  event: ChannelContentEvent,
): void {
  const { conversationId } = event.payload;
  const payload = JSON.stringify(event);
  deliverToAudience(state, { kind: "conversation", conversationId }, (ctx) => (userId) =>
    ctx.hasConversationAccess(conversationId, userId) ? [payload] : [],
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
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/** Publishes `favorite.updated` strictly to every active socket of the Member whose Favorite it is. */
export function publishFavoriteUpdated(
  state: DurableObjectState,
  userId: string,
  favorite: FavoriteUpdatedPayload,
): void {
  const payload = JSON.stringify(buildFavoriteUpdatedEvent(favorite));
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/** Publishes `alert-settings.updated` strictly to every active socket of the Member they belong to. */
export function publishAlertSettingsUpdated(
  state: DurableObjectState,
  userId: string,
  alertSettings: AlertSettings,
): void {
  const payload = JSON.stringify(buildAlertSettingsUpdatedEvent(alertSettings));
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/** Tells everyone in the Workspace about an added or removed Custom emoji. */
export function publishCustomEmojiEvent(state: DurableObjectState, event: CustomEmojiEvent): void {
  const payload = JSON.stringify(event);
  deliverToAudience(state, { kind: "workspace" }, () => () => [payload]);
}

/** Publishes `scheduled-messages.updated` strictly to every active socket of the Member they belong to. */
export function publishScheduledMessagesUpdated(
  state: DurableObjectState,
  userId: string,
  { waiting, failed }: ScheduledMessageCounts,
): void {
  const event: ScheduledMessagesUpdatedEvent = {
    type: "scheduled-messages.updated",
    payload: { waiting, failed },
  };
  const payload = JSON.stringify(event);
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/** Publishes `later.updated` strictly to every active socket of the Member whose list changed. */
export function publishLaterUpdated(
  state: DurableObjectState,
  userId: string,
  change: LaterUpdatedPayload,
): void {
  const payload = JSON.stringify(buildLaterUpdatedEvent(change));
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/**
 * Publishes `admin-reset.updated` strictly to every active socket of the
 * Member the reset link is for, and to no other Member, Admins included.
 */
export function publishAdminResetUpdated(
  state: DurableObjectState,
  userId: string,
  reset: AdminResetNotice | null,
): void {
  const payload = JSON.stringify(buildAdminResetUpdatedEvent(reset));
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}

/** Publishes `two-factor.updated` strictly to every active socket of one Member. */
export function publishTwoFactorUpdated(state: DurableObjectState, userId: string): void {
  const payload = JSON.stringify(buildTwoFactorUpdatedEvent());
  deliverToAudience(state, { kind: "users", userIds: [userId] }, () => (candidateUserId) =>
    candidateUserId === userId ? [payload] : [],
  );
}
