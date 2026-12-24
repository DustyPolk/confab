/** Entry point for the route handlers and the alarm that send push notifications. */
import type { ConfigEnv } from "../config";
import { logPushDelivery } from "../logging";
import type { VapidKeys } from "./crypto";
import type { Workspace } from "../workspace";
import { deliverPush, type PushMessage } from "./send";

/**
 * How long a new Message waits before it is pushed. A Member who is looking at
 * the Conversation marks it read within this time, and their phone stays quiet.
 */
export const PUSH_GRACE_MS = 3_000;

/** What a sender needs: a route handler has it, and so has the Workspace Durable Object itself. */
interface PushContext {
  readonly env: ConfigEnv;
  readonly ctx: Pick<ExecutionContext, "waitUntil">;
  readonly workspace: Pick<Workspace, "planMessagePush" | "forgetPushEndpoints">;
}

/** Whether this deployment sends push notifications (`PUSH_NOTIFICATIONS=true`). */
export function isPushEnabled(env: ConfigEnv): boolean {
  return env.PUSH_NOTIFICATIONS?.trim().toLowerCase() === "true";
}

/**
 * Pushes a newly created Message to the devices of the Members it alerts,
 * after the response is sent. A push that is pending when workerd stops is
 * lost, as email is (ADR 0008); the Message itself is already stored.
 */
export function pushNewMessage(
  context: PushContext,
  messageId: string,
): void {
  const { ctx, env, workspace } = context;
  if (!isPushEnabled(env)) {
    return;
  }
  ctx.waitUntil(
    (async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, PUSH_GRACE_MS));
        const plan = await workspace.planMessagePush({ messageId });
        if (plan === null) {
          return;
        }
        const report = await deliverPush(env, plan.keys, [plan]);
        logPushDelivery(report);
        if (report.goneEndpoints.length > 0) {
          await workspace.forgetPushEndpoints({ endpoints: report.goneEndpoints });
        }
      } catch {
        logPushDelivery({ sent: 0, failed: 1, goneEndpoints: [], firstFailureStatus: null });
      }
    })(),
  );
}

/**
 * Pushes Reminders that came due. Never rejects: whoever calls it doesn't wait
 * (ADR 0017), and a push that fails is lost.
 */
export async function pushReminders(
  env: ConfigEnv,
  keys: VapidKeys,
  reminders: readonly PushMessage[],
  forgetEndpoints: (endpoints: readonly string[]) => Promise<void>,
): Promise<void> {
  try {
    const report = await deliverPush(env, keys, reminders);
    logPushDelivery(report);
    if (report.goneEndpoints.length > 0) {
      await forgetEndpoints(report.goneEndpoints);
    }
  } catch {
    logPushDelivery({ sent: 0, failed: 1, goneEndpoints: [], firstFailureStatus: null });
  }
}
