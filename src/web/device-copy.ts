/**
 * The Device copy: what this browser keeps so that Confab can show it before the
 * server answers. The rules are in docs/security-model.md ("The Device copy").
 * This is the only code that touches the browser's storage for it.
 *
 * Several tabs share one copy. Its `key` changes whenever all of it is wiped, and
 * every write checks, in the transaction that writes, that the key is still the
 * one the tab read before it asked the server who is signed in. So a tab that
 * missed a wipe can't write anything back.
 *
 * Nothing here ever fails for the caller: without usable storage, nothing is kept.
 */
import type {
  AuthSessionResponse,
  ConversationSummary,
  Message,
} from "../shared/api";
import { findChannelBySlug } from "../shared/channels";
import type { AppRoute } from "../shared/routes";
import {
  MAX_KEPT_CONVERSATIONS,
  MAX_KEPT_MESSAGES,
  type SavedConversation,
  type SavedDraft,
  type SavedShell,
} from "./saved-copy";

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A time further ahead than this means that the clock was set back, so ages say nothing. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Storage that takes longer is treated as missing: Confab opens without it. */
const OPEN_TIMEOUT_MS = 1_000;

const DATABASE = "confab-device-copy";
const CHANNEL = "confab-device-copy";
const DATABASE_VERSION = 2;
const STORES = ["state", "shell", "conversations", "drafts"] as const;
/**
 * Another build may expect another shape, so each build starts with its own copy. Only the
 * Drafts stay, because the server can't send them again.
 */
const FORMAT = import.meta.url;

export interface DeviceStart {
  /** The Member signed out while the server could not be reached, so it does not know yet. */
  readonly signOutPending: boolean;
  /** What to show until the server answers; null when nothing may be shown. */
  readonly saved: { readonly shell: SavedShell; readonly conversation: SavedConversation | null } | null;
  /** The Drafts, and whose they are: nobody else may get to see them. */
  readonly drafts: { readonly userId: string; readonly list: readonly SavedDraft[] } | null;
}

interface DeviceState {
  readonly key: string;
  readonly format: string;
  /** Whose copy this is; null when nothing is kept. */
  readonly userId: string | null;
  readonly lastAnswerAt: number;
  readonly signOutPending: boolean;
  readonly kept: Readonly<Record<string, { readonly openedAt: number; readonly refreshedAt: number }>>;
  /** When access to a Conversation ended, so that a tab that missed it can't save it again. */
  readonly removed: Readonly<Record<string, number>>;
}

interface Stores {
  readonly state: IDBObjectStore;
  readonly shell: IDBObjectStore;
  readonly conversations: IDBObjectStore;
  readonly drafts: IDBObjectStore;
}

/** A Draft as it is stored. */
interface StoredDraft extends SavedDraft {
  readonly savedAt: number;
}

export interface DeviceCopy {
  /** Reads what may be shown at this address. Call it before asking the server who is signed in. */
  open(route: AppRoute): Promise<DeviceStart>;
  /** The server said who is signed in. Only from here on is anything saved. */
  begin(session: AuthSessionResponse, keeps: boolean): void;
  /** The server answered just now, which counts for the 7 days. */
  serverAnswered(): void;
  /** The other kept Conversations, the one opened last first. */
  readOthers(exceptId: string | null): Promise<SavedConversation[]>;
  saveShell(shell: SavedShell): Promise<void>;
  saveConversation(conversation: SavedConversation): Promise<void>;
  /** One without text removes what is there. A tab that runs another build may save them too. */
  saveDraft(draft: SavedDraft): Promise<void>;
  /** Tells this tab about a Draft that another one saved or removed. */
  onDraftSavedElsewhere(listener: (draft: SavedDraft) => void): () => void;
  /** The Member lost access to it. */
  forgetConversation(conversationId: string): Promise<void>;
  /** The Member got access to it, perhaps once more. */
  allowConversation(conversationId: string): Promise<void>;
  /** The session this tab showed has ended. A copy that began after it stays. */
  wipe(): Promise<void>;
  /**
   * The Member signs out: wipes everything, and notes that the server still has to be told.
   * False when that could not be written down.
   */
  signOut(): Promise<boolean>;
  signOutFinished(): Promise<void>;
  /** Whether the server still has to be told, as any tab left it. Null when that can't be read. */
  isSignOutPending(): Promise<boolean | null>;
  /** Someone signed in: whatever is there belongs to an earlier session. */
  startOver(): Promise<void>;
  /** Tells this tab that another one ended the session that both show. */
  onEndedElsewhere(listener: () => void): () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const hasStrings = (value: Record<string, unknown>, ...names: string[]): boolean =>
  names.every((name) => typeof value[name] === "string");
const isPerson = (value: unknown): boolean =>
  isRecord(value) &&
  hasStrings(value, "id", "handle", "displayName") &&
  isRecord(value.avatar) &&
  hasStrings(value.avatar, "initials", "color");

function isMessage(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasStrings(value, "id", "body", "createdAt") &&
    Number.isSafeInteger(value.sequence) &&
    isPerson(value.author) &&
    Array.isArray(value.attachments) &&
    Array.isArray(value.mentions) &&
    Array.isArray(value.reactions)
  );
}

function isSavedConversation(value: unknown): value is SavedConversation {
  return (
    isRecord(value) &&
    hasStrings(value, "id") &&
    Number.isFinite(value.refreshedAt) &&
    Number.isFinite(value.openedAt) &&
    Number.isSafeInteger(value.latestSequence) &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessage) &&
    (value.members === null || (Array.isArray(value.members) && value.members.every(isPerson)))
  );
}

function isDraft(value: unknown): value is SavedDraft {
  return (
    isRecord(value) &&
    hasStrings(value, "conversationId", "body") &&
    (value.threadRootId === null || typeof value.threadRootId === "string")
  );
}

function isStoredDraft(value: unknown): value is StoredDraft {
  return isDraft(value) && Number.isFinite((value as StoredDraft).savedAt);
}

/** Sorts the Drafts of one Conversation together. */
const draftKey = ({ conversationId, threadRootId }: SavedDraft): string[] =>
  threadRootId === null ? [conversationId] : [conversationId, threadRootId];

/** The keys of every Draft in a Conversation. An array sorts after any string. */
const draftKeysIn = (conversationId: string): IDBKeyRange =>
  IDBKeyRange.bound([conversationId], [conversationId, []]);

function isSavedShell(value: unknown, userId: string): value is SavedShell {
  if (!isRecord(value) || !isRecord(value.session) || !Array.isArray(value.conversations)) {
    return false;
  }
  const { user, membership, workspace, generalChannel, capabilities } = value.session;
  return (
    isPerson(user) &&
    (user as { id: string }).id === userId &&
    isRecord(membership) &&
    isRecord(workspace) &&
    hasStrings(workspace, "name") &&
    isRecord(generalChannel) &&
    hasStrings(generalChannel, "id", "slug") &&
    isRecord(capabilities) &&
    value.conversations.every(
      (entry) =>
        isRecord(entry) &&
        hasStrings(entry, "id", "kind") &&
        (entry.kind === "channel"
          ? isRecord(entry.channel) && hasStrings(entry.channel, "id", "slug")
          : isRecord(entry.dm) &&
            (isPerson(entry.dm.counterpart) ||
              (Array.isArray(entry.dm.group) && entry.dm.group.every(isPerson)))),
    )
  );
}

function isDeviceState(value: unknown): value is DeviceState {
  return (
    isRecord(value) &&
    hasStrings(value, "key", "format") &&
    (value.userId === null || typeof value.userId === "string") &&
    Number.isFinite(value.lastAnswerAt) &&
    isRecord(value.kept) &&
    isRecord(value.removed)
  );
}

function isCurrent(time: number, now: number): boolean {
  return now - time <= MAX_AGE_MS && time - now <= MAX_CLOCK_SKEW_MS;
}

/** The later of two versions of one Message. A deleted Message never comes back. */
function laterVersion(saved: Message, incoming: Message): Message {
  if ((saved.deletedAt === null) !== (incoming.deletedAt === null)) {
    return saved.deletedAt === null ? incoming : saved;
  }
  const savedEdit = saved.editedAt ?? "";
  const incomingEdit = incoming.editedAt ?? "";
  // Each of the three only ever goes up, so their sum orders two snapshots with the same text.
  const changes = (message: Message): number =>
    message.reactionsVersion + message.linkPreviewVersion + (message.poll?.version ?? 0);
  return savedEdit > incomingEdit ||
    (savedEdit === incomingEdit && changes(saved) > changes(incoming))
    ? saved
    : incoming;
}

/** Another tab may have saved something that this one missed. */
function combine(saved: SavedConversation, incoming: SavedConversation): SavedConversation {
  const messages = new Map(saved.messages.map((message) => [message.id, message]));
  for (const message of incoming.messages) {
    const other = messages.get(message.id);
    messages.set(message.id, other === undefined ? message : laterVersion(other, message));
  }
  const sorted = [...messages.values()].sort((left, right) => left.sequence - right.sequence);
  const oldest = sorted[0]?.sequence;
  const reachesOldest = [saved, incoming].filter(
    (conversation) => conversation.messages[0]?.sequence === oldest,
  );
  return {
    id: incoming.id,
    messages: sorted.slice(-MAX_KEPT_MESSAGES),
    hasOlder:
      sorted.length > MAX_KEPT_MESSAGES ||
      reachesOldest.every((conversation) => conversation.hasOlder),
    latestSequence: Math.max(saved.latestSequence, incoming.latestSequence),
    members: incoming.members ?? saved.members,
    refreshedAt: Math.max(saved.refreshedAt, incoming.refreshedAt),
    openedAt: Math.max(saved.openedAt, incoming.openedAt),
  };
}

function conversationIdAt(route: AppRoute, conversations: readonly ConversationSummary[]): string | null {
  switch (route.kind) {
    case "dm":
      return route.conversationId;
    case "home":
      return conversations.find((entry) => entry.channel?.isGeneral === true)?.id ?? null;
    case "channel":
    case "channel_projects":
    case "channel_whiteboards":
    case "channel_notes":
      return (
        findChannelBySlug(
          conversations.flatMap(({ channel }) => (channel === null ? [] : [channel])),
          route.slug,
        )?.id ?? null
      );
    default:
      return null;
  }
}

function answerOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function emptyState(changes: Partial<DeviceState> = {}): DeviceState {
  return {
    key: crypto.randomUUID(),
    format: FORMAT,
    userId: null,
    lastAnswerAt: 0,
    signOutPending: false,
    kept: {},
    removed: {},
    ...changes,
  };
}

export function createDeviceCopy(): DeviceCopy {
  let database: Promise<IDBDatabase> | null = null;
  /** The key of the copy that this tab opened with; null when it knows none. */
  let key: string | null = null;
  /** The storage did not answer in time, so there may be a copy whose key this tab doesn't know. */
  let unread = false;
  /** Whether this tab may write under that key. */
  let writable = false;
  /** Settles when the copy has begun. Null until the server said who is signed in. */
  let begun: Promise<void> | null = null;
  /** Counts the openings, so that a slow one can't take over from a later one. */
  let opening = 0;
  let lastAnswerAt = 0;
  const endedListeners = new Set<() => void>();
  const draftListeners = new Set<(draft: SavedDraft) => void>();
  let channel: BroadcastChannel | null = null;

  function listenToOtherTabs(): void {
    if (channel !== null || typeof BroadcastChannel === "undefined") {
      // Without it, another tab learns that the session ended from the server.
      return;
    }
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if (key !== null && event.data === key) {
        key = null;
        writable = false;
        for (const listener of [...endedListeners]) {
          listener();
        }
      } else if (key !== null && isRecord(event.data) && event.data.key === key) {
        const { draft } = event.data;
        if (isDraft(draft)) {
          for (const listener of [...draftListeners]) {
            listener(draft);
          }
        }
      }
    };
  }

  function connect(): Promise<IDBDatabase> {
    if (database === null) {
      const connecting = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DATABASE, DATABASE_VERSION);
        request.onupgradeneeded = () => {
          for (const store of STORES) {
            if (!request.result.objectStoreNames.contains(store)) {
              request.result.createObjectStore(store);
            }
          }
        };
        request.onsuccess = () => {
          const opened = request.result;
          const forget = (): void => {
            if (database === connecting) {
              database = null;
            }
          };
          opened.onclose = forget;
          opened.onversionchange = () => {
            opened.close();
            forget();
          };
          resolve(opened);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error("The Device copy is blocked."));
      });
      database = connecting;
      connecting.catch(() => {
        if (database === connecting) {
          database = null;
        }
      });
    }
    return database;
  }

  async function startTransaction(
    mode: IDBTransactionMode,
    durability: IDBTransactionDurability,
  ): Promise<IDBTransaction> {
    try {
      return (await connect()).transaction([...STORES], mode, { durability });
    } catch {
      // A phone may end the connection of an app in the background.
      database = null;
      return (await connect()).transaction([...STORES], mode, { durability });
    }
  }

  /** Runs `work` in one transaction. It may await nothing but that transaction's requests. */
  async function transact<T>(
    mode: IDBTransactionMode,
    work: (stores: Stores) => Promise<T>,
    durability: IDBTransactionDurability = "default",
  ): Promise<T> {
    const transaction = await startTransaction(mode, durability);
    const finished = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Nothing was saved."));
    });
    finished.catch(() => undefined);
    try {
      const result = await work({
        state: transaction.objectStore("state"),
        shell: transaction.objectStore("shell"),
        conversations: transaction.objectStore("conversations"),
        drafts: transaction.objectStore("drafts"),
      });
      await finished;
      return result;
    } catch (caught) {
      try {
        transaction.abort();
      } catch {
        // It had ended already.
      }
      throw caught;
    }
  }

  async function readState({ state }: Stores): Promise<DeviceState | null> {
    const value: unknown = await answerOf(state.get("state"));
    return isDeviceState(value) ? value : null;
  }

  function writeState({ state }: Stores, value: DeviceState): void {
    state.put(value, "state");
  }

  function clear(stores: Stores, next: DeviceState): void {
    stores.shell.clear();
    stores.conversations.clear();
    stores.drafts.clear();
    writeState(stores, next);
  }

  /**
   * Runs `work` unless the copy this tab knows is gone, or has the shape of another build.
   * False when it could not be saved.
   */
  async function change(
    work: (stores: Stores, state: DeviceState, now: number) => Promise<DeviceState>,
    { inAnyShape = false } = {},
  ): Promise<boolean> {
    if (begun === null) {
      return true;
    }
    await begun;
    const own = key;
    if (own === null || !writable) {
      return true;
    }
    try {
      await transact("readwrite", async (stores) => {
        const state = await readState(stores);
        if (
          state === null ||
          state.key !== own ||
          state.userId === null ||
          (state.format !== FORMAT && !inAnyShape)
        ) {
          return;
        }
        const next = await work(stores, state, Date.now());
        writeState(stores, {
          ...next,
          lastAnswerAt: Math.max(next.lastAnswerAt, lastAnswerAt),
        });
      });
      return true;
    } catch {
      // Full or broken storage: the last state that could be saved stays, within its 7 days.
      return false;
    }
  }

  /** Lets go of what is too old, and of the Conversations opened longest ago. */
  function withinLimits(stores: Stores, state: DeviceState, now: number): DeviceState {
    const kept = Object.entries(state.kept)
      .filter(([, { refreshedAt }]) => isCurrent(refreshedAt, now))
      .sort(([, left], [, right]) => right.openedAt - left.openedAt)
      .slice(0, MAX_KEPT_CONVERSATIONS);
    const keptIds = new Set(kept.map(([id]) => id));
    for (const id of Object.keys(state.kept)) {
      if (!keptIds.has(id)) {
        stores.conversations.delete(id);
      }
    }
    return {
      ...state,
      kept: Object.fromEntries(kept),
      removed: Object.fromEntries(
        Object.entries(state.removed).filter(([, time]) => isCurrent(time, now)),
      ),
    };
  }

  /** Without waiting for the server, which may be out of reach for longer. */
  function letGoOfOld(own: string): void {
    transact("readwrite", async (stores) => {
      const state = await readState(stores);
      if (state?.key === own) {
        writeState(stores, withinLimits(stores, state, Date.now()));
      }
    }).catch(() => undefined);
  }

  /** The last resort when a wipe fails: nothing at all is better than something left behind. */
  function deleteEverything(): Promise<boolean> {
    return new Promise((resolve) => {
      try {
        database = null;
        const request = indexedDB.deleteDatabase(DATABASE);
        request.onsuccess = () => resolve(true);
        request.onerror = () => resolve(false);
        request.onblocked = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  }

  /** Wipes everything. False when it could not be written down. */
  async function wipeAll(options: {
    /** Leaves a copy with another key alone: it began after the one this tab knows. */
    onlyKey?: string;
    signOutPending?: boolean;
    /** The session goes on, so other tabs need not be told. */
    sessionGoesOn?: boolean;
  }): Promise<boolean> {
    key = null;
    unread = false;
    writable = false;
    begun = null;
    opening += 1;
    try {
      const ended = await withTimeout(
        transact("readwrite", async (stores) => {
          const state = await readState(stores);
          if (options.onlyKey !== undefined && state?.key !== options.onlyKey) {
            return null;
          }
          clear(
            stores,
            emptyState({ signOutPending: options.signOutPending ?? state?.signOutPending ?? false }),
          );
          return state?.key ?? null;
        }, "strict"),
      );
      if (ended !== null && options.sessionGoesOn !== true) {
        channel?.postMessage(ended);
      }
      return true;
    } catch {
      await withTimeout(deleteEverything()).catch(() => false);
      return false;
    }
  }

  function withTimeout<T>(work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Storage is too slow.")), OPEN_TIMEOUT_MS);
      work.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  async function read(route: AppRoute): Promise<{ key: string; start: DeviceStart }> {
    const now = Date.now();
    const found = await transact("readonly", async (stores) => {
      const state = await readState(stores);
      if (
        state === null ||
        state.signOutPending ||
        state.userId === null ||
        !isCurrent(state.lastAnswerAt, now)
      ) {
        return { state, saved: null, drafts: null };
      }
      const list: unknown[] = await answerOf(stores.drafts.getAll());
      if (!list.every(isStoredDraft)) {
        return { state, saved: null, drafts: null };
      }
      const drafts = { userId: state.userId, list };
      if (state.format !== FORMAT) {
        return { state, saved: null, drafts };
      }
      const shell: unknown = await answerOf(stores.shell.get("shell"));
      if (shell === undefined) {
        // Begun just now, perhaps by another tab.
        return { state, saved: undefined, drafts };
      }
      if (!isSavedShell(shell, state.userId)) {
        return { state, saved: null, drafts: null };
      }
      const id = conversationIdAt(route, shell.conversations);
      const conversation: unknown =
        id === null ? null : await answerOf(stores.conversations.get(id));
      return {
        state,
        drafts,
        saved: {
          shell,
          conversation:
            isSavedConversation(conversation) && isCurrent(conversation.refreshedAt, now)
              ? conversation
              : null,
        },
      };
    });
    if (found.state !== null && (found.saved !== null || found.state.userId === null)) {
      if (Object.values(found.state.kept).some(({ refreshedAt }) => !isCurrent(refreshedAt, now))) {
        letGoOfOld(found.state.key);
      }
      return {
        key: found.state.key,
        start: {
          signOutPending: found.state.signOutPending,
          saved: found.saved ?? null,
          drafts: found.drafts,
        },
      };
    }
    // Nothing yet, too old, damaged, or from another build.
    return transact("readwrite", async (stores) => {
      const state = await readState(stores);
      let next: DeviceState;
      if (
        state !== null &&
        (state.key !== found.state?.key || state.format !== found.state.format)
      ) {
        // Another tab started over since.
        next = state;
      } else if (state !== null && found.drafts !== null) {
        // The key stays, so that a tab with the other build can still save Drafts, or wipe it all.
        stores.shell.clear();
        stores.conversations.clear();
        next = { ...state, format: FORMAT, kept: {} };
        writeState(stores, next);
      } else {
        next = emptyState({ signOutPending: found.state?.signOutPending ?? false });
        clear(stores, next);
      }
      const list = ((await answerOf(stores.drafts.getAll())) as unknown[]).filter(isStoredDraft);
      return {
        key: next.key,
        start: {
          signOutPending: next.signOutPending,
          saved: null,
          drafts: next.userId === null ? null : { userId: next.userId, list },
        },
      };
    });
  }

  return {
    async open(route) {
      listenToOtherTabs();
      key = null;
      unread = false;
      writable = false;
      begun = null;
      opening += 1;
      const current = opening;
      try {
        const result = await withTimeout(read(route));
        if (current === opening) {
          key = result.key;
        }
        return result.start;
      } catch {
        if (current === opening) {
          unread = true;
        }
        return { signOutPending: false, saved: null, drafts: null };
      }
    },
    begin(session, keeps) {
      lastAnswerAt = Date.now();
      const own = key;
      const current = opening;
      begun = (async () => {
        let next: string | null = null;
        try {
          next = await transact("readwrite", async (stores) => {
            const state = await readState(stores);
            if (own === null || state === null || state.key !== own || state.signOutPending) {
              return null;
            }
            if (!keeps) {
              clear(stores, { ...emptyState(), key: own });
              return own;
            }
            if (state.userId === session.user.id && state.format === FORMAT) {
              writeState(stores, { ...withinLimits(stores, state, lastAnswerAt), lastAnswerAt });
              return own;
            }
            // Someone else's copy gets a new key, which stops the tabs that wrote it.
            const fresh = emptyState({ userId: session.user.id, lastAnswerAt });
            const started = state.userId === null ? { ...fresh, key: own } : fresh;
            clear(stores, started);
            return started.key;
          }, "strict");
        } catch {
          // Nothing is kept until Confab opens again.
        }
        // Without permission to write, the key still says which copy to wipe.
        if (current === opening && next !== null) {
          key = next;
          writable = keeps;
        }
      })();
    },
    serverAnswered() {
      lastAnswerAt = Date.now();
    },
    async readOthers(exceptId) {
      const own = key;
      if (own === null) {
        return [];
      }
      try {
        const now = Date.now();
        const all = await transact("readonly", async (stores) => {
          const state = await readState(stores);
          return state?.key === own
            ? ((await answerOf(stores.conversations.getAll())) as unknown[])
            : [];
        });
        if (!all.every(isSavedConversation)) {
          // Damaged. The next opening starts a new copy.
          await wipeAll({ onlyKey: own, sessionGoesOn: true });
          return [];
        }
        return all
          .filter(({ id, refreshedAt }) => id !== exceptId && isCurrent(refreshedAt, now))
          .sort((left, right) => right.openedAt - left.openedAt);
      } catch {
        return [];
      }
    },
    async saveShell({ session, conversations, refreshedAt }) {
      await change(async (stores, state, now) => {
        const saved = (await answerOf(stores.shell.get("shell"))) as SavedShell | undefined;
        if (session.user.id !== state.userId || (saved?.refreshedAt ?? 0) > refreshedAt) {
          return state;
        }
        const listed = conversations.filter(({ id }) => (state.removed[id] ?? 0) < refreshedAt);
        const { adminReset: _, ...shown } = session;
        stores.shell.put({ session: shown, conversations: listed, refreshedAt }, "shell");
        const listedIds = new Set(listed.map(({ id }) => id));
        const drafts = ((await answerOf(stores.drafts.getAll())) as unknown[]).filter(isStoredDraft);
        for (const draft of drafts) {
          if (!listedIds.has(draft.conversationId) && draft.savedAt <= refreshedAt) {
            stores.drafts.delete(draftKey(draft));
          }
        }
        const kept = Object.fromEntries(
          Object.entries(state.kept).filter(([id, entry]) => {
            // One opened after the list was made may be missing from it.
            const stays = listedIds.has(id) || entry.refreshedAt > refreshedAt;
            if (!stays) {
              stores.conversations.delete(id);
            }
            return stays;
          }),
        );
        return withinLimits(stores, { ...state, kept }, now);
      });
    },
    async saveConversation(conversation) {
      await change(async (stores, state, now) => {
        const { id, refreshedAt } = conversation;
        if ((state.removed[id] ?? 0) >= refreshedAt || !isCurrent(refreshedAt, now)) {
          return state;
        }
        const saved: unknown = await answerOf(stores.conversations.get(id));
        const next = combine(
          isSavedConversation(saved) && isCurrent(saved.refreshedAt, now)
            ? saved
            : { ...conversation, messages: [] },
          conversation,
        );
        stores.conversations.put(next, id);
        const entry = { openedAt: next.openedAt, refreshedAt: next.refreshedAt };
        return withinLimits(stores, { ...state, kept: { ...state.kept, [id]: entry } }, now);
      });
    },
    async saveDraft(draft) {
      const { conversationId } = draft;
      const own = key;
      let isSaved = false;
      const work = async (stores: Stores, state: DeviceState, now: number): Promise<DeviceState> => {
        if (draft.body === "") {
          stores.drafts.delete(draftKey(draft));
          isSaved = true;
          return state;
        }
        if (state.removed[conversationId] !== undefined) {
          // The Member may have been let in again since. Then the list has it.
          const saved = (await answerOf(stores.shell.get("shell"))) as SavedShell | undefined;
          if (saved?.conversations.some(({ id }) => id === conversationId) !== true) {
            return state;
          }
        }
        const stored: StoredDraft = { ...draft, savedAt: now };
        stores.drafts.put(stored, draftKey(draft));
        isSaved = true;
        return state;
      };
      if ((await change(work, { inAnyShape: true })) && isSaved && own !== null && key === own) {
        channel?.postMessage({ key: own, draft });
      }
    },
    onDraftSavedElsewhere(listener) {
      draftListeners.add(listener);
      return () => {
        draftListeners.delete(listener);
      };
    },
    async allowConversation(conversationId) {
      await change(async (_stores, state) => {
        const { [conversationId]: _, ...removed } = state.removed;
        return { ...state, removed };
      });
    },
    async forgetConversation(conversationId) {
      const own = key;
      const forgotten = await change(async (stores, state, now) => {
        stores.conversations.delete(conversationId);
        stores.drafts.delete(draftKeysIn(conversationId));
        const saved = (await answerOf(stores.shell.get("shell"))) as SavedShell | undefined;
        if (saved !== undefined) {
          const conversations = saved.conversations.filter(({ id }) => id !== conversationId);
          stores.shell.put({ ...saved, conversations }, "shell");
        }
        const { [conversationId]: _, ...kept } = state.kept;
        return { ...state, kept, removed: { ...state.removed, [conversationId]: now } };
      }, { inAnyShape: true });
      if (!forgotten && own !== null) {
        await wipeAll({ onlyKey: own, sessionGoesOn: true });
      } else if (unread) {
        await wipeAll({ sessionGoesOn: true });
      }
    },
    async wipe() {
      await begun;
      if (key !== null) {
        await wipeAll({ onlyKey: key });
      } else if (unread) {
        await wipeAll({});
      }
    },
    signOut: () => wipeAll({ signOutPending: true }),
    async signOutFinished() {
      try {
        await withTimeout(
          transact("readwrite", async (stores) => {
            const state = await readState(stores);
            if (state !== null) {
              writeState(stores, { ...state, signOutPending: false });
            }
          }),
        );
      } catch {
        // The next opening asks the server to sign out once more.
      }
    },
    async isSignOutPending() {
      try {
        const state = await withTimeout(transact("readonly", readState));
        return state?.signOutPending ?? null;
      } catch {
        return null;
      }
    },
    async startOver() {
      await wipeAll({ signOutPending: false });
    },
    onEndedElsewhere(listener) {
      endedListeners.add(listener);
      return () => {
        endedListeners.delete(listener);
      };
    },
  };
}

export const deviceCopy = createDeviceCopy();
