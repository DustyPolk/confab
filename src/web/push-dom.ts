/** Browser side of push notifications: the service worker, `PushManager`, and requests. */
import type {
  PushConfigResponse,
  PushSubscriptionInput,
  PushSubscriptionResponse,
  PushTestResponse,
} from "../shared/push";
import { requestJson } from "./api";
import type { BrowserAlertAdapter } from "./browser-alerts";
import type { BrowserPushSubscription, PushApi, PushBrowser, PushSupport } from "./push-store";

const SERVICE_WORKER_URL = "/sw.js";
const PUSH_OWNER_STORAGE_KEY = "confab:push-owner";
/** Sent by `public/sw.js` when a notification is clicked and a Confab window is open. */
const OPEN_MESSAGE_TYPE = "confab:open";

function isAppleMobile(): boolean {
  // iPadOS reports itself as a Mac; no real Mac has a touch screen.
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1)
  );
}

function detectSupport(): PushSupport {
  if (!window.isSecureContext) {
    return "insecure";
  }
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "ok";
  }
  const installed = window.matchMedia("(display-mode: standalone)").matches;
  return isAppleMobile() && !installed ? "needs_install" : "unsupported";
}

function toBase64Url(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function wrap(subscription: PushSubscription): BrowserPushSubscription {
  const { endpoint, keys } = subscription.toJSON();
  const key = subscription.options.applicationServerKey;
  return {
    input: {
      endpoint: endpoint ?? subscription.endpoint,
      keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" },
    },
    publicKey: key === null ? null : toBase64Url(key),
    unsubscribe: async () => {
      await subscription.unsubscribe();
    },
  };
}

export function createDefaultPushBrowser(alerts: BrowserAlertAdapter): PushBrowser {
  return {
    support: detectSupport,
    permission: () => alerts.getPermission(),
    requestPermission: () => alerts.requestPermission(),
    async currentSubscription() {
      const registration = await navigator.serviceWorker.getRegistration();
      const subscription = await registration?.pushManager.getSubscription();
      return subscription == null ? null : wrap(subscription);
    },
    async subscribe(publicKey) {
      await navigator.serviceWorker.register(SERVICE_WORKER_URL);
      const { pushManager } = await navigator.serviceWorker.ready;
      return wrap(
        await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey }),
      );
    },
    readOwner: () => alerts.readStorage(PUSH_OWNER_STORAGE_KEY) || null,
    writeOwner: (userId) => alerts.writeStorage(PUSH_OWNER_STORAGE_KEY, userId ?? ""),
  };
}

export const pushApi: PushApi = {
  fetchConfig: () => requestJson<PushConfigResponse>("/api/push"),
  save: (subscription: PushSubscriptionInput) =>
    requestJson<PushSubscriptionResponse>("/api/push/subscription", {
      method: "PUT",
      body: JSON.stringify(subscription),
    }),
  remove: () =>
    requestJson<PushSubscriptionResponse>("/api/push/subscription", { method: "DELETE" }),
  sendTest: () => requestJson<PushTestResponse>("/api/push/test", { method: "POST" }),
};

/** Calls `onOpen` with the path of a clicked push notification. Returns an unsubscribe function. */
export function listenForNotificationOpen(onOpen: (path: string) => void): () => void {
  if (!("serviceWorker" in navigator)) {
    return () => {};
  }
  const onMessage = (event: MessageEvent): void => {
    const data = event.data as { type?: unknown; path?: unknown } | null;
    if (data?.type === OPEN_MESSAGE_TYPE && typeof data.path === "string") {
      onOpen(data.path);
    }
  };
  navigator.serviceWorker.addEventListener("message", onMessage);
  return () => {
    navigator.serviceWorker.removeEventListener("message", onMessage);
  };
}
