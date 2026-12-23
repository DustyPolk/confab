/**
 * Per-device browser alerts (desktop Notifications + synthesized Web Audio
 * two-tone chime), live document title badge formatting, and favicon unread
 * indicator behind a thin, testable adapter seam.
 *
 * Uses zero external media requests and zero inline `data:` image URLs so the
 * strict SPA Content-Security-Policy (`img-src 'self' blob: data:`) stays untouched.
 */
import type { ConversationSummary, Message } from "../shared/api";
import { isMentionedIn } from "../shared/mentions";
import { buildMessageTargetPath, formatMessageAlert, messageAlertTag } from "../shared/message-alert";
import { formatUnreadBadgeCount } from "../shared/read-state";
import type { PushPayload } from "../shared/push";
import type { MessageCreatedPayload, RealtimeEvent } from "../shared/realtime";

export const NOTIFICATION_SETTINGS_STORAGE_KEY = "confab:notification-settings";
export const DEFAULT_FAVICON_HREF = "/favicon.svg";
export const UNREAD_FAVICON_HREF = "/favicon-unread.svg";

const MAX_PENDING_REPLIES = 50;

export type BrowserNotificationPermission = "default" | "granted" | "denied" | "unsupported";

export interface DeviceNotificationSettings {
  readonly desktopEnabled: boolean;
  readonly soundEnabled: boolean;
}

export const DEFAULT_DEVICE_NOTIFICATION_SETTINGS: DeviceNotificationSettings = {
  desktopEnabled: false,
  soundEnabled: false,
};

export interface DesktopNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly targetPath: string;
  readonly onClick: () => void;
}

/**
 * Thin environment seam wrapping browser `Notification`, Web Audio chime
 * playback, window focus, visibility, and `localStorage`. Unit tests inject an
 * in-memory spy implementation of this interface.
 */
export interface BrowserAlertAdapter {
  getPermission(): BrowserNotificationPermission;
  requestPermission(): Promise<BrowserNotificationPermission>;
  showNotification(payload: DesktopNotificationPayload): void;
  playChime(): void;
  focusWindow(): void;
  isDocumentHidden(): boolean;
  readStorage(key: string): string | null;
  writeStorage(key: string, value: string): void;
}

/** Prefixes alert-eligible unread count onto the browser tab title when > 0. */
export function formatDocumentTitle(baseTitle: string, alertUnreadCount: number): string {
  if (!Number.isFinite(alertUnreadCount) || alertUnreadCount <= 0) {
    return baseTitle;
  }
  return `(${formatUnreadBadgeCount(alertUnreadCount)}) ${baseTitle}`;
}

/** Reads per-device desktop/sound notification toggles from storage safely. */
export function loadDeviceNotificationSettings(
  adapter: Pick<BrowserAlertAdapter, "readStorage">,
): DeviceNotificationSettings {
  const raw = adapter.readStorage(NOTIFICATION_SETTINGS_STORAGE_KEY);
  if (raw === null) {
    return { ...DEFAULT_DEVICE_NOTIFICATION_SETTINGS };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_DEVICE_NOTIFICATION_SETTINGS };
    }
    const record = parsed as Record<string, unknown>;
    return {
      desktopEnabled: record.desktopEnabled === true,
      soundEnabled: record.soundEnabled === true,
    };
  } catch {
    return { ...DEFAULT_DEVICE_NOTIFICATION_SETTINGS };
  }
}

/** Persists per-device desktop/sound notification toggles to storage safely. */
export function saveDeviceNotificationSettings(
  adapter: Pick<BrowserAlertAdapter, "writeStorage">,
  settings: DeviceNotificationSettings,
): void {
  adapter.writeStorage(
    NOTIFICATION_SETTINGS_STORAGE_KEY,
    JSON.stringify({
      desktopEnabled: settings.desktopEnabled,
      soundEnabled: settings.soundEnabled,
    }),
  );
}

export interface BrowserAlertControllerOptions {
  adapter: BrowserAlertAdapter;
  getCurrentUserId: () => string;
  getActiveConversationId: () => string | null;
  getConversations: () => readonly ConversationSummary[] | null;
  /** Whether Quiet hours or a Pause hold alerts back at this moment. */
  areAlertsOff: () => boolean;
  onNavigate: (path: string) => void;
}

export interface BrowserAlertSnapshot {
  readonly settings: DeviceNotificationSettings;
  readonly permission: BrowserNotificationPermission;
}

export interface BrowserAlertController {
  subscribe(listener: () => void): () => void;
  getSnapshot(): BrowserAlertSnapshot;
  getSettings(): DeviceNotificationSettings;
  setSettings(next: DeviceNotificationSettings): void;
  getPermission(): BrowserNotificationPermission;
  requestPermission(): Promise<BrowserNotificationPermission>;
  playTestChime(): void;
  handleRealtimeEvent(event: RealtimeEvent): void;
}

/**
 * Evaluates incoming realtime events against per-Conversation Notification
 * preferences, authorship, direct Mentions / Thread participation, view
 * visibility, Quiet hours and a Pause, and per-device settings to fire desktop Notifications and chimes.
 */
export function createBrowserAlertController(
  options: BrowserAlertControllerOptions,
): BrowserAlertController {
  const {
    adapter,
    getCurrentUserId,
    getActiveConversationId,
    getConversations,
    areAlertsOff,
    onNavigate,
  } = options;

  let settings: DeviceNotificationSettings = loadDeviceNotificationSettings(adapter);
  let permission: BrowserNotificationPermission = adapter.getPermission();
  let snapshot: BrowserAlertSnapshot = { settings, permission };
  const listeners = new Set<() => void>();

  // Tracks Threads the current Member is known to participate in during this
  // session (root/reply authorship or server-pushed `threadReadState`).
  const knownParticipatedRoots = new Set<string>();
  // Buffers recent non-self Replies in `"mentions"` Conversations waiting for
  // the server's companion `read-state.updated` (`threadReadState.participant`)
  // frame that confirms Thread participation.
  const pendingReplies = new Map<string, MessageCreatedPayload>();

  function publish(): void {
    const nextPermission = adapter.getPermission();
    if (
      snapshot.settings.desktopEnabled === settings.desktopEnabled &&
      snapshot.settings.soundEnabled === settings.soundEnabled &&
      snapshot.permission === nextPermission
    ) {
      return;
    }
    permission = nextPermission;
    snapshot = { settings, permission };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function findConversation(conversationId: string): ConversationSummary | null {
    const list = getConversations();
    if (list === null) {
      return null;
    }
    return list.find((entry) => entry.id === conversationId) ?? null;
  }

  function rememberPendingReply(payload: MessageCreatedPayload): void {
    if (payload.rootMessageId === null) {
      return;
    }
    const key = `${payload.conversationId}\0${payload.rootMessageId}`;
    pendingReplies.delete(key);
    pendingReplies.set(key, payload);
    if (pendingReplies.size > MAX_PENDING_REPLIES) {
      const oldestKey = pendingReplies.keys().next().value;
      if (oldestKey !== undefined) {
        pendingReplies.delete(oldestKey);
      }
    }
  }

  function deliverAlert(conversation: ConversationSummary, message: Message): void {
    if (areAlertsOff()) {
      return;
    }
    const isHidden = adapter.isDocumentHidden();
    const activeConversationId = getActiveConversationId();
    if (!isHidden && activeConversationId === message.conversationId) {
      return;
    }

    alertDevice({
      ...formatMessageAlert(conversation, message),
      tag: messageAlertTag(message.id),
      path: buildMessageTargetPath(conversation, message),
    });
  }

  function alertDevice({ title, body, tag, path }: PushPayload): void {
    if (settings.soundEnabled) {
      adapter.playChime();
    }
    if (settings.desktopEnabled && adapter.getPermission() === "granted") {
      adapter.showNotification({
        title,
        body,
        tag,
        targetPath: path,
        onClick: () => {
          adapter.focusWindow();
          onNavigate(path);
        },
      });
    }
  }

  function handleMessageCreated(payload: MessageCreatedPayload): void {
    const { message } = payload;
    const currentUserId = getCurrentUserId();

    // Own Messages NEVER trigger alerts; they do establish Thread participation.
    if (message.author.id === currentUserId) {
      knownParticipatedRoots.add(message.rootMessageId ?? message.id);
      return;
    }

    const conversation = findConversation(message.conversationId);
    if (conversation === null) {
      return;
    }

    const level = conversation.notificationPreference;
    if (level === "muted") {
      return;
    }

    if (level === "all") {
      deliverAlert(conversation, message);
      return;
    }

    // level === "mentions"
    if (isMentionedIn(message, currentUserId)) {
      if (message.rootMessageId !== null) {
        knownParticipatedRoots.add(message.rootMessageId);
      }
      deliverAlert(conversation, message);
      return;
    }

    if (message.rootMessageId !== null) {
      if (knownParticipatedRoots.has(message.rootMessageId)) {
        deliverAlert(conversation, message);
      } else {
        rememberPendingReply(payload);
      }
    }
  }

  function handleRealtimeEvent(event: RealtimeEvent): void {
    if (event.type === "message.created") {
      handleMessageCreated(event.payload);
      return;
    }
    // The Member picked the time of a Reminder, so what is on screen, muted, or held back doesn't matter.
    if (event.type === "later.updated" && event.payload.alert !== null) {
      alertDevice(event.payload.alert);
      return;
    }
    if (event.type === "read-state.updated") {
      const threadState = event.payload.threadReadState;
      if (threadState === null) {
        return;
      }
      const pendingKey = `${threadState.conversationId}\0${threadState.rootMessageId}`;
      if (!threadState.participant) {
        knownParticipatedRoots.delete(threadState.rootMessageId);
        pendingReplies.delete(pendingKey);
        return;
      }
      knownParticipatedRoots.add(threadState.rootMessageId);
      const pending = pendingReplies.get(pendingKey);
      if (pending === undefined) {
        return;
      }
      pendingReplies.delete(pendingKey);
      if (
        threadState.unreadReplyCount > 0 &&
        pending.sequence <= threadState.latestSequence
      ) {
        const conversation = findConversation(pending.conversationId);
        if (conversation !== null && conversation.notificationPreference !== "muted") {
          deliverAlert(conversation, pending.message);
        }
      }
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      const currentPermission = adapter.getPermission();
      if (currentPermission !== permission) {
        permission = currentPermission;
        snapshot = { settings, permission };
      }
      return snapshot;
    },
    getSettings() {
      return settings;
    },
    setSettings(next) {
      settings = {
        desktopEnabled: next.desktopEnabled,
        soundEnabled: next.soundEnabled,
      };
      saveDeviceNotificationSettings(adapter, settings);
      publish();
    },
    getPermission() {
      return adapter.getPermission();
    },
    async requestPermission() {
      const nextPermission = await adapter.requestPermission();
      permission = nextPermission;
      snapshot = { settings, permission };
      for (const listener of [...listeners]) {
        listener();
      }
      return nextPermission;
    },
    playTestChime() {
      adapter.playChime();
    },
    handleRealtimeEvent,
  };
}
