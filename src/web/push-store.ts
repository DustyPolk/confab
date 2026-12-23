/**
 * This device's push notification state: whether the server and browser can do
 * it, whether it is on, and turning it on and off.
 *
 * The browser keeps a subscription across sign-outs, while the server ties it
 * to a session. So each load hands an existing subscription to the current
 * session, and drops it instead when a different Member turned it on.
 *
 * Browser access goes through `PushBrowser` (`push-dom.ts`), so this file runs in Node tests.
 */
import type {
  PushConfigResponse,
  PushSubscriptionInput,
  PushSubscriptionResponse,
  PushTestResponse,
} from "../shared/push";
import type { BrowserNotificationPermission } from "./browser-alerts";

export type PushSupport =
  | "ok"
  /** iPhone or iPad outside a Home Screen app, where the browser has no push. */
  | "needs_install"
  /** The page is not on HTTPS. */
  | "insecure"
  | "unsupported";

export interface BrowserPushSubscription {
  readonly input: PushSubscriptionInput;
  /** The server key it was made with; null when the browser does not say. */
  readonly publicKey: string | null;
  unsubscribe(): Promise<void>;
}

export interface PushBrowser {
  support(): PushSupport;
  permission(): BrowserNotificationPermission;
  requestPermission(): Promise<BrowserNotificationPermission>;
  currentSubscription(): Promise<BrowserPushSubscription | null>;
  subscribe(publicKey: string): Promise<BrowserPushSubscription>;
  /** The Member who turned push on in this browser, or null when it is off. */
  readOwner(): string | null;
  writeOwner(userId: string | null): void;
}

export interface PushApi {
  fetchConfig(): Promise<PushConfigResponse>;
  save(subscription: PushSubscriptionInput): Promise<PushSubscriptionResponse>;
  remove(): Promise<PushSubscriptionResponse>;
  sendTest(): Promise<PushTestResponse>;
}

export type PushStatus =
  | "loading"
  | "server_off"
  | Exclude<PushSupport, "ok">
  | "blocked"
  | "off"
  | "on";

export interface PushSnapshot {
  readonly status: PushStatus;
  readonly busy: boolean;
  /** The outcome of the last action, to show under the toggle. */
  readonly notice: { readonly kind: "info" | "error"; readonly text: string } | null;
}

export interface PushStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): PushSnapshot;
  /** Reads the current state and repairs the server's copy of the subscription. */
  sync(): Promise<void>;
  /** `sync` only if push was turned on here, so other browsers make no request. */
  resume(): Promise<void>;
  enable(): Promise<void>;
  disable(): Promise<void>;
  sendTest(): Promise<void>;
}

const TEST_NOTICES: Record<PushTestResponse["status"], NonNullable<PushSnapshot["notice"]>> = {
  sent: { kind: "info", text: "Test sent. It should appear in a few seconds." },
  failed: {
    kind: "error",
    text: "The server could not reach your browser's push service. Ask your administrator to check its outbound access.",
  },
  gone: {
    kind: "error",
    text: "This device is no longer registered. Turn push notifications off and on again.",
  },
};

export function createPushStore(options: {
  readonly userId: string;
  readonly browser: PushBrowser;
  readonly api: PushApi;
}): PushStore {
  const { userId, browser, api } = options;
  let snapshot: PushSnapshot = { status: "loading", busy: false, notice: null };
  let publicKey: string | null = null;
  const listeners = new Set<() => void>();

  function update(next: Partial<PushSnapshot>): void {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  async function register(key: string): Promise<void> {
    let subscription = await browser.currentSubscription();
    if (subscription !== null && subscription.publicKey !== null && subscription.publicKey !== key) {
      // Made for another server key (a reset database): nothing sent now could reach it.
      await subscription.unsubscribe();
      subscription = null;
    }
    subscription ??= await browser.subscribe(key);
    await api.save(subscription.input);
    browser.writeOwner(userId);
  }

  async function readStatus(): Promise<PushStatus> {
    const config = await api.fetchConfig();
    publicKey = config.publicKey;
    if (!config.enabled || publicKey === null) {
      return "server_off";
    }
    const support = browser.support();
    if (support !== "ok") {
      return support;
    }
    if (browser.permission() === "denied") {
      return "blocked";
    }
    const owner = browser.readOwner();
    if (owner === null || browser.permission() !== "granted") {
      return "off";
    }
    if (owner !== userId) {
      await (await browser.currentSubscription())?.unsubscribe();
      browser.writeOwner(null);
      return "off";
    }
    await register(publicKey);
    return "on";
  }

  /** Runs one action at a time and turns any failure into a notice. */
  async function run(failure: string, action: () => Promise<Partial<PushSnapshot>>): Promise<void> {
    if (snapshot.busy) {
      return;
    }
    update({ busy: true, notice: null });
    try {
      update({ ...(await action()), busy: false });
    } catch {
      update({ busy: false, notice: { kind: "error", text: failure } });
    }
  }

  const sync = (): Promise<void> =>
    run("Could not check push notifications. Reload to try again.", async () => ({
      status: await readStatus(),
    }));

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    sync,
    async resume() {
      if (browser.readOwner() !== null) {
        await sync();
      }
    },
    enable: () =>
      run("Could not turn on push notifications. Please try again.", async () => {
        // First, with nothing awaited before it: Safari and Firefox only ask in direct response to a click.
        const permission = await browser.requestPermission();
        if (permission === "denied") {
          return { status: "blocked" };
        }
        if (permission !== "granted" || publicKey === null) {
          return {};
        }
        await register(publicKey);
        return { status: "on" };
      }),
    disable: () =>
      run("Could not turn off push notifications. Please try again.", async () => {
        await api.remove();
        browser.writeOwner(null);
        await (await browser.currentSubscription())?.unsubscribe();
        return { status: "off" };
      }),
    sendTest: () =>
      run("Could not send a test notification. Please try again.", async () => {
        const { status, alertsOff } = await api.sendTest();
        const notice = TEST_NOTICES[status];
        return {
          notice:
            alertsOff && status === "sent"
              ? { ...notice, text: `${notice.text} Your notifications are off right now, so nothing else arrives.` }
              : notice,
        };
      }),
  };
}
