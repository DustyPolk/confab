/**
 * Runtime-independent realtime socket partitioning and Presence offline
 * delivery helpers shared across `publishPresenceOnConnect`,
 * `broadcastPresenceOfflineIfLastSocket`, and `planDeliveries`.
 *
 * Uses `DomainSqlStorage` and generic socket handles so it runs both inside
 * the Cloudflare Durable Object (`hub.ts`) and in fast Node unit tests.
 */
import {
  REALTIME_CLOSE_REASONS,
  buildPresenceUpdatedEvent,
  type RealtimeRevocationReason,
} from "../../shared/realtime";
import { checkSessionUsabilities, checkSessionUsability, type SessionUsability } from "../domain/auth";
import { listConversationAccessUserIds } from "../domain/conversation-access";
import type { DomainSqlStorage } from "../domain/sql-storage";

export interface SocketIdentity {
  readonly userId: string;
  readonly sessionId: string;
}

export interface SocketCandidate<TSocket> {
  readonly webSocket: TSocket;
  /** Null when the socket's tags are missing or malformed; such sockets are never authorized. */
  readonly identity: SocketIdentity | null;
}

export interface AuthorizedSocket<TSocket> {
  readonly webSocket: TSocket;
  readonly identity: SocketIdentity;
}

export interface SocketRevocation<TSocket> {
  readonly webSocket: TSocket;
  readonly reason: RealtimeRevocationReason;
}

export interface SocketDelivery<TSocket> {
  readonly webSocket: TSocket;
  readonly payload: string;
}

export interface PartitionedSockets<TSocket> {
  readonly authorized: AuthorizedSocket<TSocket>[];
  readonly revocations: SocketRevocation<TSocket>[];
  readonly onlineUserIds: Set<string>;
  readonly revokedUserIds: Set<string>;
}

/**
 * Classifies a socket's User/session against current SQLite state; returns
 * `null` when the socket may still receive events.
 */
export function socketRevocationReason(
  sql: DomainSqlStorage,
  identity: SocketIdentity,
  nowMs: number,
): RealtimeRevocationReason | null {
  return revocationReasonFor(checkSessionUsability(sql, identity.sessionId, identity.userId, nowMs));
}

function revocationReasonFor(usability: SessionUsability): RealtimeRevocationReason | null {
  if (usability === "active") {
    return null;
  }
  return usability === "membership_deactivated"
    ? REALTIME_CLOSE_REASONS.membershipDeactivated
    : REALTIME_CLOSE_REASONS.sessionRevoked;
}

/**
 * Classifies candidate sockets in a single SQLite snapshot pass, reading
 * session/Membership state once per distinct `(sessionId, userId)` in batches. Returns authorized
 * sockets, revocations to close, active online User IDs, and User IDs that had
 * at least one socket revoked during the scan.
 */
export function partitionAuthorizedSockets<TSocket>(
  sql: DomainSqlStorage,
  sockets: readonly SocketCandidate<TSocket>[],
  nowMs: number,
): PartitionedSockets<TSocket> {
  const authorized: AuthorizedSocket<TSocket>[] = [];
  const revocations: SocketRevocation<TSocket>[] = [];
  const onlineUserIds = new Set<string>();
  const revokedUserIds = new Set<string>();
  const sessionKey = (identity: SocketIdentity) => `${identity.sessionId}\0${identity.userId}`;
  const distinctIdentities = new Map<string, SocketIdentity>();
  for (const { identity } of sockets) {
    if (identity !== null) {
      distinctIdentities.set(sessionKey(identity), identity);
    }
  }
  const identities = [...distinctIdentities.values()];
  const usabilities = checkSessionUsabilities(sql, identities, nowMs);
  const revocationBySessionUser = new Map<string, RealtimeRevocationReason | null>();
  identities.forEach((identity, index) => {
    revocationBySessionUser.set(sessionKey(identity), revocationReasonFor(usabilities[index]!));
  });

  for (const { webSocket, identity } of sockets) {
    if (identity === null) {
      revocations.push({ webSocket, reason: REALTIME_CLOSE_REASONS.sessionRevoked });
      continue;
    }
    const revocation = revocationBySessionUser.get(sessionKey(identity)) ?? null;
    if (revocation !== null) {
      revocations.push({ webSocket, reason: revocation });
      revokedUserIds.add(identity.userId);
      continue;
    }
    authorized.push({ webSocket, identity });
    onlineUserIds.add(identity.userId);
  }

  return { authorized, revocations, onlineUserIds, revokedUserIds };
}

/**
 * Appends `presence.updated` (`"offline"`) frames to `deliveries` for every
 * candidate User ID not present in `onlineUserIds` (sorted deterministically),
 * targeting each socket in `targetSockets`.
 */
export function appendOfflinePresenceDeliveries<TSocket>(
  deliveries: SocketDelivery<TSocket>[],
  targetSockets: readonly TSocket[],
  candidateUserIds: Iterable<string>,
  onlineUserIds: ReadonlySet<string>,
): void {
  if (targetSockets.length === 0) {
    return;
  }
  const offlineUserIds = [...new Set(candidateUserIds)]
    .filter((candidateId) => !onlineUserIds.has(candidateId))
    .sort();
  for (const offlineUserId of offlineUserIds) {
    const offlinePayload = JSON.stringify(buildPresenceUpdatedEvent(offlineUserId, "offline"));
    for (const webSocket of targetSockets) {
      deliveries.push({ webSocket, payload: offlinePayload });
    }
  }
}

export interface DeliveryPlan<TSocket> {
  deliveries: SocketDelivery<TSocket>[];
  revocations: SocketRevocation<TSocket>[];
}

export interface DeliveryContext<TSql extends DomainSqlStorage = DomainSqlStorage> {
  readonly sql: TSql;
  /** Conversation access for this pass, read once per Conversation. */
  hasConversationAccess(conversationId: string, userId: string): boolean;
  /** The authorized Users with access to `conversationId`, in socket order. */
  usersWithAccess(conversationId: string): string[];
}

/** Builds one User's serialized frames, in delivery order. */
export type PayloadBuilder = (userId: string) => readonly string[];

/**
 * Serializes each distinct event source once: `readMessageViews` shares one
 * Message object between viewers whose views match, so most Users reuse the
 * same frame.
 */
export function memoizeJson<T extends object>(buildEvent: (value: T) => unknown): (value: T) => string {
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

/**
 * Single-pass delivery planner shared by every Realtime Hub publisher; the hub
 * runs it inside one SQLite `transactionSync`. Scans the sockets once, reads
 * session/Membership revocation and Conversation access for every connected
 * User in batches, then calls `prepare` once with every authorized User so the
 * publisher can read shared state in batched queries before building each
 * User's frames. Frames are memoized per `userId` so multiple tabs of the same
 * User share one frame set. Passively revoked sockets whose User has no
 * remaining active socket also emit `presence.updated` (`"offline"`).
 */
export function planDeliveries<TSocket, TSql extends DomainSqlStorage>(
  sql: TSql,
  sockets: readonly SocketCandidate<TSocket>[],
  prepare: (ctx: DeliveryContext<TSql>) => PayloadBuilder,
  nowMs: number,
): DeliveryPlan<TSocket> {
  const { authorized, revocations, onlineUserIds, revokedUserIds } = partitionAuthorizedSockets(
    sql,
    sockets,
    nowMs,
  );
  const deliveries: SocketDelivery<TSocket>[] = [];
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
  const buildPayloads = prepare({
    sql,
    hasConversationAccess: (conversationId, userId) => accessFor(conversationId).has(userId),
    usersWithAccess: (conversationId) => {
      const access = accessFor(conversationId);
      return userIds.filter((userId) => access.has(userId));
    },
  });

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
}
