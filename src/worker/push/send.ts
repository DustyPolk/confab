/**
 * Delivers encrypted push messages to the browsers' push services. Runs in the
 * stateless Worker, after the Workspace Durable Object has committed (ADR 0011),
 * and for Reminders in that object's alarm, also after the commit (ADR 0017).
 * Nothing is retried or queued.
 */
import type { PushPayload } from "../../shared/push";
import { resolveAppOrigin, type ConfigEnv } from "../config";
import { buildVapidAuthorization, encryptPushMessage, type VapidKeys } from "./crypto";
import { isAllowedPushEndpoint } from "./endpoint";

/** One device to notify. */
export interface PushTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** One notification for some devices. */
export interface PushMessage {
  readonly payload: PushPayload;
  readonly targets: readonly PushTarget[];
}

export interface PushDeliveryReport {
  readonly sent: number;
  readonly failed: number;
  /** Endpoints the push service says no longer exist. Forget them. */
  readonly goneEndpoints: readonly string[];
  /** HTTP status of the first failure, or 0 when no answer came back at all. */
  readonly firstFailureStatus: number | null;
}

/** How long a push service keeps a message for a phone that is off or offline. */
const TTL_SECONDS = 24 * 60 * 60;
const REQUEST_TIMEOUT_MS = 10_000;
const CONCURRENT_REQUESTS = 20;

/** Push services need a contact URL. Apple refuses one on localhost, which only development uses. */
function vapidSubject(env: ConfigEnv): string {
  const origin = resolveAppOrigin(env);
  return origin?.startsWith("https://") === true ? origin : "https://localhost";
}

type Outcome = { readonly kind: "sent" } | { readonly kind: "gone" } | { readonly kind: "failed"; readonly status: number };

export async function deliverPush(
  env: ConfigEnv,
  keys: VapidKeys,
  messages: readonly PushMessage[],
): Promise<PushDeliveryReport> {
  const subject = vapidSubject(env);
  const pushes = messages.flatMap(({ payload, targets }) => {
    const plaintext = JSON.stringify(payload);
    return targets.map((target) => ({ plaintext, target }));
  });
  const authorizations = new Map<string, Promise<string>>();
  const authorizationFor = (audience: string): Promise<string> => {
    let authorization = authorizations.get(audience);
    if (authorization === undefined) {
      authorization = buildVapidAuthorization({ keys, audience, subject, nowMs: Date.now() });
      authorizations.set(audience, authorization);
    }
    return authorization;
  };

  const sendOne = async ({ plaintext, target }: (typeof pushes)[number]): Promise<Outcome> => {
    // Checked when the device subscribed; checked again in case the list has shrunk since.
    if (!isAllowedPushEndpoint(target.endpoint, env)) {
      return { kind: "gone" };
    }
    try {
      const response = await fetch(target.endpoint, {
        method: "POST",
        headers: {
          authorization: await authorizationFor(new URL(target.endpoint).origin),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(TTL_SECONDS),
          urgency: "high",
        },
        body: await encryptPushMessage(plaintext, target),
        // A push service never redirects; following one would leave the allowed hosts.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.ok) {
        return { kind: "sent" };
      }
      return response.status === 404 || response.status === 410
        ? { kind: "gone" }
        : { kind: "failed", status: response.status };
    } catch {
      return { kind: "failed", status: 0 };
    }
  };

  let sent = 0;
  let failed = 0;
  let firstFailureStatus: number | null = null;
  const goneEndpoints: string[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < pushes.length) {
      const push = pushes[next]!;
      next += 1;
      const outcome = await sendOne(push);
      if (outcome.kind === "sent") {
        sent += 1;
      } else if (outcome.kind === "failed") {
        failed += 1;
        firstFailureStatus ??= outcome.status;
      } else {
        goneEndpoints.push(push.target.endpoint);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENT_REQUESTS, pushes.length) }, () => worker()),
  );
  return { sent, failed, goneEndpoints, firstFailureStatus };
}
