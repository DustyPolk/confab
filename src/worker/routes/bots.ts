/**
 * Bot routes: a Member's and an Admin's handling of bots, and what a bot's program does with its
 * key (ADR-0016).
 */
import {
  BOT_ID_PREFIX,
  MAX_BOTS_PER_MEMBER,
  validateBotInput,
  type BotChannelsResponse,
  type BotKeyResponse,
  type BotListResponse,
  type BotMessageResponse,
  type StopBotResponse,
} from "../../shared/bots";
import type { Message } from "../../shared/api";
import { validateReactionEmoji } from "../../shared/reactions";
import type { SecondStepCode } from "../../shared/two-factor";
import {
  validateClientMessageId,
  validateMessageComposition,
  validateTwoFactorCode,
  validateTwoFactorPassword,
} from "../../shared/validation";
import type { CreateBotResult, ReplaceBotKeyResult } from "../domain/bots";
import type { SecondStepProof } from "../domain/two-factor";
import {
  MAX_JSON_BODY_BYTES,
  MAX_MESSAGE_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  adminRequiredResponse,
  botKeyInvalidResponse,
  channelArchivedResponse,
  channelMemberRequiredResponse,
  channelNotFoundResponse,
  clientMessageIdConflictResponse,
  errorResponse,
  getWorkspace,
  handleTakenResponse,
  jsonResponse,
  messageAccessErrorResponse,
  rateLimitedResponse,
  readJsonObject,
  unauthenticatedResponse,
  type ApiAuthContext,
  type ApiBotContext,
} from "../http";
import { pushNewMessage } from "../push";
import { verifyPassword } from "../security/password";
import { generateBotKey, generateId, hashBotKey } from "../security/tokens";
import {
  TOO_MANY_CODES_MESSAGE,
  proveSecondStep,
  sessionOf,
  tooManyPasswordsResponse,
  wrongCodeResponse,
  wrongPasswordResponse,
} from "./two-factor";

type BotParams = ApiAuthContext<{ readonly botId: string }>;

const botNotFoundResponse = (): Response => errorResponse(404, "bot_not_found", "Bot not found.");

const invalidInput = (fields: Record<string, string>): Response =>
  errorResponse(400, "validation_failed", "Please correct the highlighted fields.", undefined, fields);

const tooManyChangesResponse = (retryAfterSeconds: number): Response =>
  rateLimitedResponse(retryAfterSeconds, "Too many bot changes. Try again shortly.");

/** The password, and the code if one was sent. */
function readProofFields(
  body: Record<string, unknown>,
):
  | { ok: true; password: string; code: SecondStepCode | null }
  | { ok: false; fields: Record<string, string> } {
  const password = validateTwoFactorPassword(body);
  const code =
    body.code === undefined || body.code === ""
      ? { ok: true as const, code: null }
      : validateTwoFactorCode(body);
  if (password.ok && code.ok) {
    return { ok: true, password: password.password, code: code.code };
  }
  return {
    ok: false,
    fields: { ...(password.ok ? {} : password.fields), ...(code.ok ? {} : code.fields) },
  };
}

/**
 * The first half of the gate that turning two-factor sign-in off has: counts one password guess,
 * and checks the password and the code as far as the Worker can.
 */
async function proveIdentity(
  { auth, workspace }: ApiAuthContext,
  { password, code }: { password: string; code: SecondStepCode | null },
): Promise<
  | {
      ok: true;
      verified: {
        userId: string;
        sessionId: string;
        expectedPasswordHash: string;
        proof: SecondStepProof | null;
      };
    }
  | { ok: false; response: Response }
> {
  const session = sessionOf({ auth });
  const begun = await workspace.beginTwoFactorChange(session);
  if (begun.status === "unauthenticated") {
    return { ok: false, response: unauthenticatedResponse() };
  }
  if (begun.status === "rate_limited") {
    return { ok: false, response: tooManyPasswordsResponse(begun.retryAfterSeconds) };
  }
  if (!(await verifyPassword(password, begun.passwordHash))) {
    return { ok: false, response: wrongPasswordResponse() };
  }
  return {
    ok: true,
    verified: {
      ...session,
      expectedPasswordHash: begun.passwordHash,
      proof: await proveSecondStep(code, begun.secret),
    },
  };
}

function keyResponse(
  result: CreateBotResult | ReplaceBotKeyResult,
  key: string,
  status: number,
): Response {
  switch (result.status) {
    case "ok":
      return jsonResponse({ bot: result.bot, key } satisfies BotKeyResponse, { status });
    case "unauthenticated":
      return unauthenticatedResponse();
    case "invalid_current_password":
      return wrongPasswordResponse();
    case "missing":
    case "wrong":
      return wrongCodeResponse(403);
    case "too_many_codes":
      return rateLimitedResponse(result.retryAfterSeconds, TOO_MANY_CODES_MESSAGE);
    case "rate_limited":
      return tooManyChangesResponse(result.retryAfterSeconds);
    case "handle_taken":
      return handleTakenResponse();
    case "limit_reached":
      return errorResponse(
        422,
        "bot_limit_reached",
        `You can have at most ${MAX_BOTS_PER_MEMBER} bots.`,
      );
    case "not_found":
      return botNotFoundResponse();
  }
}

/** GET /api/bots */
export async function handleBotsList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listBots({ actingUserId: auth.identity.user.id });
  return result.status === "ok"
    ? jsonResponse({ bots: result.bots } satisfies BotListResponse)
    : activeMembershipRequiredResponse();
}

/** GET /api/admin/bots */
export async function handleAdminBotsList({ auth, workspace }: ApiAuthContext): Promise<Response> {
  const result = await workspace.listAllBots({ actingUserId: auth.identity.user.id });
  return result.status === "ok"
    ? jsonResponse({ bots: result.bots } satisfies BotListResponse)
    : adminRequiredResponse();
}

/** POST /api/bots */
export async function handleBotCreate(context: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(context.request);
  if (!body.ok) {
    return body.response;
  }
  const input = validateBotInput(body.value);
  const proof = readProofFields(body.value);
  if (!input.ok || !proof.ok) {
    return invalidInput({
      ...(input.ok ? {} : input.fields),
      ...(proof.ok ? {} : proof.fields),
    });
  }
  const identity = await proveIdentity(context, proof);
  if (!identity.ok) {
    return identity.response;
  }
  const key = generateBotKey();
  const result = await context.workspace.createBot({
    ...identity.verified,
    ...input.value,
    botId: generateId(BOT_ID_PREFIX),
    keyHash: await hashBotKey(key),
  });
  return keyResponse(result, key, 201);
}

/** POST /api/bots/:botId/key */
export async function handleBotKeyReplace(context: BotParams): Promise<Response> {
  const body = await readJsonObject(context.request);
  if (!body.ok) {
    return body.response;
  }
  const proof = readProofFields(body.value);
  if (!proof.ok) {
    return invalidInput(proof.fields);
  }
  const identity = await proveIdentity(context, proof);
  if (!identity.ok) {
    return identity.response;
  }
  const key = generateBotKey();
  const result = await context.workspace.replaceBotKey({
    ...identity.verified,
    botId: context.params.botId,
    keyHash: await hashBotKey(key),
  });
  return keyResponse(result, key, 200);
}

async function stop({ auth, workspace, params }: BotParams, asAdmin: boolean): Promise<Response> {
  const result = await workspace.stopBot({
    actingUserId: auth.identity.user.id,
    botId: params.botId,
    asAdmin,
  });
  switch (result.status) {
    case "ok":
      // Never the Channels it was in (ADR-0003).
      return jsonResponse({ botId: result.botId } satisfies StopBotResponse);
    case "forbidden":
      return asAdmin ? adminRequiredResponse() : activeMembershipRequiredResponse();
    case "not_found":
      return botNotFoundResponse();
    case "rate_limited":
      return tooManyChangesResponse(result.retryAfterSeconds);
  }
}

/** DELETE /api/bots/:botId */
export function handleBotStop(context: BotParams): Promise<Response> {
  return stop(context, false);
}

/** DELETE /api/admin/bots/:botId */
export function handleAdminBotStop(context: BotParams): Promise<Response> {
  return stop(context, true);
}

/** GET /api/bot/channels */
export async function handleBotChannelsList({ ctx, botKeyHash }: ApiBotContext): Promise<Response> {
  const result = await getWorkspace(ctx).listBotChannels({ keyHash: botKeyHash });
  return result.status === "ok"
    ? jsonResponse({ channels: result.channels } satisfies BotChannelsResponse)
    : botKeyInvalidResponse();
}

/** `{ text, id? }`, held to the rules for people's Messages. */
async function readBotMessage(
  request: Request,
): Promise<
  | { ok: true; messageId: string; body: string; clientMessageId: string }
  | { ok: false; response: Response }
> {
  const json = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!json.ok) {
    return json;
  }
  const messageId = generateId("msg");
  const text = validateMessageComposition(json.value.text, 0);
  const id = validateClientMessageId(json.value.id ?? messageId);
  if (text.ok && id.ok) {
    return { ok: true, messageId, body: text.value, clientMessageId: id.value };
  }
  return {
    ok: false,
    response: invalidInput({
      ...(text.ok ? {} : { text: text.message }),
      ...(id.ok ? {} : { id: id.message }),
    }),
  };
}

function botMessageResponse(message: Message, status: number): Response {
  const body: BotMessageResponse = {
    message: {
      id: message.id,
      channelId: message.conversationId,
      threadId: message.rootMessageId,
      createdAt: message.createdAt,
    },
  };
  return jsonResponse(body, { status });
}

const tooManyBotMessagesResponse = (retryAfterSeconds: number): Response =>
  rateLimitedResponse(retryAfterSeconds, "Too many Messages sent. Try again later.");

/** POST /api/bot/channels/:channelId/messages */
export async function handleBotMessageSend({
  request,
  env,
  ctx,
  params,
  botKeyHash,
}: ApiBotContext<{ readonly channelId: string }>): Promise<Response> {
  const input = await readBotMessage(request);
  if (!input.ok) {
    return input.response;
  }
  const { messageId, body, clientMessageId } = input;
  const workspace = getWorkspace(ctx);
  const result = await workspace.sendBotMessage({
    keyHash: botKeyHash,
    conversationId: params.channelId,
    messageId,
    body,
    clientMessageId,
  });
  switch (result.status) {
    case "created":
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      return botMessageResponse(result.message, 201);
    case "replayed":
      return botMessageResponse(result.message, 200);
    case "unknown_key":
      return botKeyInvalidResponse();
    case "rate_limited":
      return tooManyBotMessagesResponse(result.retryAfterSeconds);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "member_required":
      return channelMemberRequiredResponse();
    case "archived":
      return channelArchivedResponse();
  }
}

/** POST /api/bot/messages/:messageId/replies */
export async function handleBotReplySend({
  request,
  env,
  ctx,
  params,
  botKeyHash,
}: ApiBotContext<{ readonly messageId: string }>): Promise<Response> {
  const input = await readBotMessage(request);
  if (!input.ok) {
    return input.response;
  }
  const { messageId, body, clientMessageId } = input;
  const workspace = getWorkspace(ctx);
  const result = await workspace.sendBotReply({
    keyHash: botKeyHash,
    threadMessageId: params.messageId,
    messageId,
    body,
    clientMessageId,
  });
  switch (result.status) {
    case "created":
      pushNewMessage({ env, ctx, workspace }, result.message.id);
      return botMessageResponse(result.message, 201);
    case "replayed":
      return botMessageResponse(result.message, 200);
    case "unknown_key":
      return botKeyInvalidResponse();
    case "rate_limited":
      return tooManyBotMessagesResponse(result.retryAfterSeconds);
    case "conflict":
      return clientMessageIdConflictResponse();
    case "message_deleted":
      return errorResponse(
        409,
        "message_deleted",
        "This Message was deleted and cannot receive Replies.",
      );
    case "not_found":
    case "message_not_found":
    case "member_required":
    case "archived":
      return messageAccessErrorResponse(result.status);
  }
}

async function react(
  { ctx, botKeyHash }: ApiBotContext,
  change: "add" | "remove",
  messageId: string,
  rawEmoji: unknown,
): Promise<Response> {
  const emoji = validateReactionEmoji(rawEmoji);
  if (!emoji.ok) {
    return invalidInput({ emoji: emoji.message });
  }
  const workspace = getWorkspace(ctx);
  const input = { keyHash: botKeyHash, messageId, emoji: emoji.value };
  const result = await (change === "add"
    ? workspace.addBotReaction(input)
    : workspace.removeBotReaction(input));
  switch (result.status) {
    case "ok":
      return botMessageResponse(result.message, 200);
    case "unknown_key":
      return botKeyInvalidResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Reaction attempts. Try again later.",
      );
    case "reaction_limit_reached":
      return errorResponse(
        422,
        "reaction_limit_reached",
        "A Message can't take another distinct Reaction.",
      );
    case "message_deleted":
      return errorResponse(409, "message_deleted", "Deleted Messages cannot be reacted to.");
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
    case "message_not_found":
      return messageAccessErrorResponse(result.status);
  }
}

/** POST /api/bot/messages/:messageId/reactions */
export async function handleBotReactionAdd(
  context: ApiBotContext<{ readonly messageId: string }>,
): Promise<Response> {
  const body = await readJsonObject(context.request, MAX_JSON_BODY_BYTES);
  return body.ok
    ? react(context, "add", context.params.messageId, body.value.emoji)
    : body.response;
}

/** DELETE /api/bot/messages/:messageId/reactions/:emoji */
export function handleBotReactionRemove(
  context: ApiBotContext<{ readonly messageId: string; readonly emoji: string }>,
): Promise<Response> {
  return react(context, "remove", context.params.messageId, context.params.emoji);
}
