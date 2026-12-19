/**
 * Runtime-independent realtime socket partitioning and Presence offline
 * delivery helpers shared across `publishPresenceOnConnect`,
 * `broadcastPresenceOfflineIfLastSocket`, and `deliverToSockets`.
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
