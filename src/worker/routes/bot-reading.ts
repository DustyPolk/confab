/** What a bot's program reads with its key (ADR-0016). */
import {
  MAX_BOT_WAIT_SECONDS,
  type BotThreadResponse,
  type BotUpdatesResponse,
} from "../../shared/bots";
import type { BotCursor } from "../domain/bot-reading";
import {
  botKeyInvalidResponse,
  getWorkspace,
  jsonResponse,
  messageAccessErrorResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  type ApiBotContext,
} from "../http";
import { base64UrlDecode, base64UrlEncode } from "../security/tokens";

/** Room for a cursor over several hundred Channels. */
const MAX_UPDATES_BODY_BYTES = 32 * 1024;

const tooManyReadsResponse = (retryAfterSeconds: number): Response =>
  rateLimitedResponse(retryAfterSeconds, "Asked too often. Try again later.");

/** Programs are told that a cursor is opaque, so its form can change. */
function encodeCursor(cursor: BotCursor): string | null {
  return Object.keys(cursor).length === 0
    ? null
    : base64UrlEncode(new TextEncoder().encode(JSON.stringify(cursor)));
}

/** Null when it isn't a cursor. */
function decodeCursor(raw: unknown): BotCursor | null {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== "string") {
    return null;
  }
  try {
    const cursor: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(raw)));
    const isCursor =
      typeof cursor === "object" &&
      cursor !== null &&
      !Array.isArray(cursor) &&
      Object.values(cursor).every((sequence) => Number.isSafeInteger(sequence) && sequence >= 0);
    return isCursor ? (cursor as BotCursor) : null;
  } catch {
    return null;
  }
}

/** POST /api/bot/updates, with `{ after?, wait? }`. */
export async function handleBotUpdates({ request, ctx, botKeyHash }: ApiBotContext): Promise<Response> {
  const body = await readJsonObject(request, MAX_UPDATES_BODY_BYTES);
  if (!body.ok) {
    return body.response;
  }
  const handled = decodeCursor(body.value.after);
  const wait = body.value.wait ?? 0;
  const waitIsValid = typeof wait === "number" && wait >= 0 && wait <= MAX_BOT_WAIT_SECONDS;
  if (handled === null || !waitIsValid) {
    return validationErrorResponse({
      ...(handled === null && { after: "Send the cursor of an earlier answer, or leave it out." }),
      ...(!waitIsValid && { wait: `Wait from 0 to ${MAX_BOT_WAIT_SECONDS} seconds.` }),
    });
  }
  const result = await getWorkspace(ctx).getBotUpdates({
    keyHash: botKeyHash,
    handled,
    waitMs: wait * 1_000,
  });
  switch (result.status) {
    case "ok":
      return jsonResponse({
        messages: result.messages,
        cursor: encodeCursor(result.cursor),
      } satisfies BotUpdatesResponse);
    case "unknown_key":
      return botKeyInvalidResponse();
    case "rate_limited":
      return tooManyReadsResponse(result.retryAfterSeconds);
  }
}

/** GET /api/bot/messages/:messageId/thread */
export async function handleBotThreadGet({
  ctx,
  params,
  botKeyHash,
}: ApiBotContext<{ readonly messageId: string }>): Promise<Response> {
  const result = await getWorkspace(ctx).getBotThread({
    keyHash: botKeyHash,
    messageId: params.messageId,
  });
  switch (result.status) {
    case "ok":
      return jsonResponse({ messages: result.messages } satisfies BotThreadResponse);
    case "message_not_found":
      return messageAccessErrorResponse(result.status);
    case "unknown_key":
      return botKeyInvalidResponse();
    case "rate_limited":
      return tooManyReadsResponse(result.retryAfterSeconds);
  }
}
