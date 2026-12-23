/** Web Push API contract shared by the Worker and the SPA. */

/** Response of GET /api/push. */
export interface PushConfigResponse {
  /** Whether this deployment sends phone and desktop push notifications. */
  enabled: boolean;
  /** The server's public key (base64url) a browser subscribes with; null when off. */
  publicKey: string | null;
}

/** Body of PUT /api/push/subscription: `PushSubscription.toJSON()` without its expiry. */
export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** Response of PUT and DELETE /api/push/subscription. */
export interface PushSubscriptionResponse {
  subscribed: boolean;
}

/** Response of POST /api/push/test. `gone` means the push service dropped the device. */
export interface PushTestResponse {
  status: "sent" | "failed" | "gone";
  /** Whether Quiet hours or a Pause hold other alerts back right now. */
  alertsOff: boolean;
}

/** The JSON a push message carries to `src/web/public/sw.js`. */
export interface PushPayload {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  /** Same-origin path the notification opens. */
  readonly path: string;
}

export const PUSH_ENDPOINT_MAX_LENGTH = 2048;

export type PushSubscriptionValidationResult =
  | { ok: true; values: PushSubscriptionInput }
  | { ok: false; fields: Record<string, string> };

/** 65 bytes: an uncompressed P-256 point, which starts with 0x04 ("B" in base64). */
const P256DH_PATTERN = /^B[A-Za-z0-9_-]{86}$/;
/** 16 bytes. */
const AUTH_PATTERN = /^[A-Za-z0-9_-]{22}$/;

function trimPadding(value: unknown): string {
  return typeof value === "string" ? value.replace(/=+$/, "") : "";
}

/**
 * Checks the shape of a browser's push subscription. Whether the endpoint
 * belongs to a known push service is the Worker's check (`push/endpoint.ts`).
 */
export function validatePushSubscriptionInput(
  raw: Record<string, unknown>,
): PushSubscriptionValidationResult {
  const fields: Record<string, string> = {};
  const { endpoint } = raw;
  if (
    typeof endpoint !== "string" ||
    endpoint.length > PUSH_ENDPOINT_MAX_LENGTH ||
    !endpoint.startsWith("https://")
  ) {
    fields.endpoint = "A push endpoint must be an https URL.";
  }
  const keys =
    typeof raw.keys === "object" && raw.keys !== null ? (raw.keys as Record<string, unknown>) : {};
  const p256dh = trimPadding(keys.p256dh);
  const auth = trimPadding(keys.auth);
  if (!P256DH_PATTERN.test(p256dh) || !AUTH_PATTERN.test(auth)) {
    fields.keys = "The push subscription keys are not valid.";
  }
  if (Object.keys(fields).length > 0) {
    return { ok: false, fields };
  }
  return { ok: true, values: { endpoint: endpoint as string, keys: { p256dh, auth } } };
}
