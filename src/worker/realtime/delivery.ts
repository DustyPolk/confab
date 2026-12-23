/**
 * Runtime-independent realtime socket partitioning, audience resolution, and
 * delivery planning for publishes (`planDeliveries`) and Presence
 * (`planPresence`).
 *
 * Uses `DomainSqlStorage` and generic socket handles so it runs both inside
 * the Cloudflare Durable Object (`hub.ts`) and in fast Node unit tests.
 */
import {
  REALTIME_CLOSE_REASONS,
  buildPresenceChangedEvent,
  buildPresenceSnapshotEvent,
  buildPresenceUpdatedEvent,
  type PresenceStatus,
  type RealtimeRevocationReason,
} from "../../shared/realtime";
import { checkSessionUsabilities, checkSessionUsability, type SessionUsability } from "../domain/auth";
import { readConversationMembers } from "../domain/conversation-access";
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

/** Presence news that has not been announced yet. */
export interface PendingPresence<TSocket> {
  /** Sockets that still need their first `presence.snapshot`. */
  readonly newSockets: Set<TSocket>;
  /** What the open tabs were last told about each Member whose Presence may have changed. */
  readonly announced: Map<string, PresenceStatus>;
}

/**
 * Plans one Presence announcement over every open socket: a `presence.snapshot`
 * for each new socket, and the transitions since the last announcement for the
 * others. A Member who is back to what was last announced causes no frame. A
 * socket that fails the session check is revoked, and its Member announced
 * offline when no socket is left.
 */
export function planPresence<TSocket>(
  sql: DomainSqlStorage,
  sockets: readonly SocketCandidate<TSocket>[],
  pending: PendingPresence<TSocket>,
  takesChanges: (webSocket: TSocket) => boolean,
  nowMs: number,
): DeliveryPlan<TSocket> {
  const { authorized, revocations, onlineUserIds, revokedUserIds } = partitionAuthorizedSockets(
    sql,
    sockets,
    nowMs,
  );
  const announced = new Map(pending.announced);
  for (const userId of revokedUserIds) {
    if (!announced.has(userId)) {
      announced.set(userId, "online");
    }
  }
  const online: string[] = [];
  const offline: string[] = [];
  for (const [userId, before] of announced) {
    const now = onlineUserIds.has(userId) ? "online" : "offline";
    if (now !== before) {
      (now === "online" ? online : offline).push(userId);
    }
  }
  online.sort();
  offline.sort();

  const single = [
    ...online.map((userId) => JSON.stringify(buildPresenceUpdatedEvent(userId, "online"))),
    ...offline.map((userId) => JSON.stringify(buildPresenceUpdatedEvent(userId, "offline"))),
  ];
  const together =
    single.length > 1 ? [JSON.stringify(buildPresenceChangedEvent({ online, offline }))] : single;
  const snapshot =
    pending.newSockets.size > 0
      ? JSON.stringify(buildPresenceSnapshotEvent([...onlineUserIds]))
      : null;

  const deliveries: SocketDelivery<TSocket>[] = [];
  for (const { webSocket } of authorized) {
    if (snapshot !== null && pending.newSockets.has(webSocket)) {
      deliveries.push({ webSocket, payload: snapshot });
      continue;
    }
    for (const payload of single.length > 1 && takesChanges(webSocket) ? together : single) {
      deliveries.push({ webSocket, payload });
    }
  }
  return { deliveries, revocations };
}

export interface DeliveryPlan<TSocket> {
  deliveries: SocketDelivery<TSocket>[];
  revocations: SocketRevocation<TSocket>[];
}

/**
 * The Users a publish can reach, before authorization. The hub looks up only
 * these Users' sockets (`user:<id>` tags), so authorization cost follows the
 * audience instead of every connected socket. Each publisher's payload
 * builder still decides who receives what; an audience only bounds which
 * sockets are checked.
 */
export type Audience =
  /** Every connected socket: `user.updated`. */
  | { readonly kind: "workspace" }
  /** These Users' sockets: read markers, notification preferences, named affected Members. */
  | { readonly kind: "users"; readonly userIds: readonly string[] }
  /**
   * Every User attached to the Conversation, whatever their Membership status,
   * so a deactivated member's open socket is still revoked.
   */
  | { readonly kind: "conversation"; readonly conversationId: string };

/** Conversation access read once per Conversation within one publish. */
export type ConversationAccessCache = Map<string, ReadonlySet<string>>;

/**
 * The Users whose sockets a publish authorizes, or null for every socket. A
 * Conversation audience also records that Conversation's access in `access`,
 * from the same read.
 */
export function audienceUserIds(
  sql: DomainSqlStorage,
  audience: Audience,
  access: ConversationAccessCache,
): ReadonlySet<string> | null {
  switch (audience.kind) {
    case "workspace":
      return null;
    case "users":
      return new Set(audience.userIds);
    case "conversation": {
      const members = readConversationMembers(sql, audience.conversationId);
      access.set(audience.conversationId, members.withAccess);
      return new Set(members.all);
    }
    default: {
      const _exhaustive: never = audience;
      return _exhaustive;
    }
  }
}

/** A plan plus the Users who lost a socket to revocation during it. */
export interface PublishPlan<TSocket> extends DeliveryPlan<TSocket> {
  /**
   * Users with a revoked socket. The hub tells the whole Workspace that any of
   * them with no socket left went offline, because Presence is Workspace-wide
   * while the plan covered only its audience.
   */
  revokedUserIds: ReadonlySet<string>;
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
 * runs it inside one SQLite `transactionSync` over the sockets of the
 * publish's audience. Reads session/Membership revocation for those sockets
 * and Conversation access in batches, then calls `prepare` once with every
 * authorized User so the publisher can read shared state in batched queries
 * before building each User's frames. Frames are memoized per `userId` so
 * multiple tabs of the same User share one frame set.
 */
export function planDeliveries<TSocket, TSql extends DomainSqlStorage>(
  sql: TSql,
  sockets: readonly SocketCandidate<TSocket>[],
  prepare: (ctx: DeliveryContext<TSql>) => PayloadBuilder,
  nowMs: number,
  accessByConversation: ConversationAccessCache = new Map(),
): PublishPlan<TSocket> {
  const { authorized, revocations, revokedUserIds } = partitionAuthorizedSockets(sql, sockets, nowMs);
  const deliveries: SocketDelivery<TSocket>[] = [];
  const payloadsByUser = new Map<string, readonly string[]>();
  const userIds = [...new Set(authorized.map((entry) => entry.identity.userId))];

  const accessFor = (conversationId: string): ReadonlySet<string> => {
    let access = accessByConversation.get(conversationId);
    if (access === undefined) {
      access = readConversationMembers(sql, conversationId).withAccess;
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

  return { deliveries, revocations, revokedUserIds };
}
