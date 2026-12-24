import { describe, expect, it } from "vitest";

import type { ConversationSummary, Message } from "../../src/shared/api";
import type {
  ConversationUpdatedEvent,
  LaterUpdatedEvent,
  MessageCreatedEvent,
  NotificationPreferenceUpdatedEvent,
  ReadStateUpdatedEvent,
} from "../../src/shared/realtime";
import type { PushPayload } from "../../src/shared/push";
import {
  NOTIFICATION_SETTINGS_STORAGE_KEY,
  createBrowserAlertController,
  formatDocumentTitle,
  loadDeviceNotificationSettings,
  saveDeviceNotificationSettings,
  type BrowserAlertAdapter,
  type BrowserNotificationPermission,
  type DesktopNotificationPayload,
} from "../../src/web/browser-alerts";
import { createSidebarSyncStore } from "../../src/web/sidebar-sync";
import { createInMemoryWebTransport, flushMicrotasks } from "./in-memory-transport";

interface SpyAdapter extends BrowserAlertAdapter {
  permission: BrowserNotificationPermission;
  nextRequestPermission: BrowserNotificationPermission;
  hidden: boolean;
  notifications: DesktopNotificationPayload[];
  chimeCount: number;
  focusCount: number;
  storage: Map<string, string>;
}

function createSpyAdapter(
  initial: Partial<{
    permission: BrowserNotificationPermission;
    nextRequestPermission: BrowserNotificationPermission;
    hidden: boolean;
  }> = {},
): SpyAdapter {
  const storage = new Map<string, string>();
  const notifications: DesktopNotificationPayload[] = [];
  const adapter: SpyAdapter = {
    permission: initial.permission ?? "granted",
    nextRequestPermission: initial.nextRequestPermission ?? "granted",
    hidden: initial.hidden ?? false,
    notifications,
    chimeCount: 0,
    focusCount: 0,
    storage,
    getPermission() {
      return adapter.permission;
    },
    async requestPermission() {
      adapter.permission = adapter.nextRequestPermission;
      return adapter.permission;
    },
    showNotification(payload) {
      notifications.push(payload);
    },
    playChime() {
      adapter.chimeCount += 1;
    },
    focusWindow() {
      adapter.focusCount += 1;
    },
    isDocumentHidden() {
      return adapter.hidden;
    },
    readStorage(key) {
      return storage.get(key) ?? null;
    },
    writeStorage(key, value) {
      storage.set(key, value);
    },
  };
  return adapter;
}

function channelConversation(
  id: string,
  slug: string,
  notificationPreference: ConversationSummary["notificationPreference"] = "mentions",
): ConversationSummary {
  return {
    id,
    kind: "channel",
    channel: {
      id,
      slug,
      visibility: "public",
      isGeneral: slug === "general",
      joined: true,
      topic: null,
      archivedAt: null,
      previousSlugs: [],
    },
    dm: null,
    lastActivityAt: "2026-12-17T10:00:00.000Z",
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference,
    favoritedAt: null,
  };
}

function dmConversation(
  id: string,
  handle: string,
  displayName: string,
  notificationPreference: ConversationSummary["notificationPreference"] = "all",
): ConversationSummary {
  return {
    id,
    kind: "dm",
    channel: null,
    dm: {
      counterpart: {
        id: `usr_${handle}`,
        handle,
        displayName,
        avatar: { initials: "XX", color: "#0369a1", imageUrl: null },
      },
    },
    lastActivityAt: "2026-12-17T10:00:00.000Z",
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadThreadReplyCount: 0,
    unreadThreads: [],
    notificationPreference,
    favoritedAt: null,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  const rootMessageId = overrides.rootMessageId ?? null;
  return {
    id: "msg_1",
    conversationId: "cnv_general",
    sequence: 1,
    author: {
      id: "usr_alice",
      handle: "alice",
      displayName: "Alice",
      avatar: { initials: "AL", color: "#0369a1", imageUrl: null },
    },
    body: "Hello team",
    attachments: [],
    mentions: [],
    channelMention: null,
    clientMessageId: "cid_1",
    rootMessageId,
    thread:
      rootMessageId === null
        ? { replyCount: 0, lastReplyAt: null, lastReplyAuthor: null, version: 0 }
        : null,
    reactions: [],
    reactionsVersion: 0,
    linkPreview: null,
    linkPreviewVersion: 0,
    threadParticipant: false,
    unreadReplyCount: 0,
    createdAt: "2026-12-17T10:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function messageCreated(message: Message): MessageCreatedEvent {
  return {
    type: "message.created",
    payload: {
      conversationId: message.conversationId,
      sequence: message.sequence,
      clientMessageId: message.clientMessageId,
      rootMessageId: message.rootMessageId,
      message,
      rootThread:
        message.rootMessageId === null
          ? null
          : {
              replyCount: 1,
              lastReplyAt: message.createdAt,
              lastReplyAuthor: message.author,
              version: 1,
            },
    },
  };
}

function threadReadStateEvent(
  conversationId: string,
  rootMessageId: string,
  overrides: Partial<NonNullable<ReadStateUpdatedEvent["payload"]["threadReadState"]>> = {},
): ReadStateUpdatedEvent {
  return {
    type: "read-state.updated",
    payload: {
      conversationId,
      conversationReadState: null,
      threadReadState: {
        conversationId,
        rootMessageId,
        participant: true,
        readSequence: 1,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 2,
        unreadReplyCount: 1,
        unreadMentionCount: 0,
        ...overrides,
      },
    },
  };
}

describe("formatDocumentTitle and device settings storage", () => {
  it("prefixes alert-eligible unread counts onto the document title and clears at zero", () => {
    expect(formatDocumentTitle("#general · Acme · Confab", 0)).toBe(
      "#general · Acme · Confab",
    );
    expect(formatDocumentTitle("#general · Acme · Confab", -1)).toBe(
      "#general · Acme · Confab",
    );
    expect(formatDocumentTitle("#general · Acme · Confab", 3)).toBe(
      "(3) #general · Acme · Confab",
    );
    expect(formatDocumentTitle("Acme · Confab", 120)).toBe("(99+) Acme · Confab");
  });

  it("persists and loads per-device settings cleanly and recovers from malformed storage", () => {
    const adapter = createSpyAdapter();
    expect(loadDeviceNotificationSettings(adapter)).toEqual({
      desktopEnabled: false,
      soundEnabled: false,
    });

    saveDeviceNotificationSettings(adapter, { desktopEnabled: true, soundEnabled: true });
    expect(loadDeviceNotificationSettings(adapter)).toEqual({
      desktopEnabled: true,
      soundEnabled: true,
    });

    adapter.writeStorage(NOTIFICATION_SETTINGS_STORAGE_KEY, "{not valid json");
    expect(loadDeviceNotificationSettings(adapter)).toEqual({
      desktopEnabled: false,
      soundEnabled: false,
    });
  });
});

describe("createBrowserAlertController", () => {
  it("respects all, mentions, and muted preferences, suppresses self-messages, and gates on active view vs hidden tab", () => {
    const adapter = createSpyAdapter({ permission: "granted", hidden: false });
    saveDeviceNotificationSettings(adapter, { desktopEnabled: true, soundEnabled: true });

    const general = channelConversation("cnv_general", "general", "mentions");
    const alertsRoom = channelConversation("cnv_alerts", "alerts", "all");
    const mutedRoom = channelConversation("cnv_muted", "muted", "muted");
    const dmAlice = dmConversation("cnv_dm_alice", "alice", "Alice", "all");
    const conversations = [general, alertsRoom, mutedRoom, dmAlice];
    let activeConversationId: string | null = "cnv_general";
    const navigated: string[] = [];

    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => false,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => activeConversationId,
      getConversations: () => conversations,
      onNavigate: (path) => navigated.push(path),
    });

    // 1. "all" Channel when viewing another Conversation (#general) -> fires desktop + chime.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({ id: "m1", conversationId: "cnv_alerts", sequence: 1, body: "Deploy done" }),
      ),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.notifications[0]?.title).toBe("#alerts");
    expect(adapter.notifications[0]?.body).toBe("Alice: Deploy done");
    expect(adapter.chimeCount).toBe(1);

    // 2. Own Message in "all" Channel -> NEVER fires (even if hidden).
    adapter.hidden = true;
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "m2",
          conversationId: "cnv_alerts",
          sequence: 2,
          author: {
            id: "usr_bob",
            handle: "bob",
            displayName: "Bob",
            avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
          },
          mentions: [
            {
              id: "usr_bob",
              handle: "bob",
              displayName: "Bob",
              avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
            },
          ],
          body: "Note to @bob",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.chimeCount).toBe(1);
    adapter.hidden = false;

    // 3. "mentions" Channel non-mention root while viewing another Conversation -> suppressed.
    activeConversationId = "cnv_alerts";
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({ id: "m3", conversationId: "cnv_general", sequence: 3, body: "Chatter" }),
      ),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.chimeCount).toBe(1);

    // 4. "mentions" Channel direct Mention while viewing another Conversation -> fires.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "m4",
          conversationId: "cnv_general",
          sequence: 4,
          body: "Hey @bob please check",
          mentions: [
            {
              id: "usr_bob",
              handle: "bob",
              displayName: "Bob",
              avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
            },
          ],
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(2);
    expect(adapter.notifications[1]?.title).toBe("#general");
    expect(adapter.chimeCount).toBe(2);

    // 5. "muted" Channel suppresses BOTH normal messages AND direct Mentions.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "m5",
          conversationId: "cnv_muted",
          sequence: 5,
          body: "Hey @bob in muted",
          mentions: [
            {
              id: "usr_bob",
              handle: "bob",
              displayName: "Bob",
              avatar: { initials: "BO", color: "#0369a1", imageUrl: null },
            },
          ],
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(2);
    expect(adapter.chimeCount).toBe(2);

    // 6. Active Conversation while visible -> suppressed; while hidden -> fires!
    activeConversationId = "cnv_dm_alice";
    adapter.hidden = false;
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({ id: "m6", conversationId: "cnv_dm_alice", sequence: 6, body: "Reading live" }),
      ),
    );
    expect(adapter.notifications).toHaveLength(2);
    expect(adapter.chimeCount).toBe(2);

    adapter.hidden = true;
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({ id: "m7", conversationId: "cnv_dm_alice", sequence: 7, body: "Tab hidden" }),
      ),
    );
    expect(adapter.notifications).toHaveLength(3);
    expect(adapter.notifications[2]?.title).toBe("Alice");
    expect(adapter.notifications[2]?.body).toBe("Tab hidden");
    expect(adapter.chimeCount).toBe(3);

    // 7. Clicking desktop notifications focuses the window and navigates directly.
    adapter.notifications[0]!.onClick();
    adapter.notifications[1]!.onClick();
    adapter.notifications[2]!.onClick();
    expect(adapter.focusCount).toBe(3);
    expect(navigated).toEqual(["/channels/alerts", "/", "/dm/cnv_dm_alice"]);
  });

  it("holds everything back while alerts are off, except a Reminder, and sends nothing later", () => {
    const adapter = createSpyAdapter({ permission: "granted", hidden: true });
    saveDeviceNotificationSettings(adapter, { desktopEnabled: true, soundEnabled: true });
    let off = true;
    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => off,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => null,
      getConversations: () => [dmConversation("cnv_dm_alice", "alice", "Alice", "all")],
      onNavigate: () => undefined,
    });
    const send = (id: string, sequence: number): void =>
      controller.handleRealtimeEvent(
        messageCreated(makeMessage({ id, conversationId: "cnv_dm_alice", sequence, body: id })),
      );
    send("held back", 1);
    expect([adapter.notifications.length, adapter.chimeCount]).toEqual([0, 0]);

    const alert = { title: "Reminder", body: "Call Ada", tag: "t", path: "/later" };
    controller.handleRealtimeEvent({
      type: "later.updated",
      payload: { messageId: "msg_1", saved: true, reminder: null, alert },
    });
    expect([adapter.notifications.length, adapter.chimeCount]).toEqual([1, 1]);

    off = false;
    send("on again", 2);
    expect(adapter.notifications.map(({ body }) => body)).toEqual(["Call Ada", "on again"]);
  });

  it("alerts on Replies in participated Threads under 'mentions' (via read-state.updated correlation) and navigates to the Thread on click", () => {
    const adapter = createSpyAdapter({ permission: "granted", hidden: false });
    saveDeviceNotificationSettings(adapter, { desktopEnabled: true, soundEnabled: true });

    const general = channelConversation("cnv_general", "general", "mentions");
    const dmAlice = dmConversation("cnv_dm_alice", "alice", "Alice", "mentions");
    const navigated: string[] = [];

    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => false,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => "cnv_other",
      getConversations: () => [general, dmAlice],
      onNavigate: (path) => navigated.push(path),
    });

    // Reply arrives in #general (mentions) with no @bob; server immediately sends
    // threadReadState with participant: true -> triggers alert & navigates to /?thread=root_1.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "reply_1",
          conversationId: "cnv_general",
          rootMessageId: "root_1",
          sequence: 10,
          body: "Follow-up answer",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(0);
    controller.handleRealtimeEvent(
      threadReadStateEvent("cnv_general", "root_1", {
        participant: true,
        readSequence: 5,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 10,
        unreadReplyCount: 1,
      }),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.notifications[0]?.title).toBe("Reply in #general");
    expect(adapter.notifications[0]?.body).toBe("Alice: Follow-up answer");
    expect(adapter.chimeCount).toBe(1);

    // Clicking the Reply notification focuses the window and opens the Thread deep-link.
    adapter.notifications[0]!.onClick();
    expect(adapter.focusCount).toBe(1);
    expect(navigated).toEqual(["/?thread=root_1"]);

    // Reply in a DM with preference "mentions" where Bob is NOT a participant (no threadReadState) -> no alert.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "reply_2",
          conversationId: "cnv_dm_alice",
          rootMessageId: "root_other",
          sequence: 11,
          body: "Unparticipated reply",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(1);

    // Reply in DM where Bob IS a participant -> navigates to /dm/cnv_dm_alice?thread=root_dm.
    controller.handleRealtimeEvent(
      messageCreated(
        makeMessage({
          id: "reply_3",
          conversationId: "cnv_dm_alice",
          rootMessageId: "root_dm",
          sequence: 12,
          body: "DM thread reply",
        }),
      ),
    );
    controller.handleRealtimeEvent(
      threadReadStateEvent("cnv_dm_alice", "root_dm", {
        participant: true,
        readSequence: 8,
        readRevision: 0,
        markedUnread: false,
        latestSequence: 12,
        unreadReplyCount: 1,
      }),
    );
    expect(adapter.notifications).toHaveLength(2);
    adapter.notifications[1]!.onClick();
    expect(navigated).toEqual(["/?thread=root_1", "/dm/cnv_dm_alice?thread=root_dm"]);
  });

  it("respects per-device desktopEnabled, soundEnabled, and browser Notification permission independently", async () => {
    const adapter = createSpyAdapter({ permission: "default", nextRequestPermission: "granted" });
    const alertsRoom = channelConversation("cnv_alerts", "alerts", "all");

    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => false,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => "cnv_general",
      getConversations: () => [alertsRoom],
      onNavigate: () => {},
    });

    // Default: both off -> nothing fires.
    controller.handleRealtimeEvent(
      messageCreated(makeMessage({ id: "m1", conversationId: "cnv_alerts", sequence: 1 })),
    );
    expect(adapter.notifications).toHaveLength(0);
    expect(adapter.chimeCount).toBe(0);

    // Enable sound only (permission still "default") -> chime plays, no desktop notification.
    controller.setSettings({ desktopEnabled: false, soundEnabled: true });
    controller.handleRealtimeEvent(
      messageCreated(makeMessage({ id: "m2", conversationId: "cnv_alerts", sequence: 2 })),
    );
    expect(adapter.notifications).toHaveLength(0);
    expect(adapter.chimeCount).toBe(1);

    // Request permission and enable desktop only -> desktop fires, no chime.
    expect(await controller.requestPermission()).toBe("granted");
    controller.setSettings({ desktopEnabled: true, soundEnabled: false });
    controller.handleRealtimeEvent(
      messageCreated(makeMessage({ id: "m3", conversationId: "cnv_alerts", sequence: 3 })),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.chimeCount).toBe(1);
  });

  it("alerts for a due Reminder wherever the Member is, as the device's settings say", () => {
    const adapter = createSpyAdapter();
    const opened: string[] = [];
    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => false,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => "cnv_quiet",
      getConversations: () => [channelConversation("cnv_quiet", "quiet", "muted")],
      onNavigate: (path) => opened.push(path),
    });
    const later = (alert: PushPayload | null): LaterUpdatedEvent => ({
      type: "later.updated",
      payload: {
        messageId: "m1",
        saved: true,
        reminder: { at: "2026-01-01T09:00:00.000Z", due: alert !== null },
        alert,
      },
    });
    const alert = { title: "Reminder: #quiet", body: "Ann: Hi", tag: "confab:reminder:m1:1", path: "/c/1" };

    controller.handleRealtimeEvent(later(alert));
    expect([adapter.notifications.length, adapter.chimeCount]).toEqual([0, 0]);

    controller.setSettings({ desktopEnabled: true, soundEnabled: true });
    controller.handleRealtimeEvent(later(null));
    expect([adapter.notifications.length, adapter.chimeCount]).toEqual([0, 0]);

    controller.handleRealtimeEvent(later(alert));
    expect(adapter.chimeCount).toBe(1);
    expect(adapter.notifications).toMatchObject([
      { title: alert.title, body: alert.body, tag: alert.tag, targetPath: alert.path },
    ]);
    adapter.notifications[0]!.onClick();
    expect(opened).toEqual([alert.path]);
  });

  it("evaluates back-to-back conversation.updated (brand-new DM) and notification-preference.updated synchronously via sidebarStore.getSnapshot()", async () => {
    const adapter = createSpyAdapter({ permission: "granted", hidden: false });
    saveDeviceNotificationSettings(adapter, { desktopEnabled: true, soundEnabled: true });

    const general = channelConversation("cnv_general", "general", "mentions");
    const alerts = channelConversation("cnv_alerts", "alerts", "mentions");
    const transport = createInMemoryWebTransport({
      fetchConversations: async () => ({ conversations: [general, alerts] }),
    });

    const sidebarStore = createSidebarSyncStore({
      transport,
      currentUserId: "usr_bob",
      deferConnect: true,
    });
    const navigated: string[] = [];
    const controller = createBrowserAlertController({
      adapter,
      areAlertsOff: () => false,
      getCurrentUserId: () => "usr_bob",
      getActiveConversationId: () => "cnv_general",
      getConversations: () => sidebarStore.getSnapshot().conversations,
      onNavigate: (path) => navigated.push(path),
    });

    // Mirror AppShell's subscriber order: sidebarStore connects first, then alertController.
    sidebarStore.connect();
    const unsubscribeAlerts = transport.realtime.subscribe((event) => {
      controller.handleRealtimeEvent(event);
    });
    await flushMicrotasks();

    // 1. Brand-new DM arrives as back-to-back conversation.updated + message.created
    // with ZERO React render or microtask yield in between -> fires synchronously!
    const brandNewDm = dmConversation("cnv_dm_carol", "carol", "Carol", "all");
    const dmCreatedEvent: ConversationUpdatedEvent = {
      type: "conversation.updated",
      payload: {
        conversationId: brandNewDm.id,
        conversation: brandNewDm,
        removed: false,
      },
    };
    transport.realtime.emit(dmCreatedEvent);
    transport.realtime.emit(
      messageCreated(
        makeMessage({
          id: "msg_dm_first",
          conversationId: brandNewDm.id,
          sequence: 1,
          author: {
            id: "usr_carol",
            handle: "carol",
            displayName: "Carol",
            avatar: { initials: "CA", color: "#0369a1", imageUrl: null },
          },
          body: "Hey Bob, quick question!",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(1);
    expect(adapter.notifications[0]?.title).toBe("Carol");
    expect(adapter.notifications[0]?.body).toBe("Hey Bob, quick question!");
    expect(adapter.chimeCount).toBe(1);

    // 2. Back-to-back notification-preference.updated ("mentions" -> "all") + message.created
    // also takes effect synchronously without waiting for a React render.
    const prefToAll: NotificationPreferenceUpdatedEvent = {
      type: "notification-preference.updated",
      payload: { conversationId: alerts.id, level: "all" },
    };
    transport.realtime.emit(prefToAll);
    transport.realtime.emit(
      messageCreated(
        makeMessage({
          id: "msg_alerts_1",
          conversationId: alerts.id,
          sequence: 2,
          body: "Pager firing",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(2);
    expect(adapter.notifications[1]?.title).toBe("#alerts");
    expect(adapter.chimeCount).toBe(2);

    // 3. Back-to-back mute + message.created suppresses the alert synchronously.
    const prefToMuted: NotificationPreferenceUpdatedEvent = {
      type: "notification-preference.updated",
      payload: { conversationId: alerts.id, level: "muted" },
    };
    transport.realtime.emit(prefToMuted);
    transport.realtime.emit(
      messageCreated(
        makeMessage({
          id: "msg_alerts_2",
          conversationId: alerts.id,
          sequence: 3,
          body: "Should be muted immediately",
        }),
      ),
    );
    expect(adapter.notifications).toHaveLength(2);
    expect(adapter.chimeCount).toBe(2);

    unsubscribeAlerts();
    sidebarStore.dispose();
  });
});
