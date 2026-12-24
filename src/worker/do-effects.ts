/**
 * Workspace Durable Object transaction-and-effect runner and maintenance alarm
 * scheduler.
 *
 * Every Workspace DO RPC executes its SQLite work synchronously inside one
 * transaction and declares its post-commit side effects through a single
 * typed descriptor. Effects are dispatched strictly after commit in one
 * deterministic order:
 *
 *   1. `closeSockets` (synchronous WebSocket revocation/closure)
 *   2. `publishRealtime` (synchronous Realtime Hub fanout)
 *   3. `log` (synchronous structured audit log)
 *   4. `maintenance` (awaited `"run_maintenance"` or `"ensure_alarm"`)
 *
 * Running synchronous socket closures and realtime fanout before any `await`
 * ensures revoked sockets never receive events from the commit or interleaved
 * requests, and realtime frames are emitted in strict commit order.
 *
 * Kept free of Cloudflare Workers global types so the runner and alarm logic
 * are directly unit-testable in Node Vitest.
 */
import { attachmentMaintenanceAt } from "../shared/attachments";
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
} from "../shared/api";
import type {
  ChannelContentEvent,
  CustomEmojiEvent,
  PinUpdatedPayload,
  RealtimeRevocationReason,
  FavoriteUpdatedPayload,
  LaterUpdatedPayload,
} from "../shared/realtime";

export type SocketCloseEffect =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly reason?: RealtimeRevocationReason;
    }
  | {
      readonly kind: "user";
      readonly userId: string;
      readonly exceptSessionId?: string;
      readonly rotatedSessionId?: string;
      readonly reason?: RealtimeRevocationReason;
    };

export type RealtimePublishEffect =
  | {
      readonly kind: "message.created";
      readonly input: {
        readonly message: Message;
        readonly createdConversationUserIds?: readonly string[];
      };
    }
  | {
      readonly kind: "message.edited";
      readonly input: {
        readonly message: Message;
        readonly rootThread: ThreadSummary | null;
        readonly mentionChanges: {
          readonly addedUserIds: readonly string[];
          readonly removedUserIds: readonly string[];
        };
      };
    }
  | {
      readonly kind: "message.deleted";
      readonly input: {
        readonly message: Message;
        readonly rootThread: ThreadSummary | null;
        readonly removedMentionUserIds: readonly string[];
        readonly unpinnedPinCount?: number | null;
      };
    }
  | {
      readonly kind: "reply.created";
      readonly input: {
        readonly message: Message;
        readonly rootThread: ThreadSummary;
      };
    }
  | {
      readonly kind: "reaction.updated" | "link-preview.updated" | "poll.updated";
      readonly conversationId: string;
      readonly messageId: string;
    }
  | {
      readonly kind: "conversation.updated";
      readonly conversationId: string;
      /**
       * When provided, delivers `conversation.updated` (or removal) only to
       * these Users; when omitted, broadcasts to all currently authorized
       * members of `conversationId`.
       */
      readonly affectedUserIds?: readonly string[];
    }
  | {
      readonly kind: "read-state.updated";
      readonly userId: string;
      readonly readState: {
        readonly conversationReadState: ConversationReadState | null;
        readonly threadReadState: ThreadReadState | null;
      };
    }
  | {
      readonly kind: "user.updated";
      readonly user: MemberDirectoryEntry;
    }
  | {
      readonly kind: "pin.updated";
      readonly payload: PinUpdatedPayload;
    }
  | {
      readonly kind: "channel-members.updated";
      readonly channelId: string;
    }
  | {
      readonly kind: "channel-content.updated";
      readonly event: ChannelContentEvent;
    }
  | {
      readonly kind: "favorite.updated";
      readonly userId: string;
      readonly favorite: FavoriteUpdatedPayload;
    }
  | {
      readonly kind: "notification-preference.updated";
      readonly userId: string;
      readonly conversationId: string;
      readonly level: NotificationPreferenceLevel;
    }
  | {
      readonly kind: "later.updated";
      readonly userId: string;
      readonly change: LaterUpdatedPayload;
    }
  | {
      readonly kind: "scheduled-messages.updated";
      readonly userId: string;
      readonly counts: ScheduledMessageCounts;
    }
  | {
      readonly kind: "alert-settings.updated";
      readonly userId: string;
      readonly alertSettings: AlertSettings;
    }
  | {
      readonly kind: "custom-emoji";
      readonly event: CustomEmojiEvent;
    }
  | {
      readonly kind: "admin-reset.updated";
      readonly userId: string;
      readonly reset: AdminResetNotice | null;
    }
  | {
      readonly kind: "two-factor.updated";
      readonly userId: string;
    };

export type AuditLogEffect = {
  readonly kind: "setup_completed";
  readonly workspaceId: string;
  readonly adminUserId: string;
};

export type MaintenanceEffect = "ensure_alarm" | "run_maintenance";

export interface WorkspacePostCommitEffects {
  readonly closeSockets?: readonly SocketCloseEffect[];
  readonly publishRealtime?: readonly RealtimePublishEffect[];
  readonly log?: AuditLogEffect;
  readonly maintenance?: MaintenanceEffect;
}

export interface WorkspaceEffectPorts<TSql> {
  readonly transactionSync: <T>(work: (sql: TSql) => T) => T;
  readonly now?: () => number;
  readonly closeSockets: (effect: SocketCloseEffect) => void;
  readonly publishRealtime: (effect: RealtimePublishEffect) => void;
  readonly log?: (effect: AuditLogEffect) => void;
  readonly runMaintenance: () => Promise<void>;
  readonly ensureAlarm: () => Promise<void>;
}

export interface WorkspaceTransactionRunner<TSql> {
  run<T>(
    transaction: (sql: TSql, nowMs: number) => T,
    selectEffects?: (result: T) => WorkspacePostCommitEffects | undefined,
  ): Promise<T>;
}

/** Structural subset of Durable Object alarm storage for direct unit testing. */
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface MaintenanceAlarmInput {
  readonly nowMs: number;
  readonly sweepSeconds: number;
  /** When work that does not wait for the cadence, such as the next search index rebuild unit, is due. */
  readonly dueWorkAt?: number | null;
  /**
   * When the next queued R2 delete comes due (its grace or retry delay ends),
   * or null with none queued. It runs when due, but never sooner than the
   * sweep cadence from now, so a backlog is worked off at the cadence.
   */
  readonly cleanupDueAt?: number | null;
  readonly hasCadenceWork: boolean;
  readonly nextSessionExpiryMs: number | null;
}

/**
 * Computes the next maintenance alarm timestamp in ms, or null when nothing
 * requires future cleanup. Due work runs when due, if that is sooner than
 * anything else. Queued R2 deletes run once their grace ends. Cadence work
 * (pending Attachments/Avatars, prunable sessions, or rate-limit buckets) runs on the configured
 * sweep cadence; otherwise, active sessions schedule a wake-up at their
 * earliest expiry (never sooner than the configured sweep cadence).
 */
export function computeNextMaintenanceAlarmAt(input: MaintenanceAlarmInput): number | null {
  const cleanupAt =
    input.cleanupDueAt === undefined || input.cleanupDueAt === null
      ? null
      : Math.max(input.cleanupDueAt, attachmentMaintenanceAt(input.nowMs, input.sweepSeconds));
  const candidates = [computeNextCadenceAlarmAt(input), input.dueWorkAt ?? null, cleanupAt].filter(
    (at): at is number => at !== null,
  );
  return candidates.length === 0 ? null : Math.min(...candidates);
}

function computeNextCadenceAlarmAt(input: MaintenanceAlarmInput): number | null {
  const cadenceAt = attachmentMaintenanceAt(input.nowMs, input.sweepSeconds);
  if (input.hasCadenceWork) {
    return cadenceAt;
  }
  if (input.nextSessionExpiryMs === null) {
    return null;
  }
  return Math.max(cadenceAt, input.nextSessionExpiryMs);
}

/**
 * Ensures an alarm is scheduled at or before `nextAt`. Never pushes an earlier
 * existing alarm later. Returns true when `setAlarm` was invoked.
 */
export async function ensureScheduledAlarm(
  storage: AlarmStorage,
  nextAt: number | null,
): Promise<boolean> {
  if (nextAt === null) {
    return false;
  }
  const existing = await storage.getAlarm();
  if (existing === null || existing > nextAt) {
    await storage.setAlarm(nextAt);
    return true;
  }
  return false;
}

/**
 * Creates a Workspace DO transaction-and-effect runner bound to the provided
 * synchronous SQLite transaction primitive and post-commit effect ports.
 */
export function createWorkspaceTransactionRunner<TSql>(
  ports: WorkspaceEffectPorts<TSql>,
): WorkspaceTransactionRunner<TSql> {
  const now = ports.now ?? (() => Date.now());

  return {
    async run<T>(
      transaction: (sql: TSql, nowMs: number) => T,
      selectEffects?: (result: T) => WorkspacePostCommitEffects | undefined,
    ): Promise<T> {
      const result = ports.transactionSync((sql) => transaction(sql, now()));
      const effects = selectEffects?.(result);
      if (effects === undefined) {
        return result;
      }

      if (effects.closeSockets !== undefined) {
        for (const closeEffect of effects.closeSockets) {
          ports.closeSockets(closeEffect);
        }
      }

      if (effects.publishRealtime !== undefined) {
        for (const publishEffect of effects.publishRealtime) {
          ports.publishRealtime(publishEffect);
        }
      }

      if (effects.log !== undefined) {
        ports.log?.(effects.log);
      }

      switch (effects.maintenance) {
        case "run_maintenance":
          await ports.runMaintenance();
          break;
        case "ensure_alarm":
          await ports.ensureAlarm();
          break;
        case undefined:
          break;
        default: {
          const _exhaustive: never = effects.maintenance;
          return _exhaustive;
        }
      }

      return result;
    },
  };
}
