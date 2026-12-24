/** Input of Scheduled messages (`/api/scheduled-messages`). */
import { isInstant } from "./page-query";
import { validateClientMessageId, validateMessageBody } from "./validation";

/** The furthest ahead a Message can be scheduled: a year, also when it has a leap day. */
export const SCHEDULE_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

export interface ScheduleMessageValues {
  conversationId: string;
  /** The Thread that a Reply goes to, or null for a root Message. */
  rootMessageId: string | null;
  body: string;
  sendAt: string;
  clientMessageId: string;
}

export interface EditScheduledMessageValues {
  /** Undefined to leave it as it is. */
  body: string | undefined;
  sendAt: string | undefined;
}

export type ScheduledMessageInputResult<Values> =
  | { ok: true; values: Values }
  | { ok: false; fields: Record<string, string> };

function unsupportedFields(
  raw: Record<string, unknown>,
  supported: readonly string[],
): Map<string, string> {
  return new Map(
    Object.keys(raw)
      .filter((key) => !supported.includes(key))
      .map((key) => [
        key,
        key === "attachmentIds" ? "Files can't be scheduled." : "Unsupported field.",
      ]),
  );
}

const TIME_ERROR = "The time must be an ISO 8601 UTC instant.";

/** Checks the body of POST /api/scheduled-messages. The server's clock decides whether the time will do. */
export function validateScheduleMessageInput(
  raw: Record<string, unknown>,
): ScheduledMessageInputResult<ScheduleMessageValues> {
  const { conversationId, rootMessageId = null, sendAt } = raw;
  const fields = unsupportedFields(raw, [
    "conversationId",
    "rootMessageId",
    "body",
    "sendAt",
    "clientMessageId",
  ]);
  const body = validateMessageBody(raw.body);
  const clientMessageId = validateClientMessageId(raw.clientMessageId);
  const hasConversation = typeof conversationId === "string" && conversationId !== "";
  const hasRoot = rootMessageId === null || (typeof rootMessageId === "string" && rootMessageId !== "");
  if (!hasConversation) {
    fields.set("conversationId", "Choose a Conversation.");
  }
  if (!hasRoot) {
    fields.set("rootMessageId", "The Thread must be a Message ID or null.");
  }
  if (!isInstant(sendAt)) {
    fields.set("sendAt", TIME_ERROR);
  }
  if (!body.ok) {
    fields.set("body", body.message);
  }
  if (!clientMessageId.ok) {
    fields.set("clientMessageId", clientMessageId.message);
  }
  return fields.size > 0 ||
    !hasConversation ||
    !hasRoot ||
    !isInstant(sendAt) ||
    !body.ok ||
    !clientMessageId.ok
    ? { ok: false, fields: Object.fromEntries(fields) }
    : {
        ok: true,
        values: {
          conversationId,
          rootMessageId,
          body: body.value,
          sendAt,
          clientMessageId: clientMessageId.value,
        },
      };
}

/** Checks the body of PATCH /api/scheduled-messages/:scheduledMessageId. */
export function validateEditScheduledMessageInput(
  raw: Record<string, unknown>,
): ScheduledMessageInputResult<EditScheduledMessageValues> {
  const { sendAt } = raw;
  const fields = unsupportedFields(raw, ["body", "sendAt"]);
  const body = raw.body === undefined ? undefined : validateMessageBody(raw.body);
  if (body?.ok === false) {
    fields.set("body", body.message);
  }
  if (sendAt !== undefined && !isInstant(sendAt)) {
    fields.set("sendAt", TIME_ERROR);
  }
  if (body === undefined && sendAt === undefined && fields.size === 0) {
    fields.set("body", "Change the text or the time.");
  }
  return fields.size > 0
    ? { ok: false, fields: Object.fromEntries(fields) }
    : {
        ok: true,
        values: {
          body: body?.ok === true ? body.value : undefined,
          sendAt: isInstant(sendAt) ? sendAt : undefined,
        },
      };
}
