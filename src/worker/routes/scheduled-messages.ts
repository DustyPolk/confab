/** Routes of the acting Member's own Scheduled messages. */
import {
  MAX_SCHEDULED_MESSAGES,
  type CancelScheduledMessageResponse,
  type ScheduledMessageCounts,
  type ScheduledMessageListResponse,
  type ScheduledMessageResponse,
  type SendScheduledMessageResponse,
} from "../../shared/api";
import {
  validateEditScheduledMessageInput,
  validateScheduleMessageInput,
} from "../../shared/scheduled-messages";
import type {
  CancelScheduledMessageResult,
  EditScheduledMessageResult,
  ListScheduledMessagesResult,
  ScheduleMessageResult,
  SendScheduledMessageResult,
} from "../domain/scheduled-messages";
import {
  MAX_MESSAGE_JSON_BODY_BYTES,
  clientMessageIdConflictResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  rateLimitedResponse,
  readJsonObject,
  threadNotFoundResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { previewLinkOf } from "../link-preview";
import { pushNewMessage } from "../push";
import { generateId } from "../security/tokens";
import { attachmentClaimErrorResponse } from "./attachments";
import { dmParticipantNotActiveResponse, messageDeletedResponse } from "./messages";

type Refused = Exclude<
  | ListScheduledMessagesResult
  | ScheduleMessageResult
  | EditScheduledMessageResult
  | CancelScheduledMessageResult
  | SendScheduledMessageResult
  | { status: "rate_limited"; retryAfterSeconds: number },
  { status: "ok" } | { status: "created" } | { status: "replayed" }
>;

function refusal(result: Refused): Response {
  switch (result.status) {
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "dm_participant_not_active":
      return dmParticipantNotActiveResponse();
    case "thread_not_found":
      return threadNotFoundResponse();
    case "message_deleted":
      return messageDeletedResponse("reply");
    case "conflict":
      return clientMessageIdConflictResponse();
    case "invalid_attachments":
      return attachmentClaimErrorResponse(result.reason);
    case "scheduled_message_not_found":
      return errorResponse(
        404,
        "scheduled_message_not_found",
        "This scheduled message was sent or deleted.",
      );
    case "invalid_time":
      return validationErrorResponse({
        sendAt: "Choose a time in the future, and at most one year ahead.",
      });
    case "too_many":
      return errorResponse(
        422,
        "too_many_scheduled_messages",
        `You can have at most ${MAX_SCHEDULED_MESSAGES} scheduled messages.`,
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many requests about scheduled messages. Try again later.",
      );
  }
}

/** GET /api/scheduled-messages */
export async function handleScheduledMessageList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listScheduledMessages(auth.identity.user.id);
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: ScheduledMessageListResponse = { scheduledMessages: result.scheduledMessages };
  return jsonResponse(body);
}

/** GET /api/scheduled-messages/counts: for the sidebar. */
export async function handleScheduledMessageCounts({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.countScheduledMessages(auth.identity.user.id);
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: ScheduledMessageCounts = result.counts;
  return jsonResponse(body);
}

/** POST /api/scheduled-messages: schedules a Message or a Reply. */
export async function handleMessageSchedule({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const parsed = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const input = validateScheduleMessageInput(parsed.value);
  if (!input.ok) {
    return validationErrorResponse(input.fields);
  }
  const result = await workspace.scheduleMessage({
    actingUserId: auth.identity.user.id,
    id: generateId("sch"),
    ...input.values,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: ScheduledMessageResponse = { scheduledMessage: result.scheduledMessage };
  return jsonResponse(body, { status: result.created ? 201 : 200 });
}

type ScheduledMessageContext = ApiAuthContext<{ readonly scheduledMessageId: string }>;

/** PATCH /api/scheduled-messages/:scheduledMessageId: changes its text or its time. */
export async function handleScheduledMessageEdit({
  request,
  auth,
  workspace,
  params,
}: ScheduledMessageContext): Promise<Response> {
  const parsed = await readJsonObject(request, MAX_MESSAGE_JSON_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.response;
  }
  const input = validateEditScheduledMessageInput(parsed.value);
  if (!input.ok) {
    return validationErrorResponse(input.fields);
  }
  const result = await workspace.editScheduledMessage({
    actingUserId: auth.identity.user.id,
    id: params.scheduledMessageId,
    ...input.values,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: ScheduledMessageResponse = { scheduledMessage: result.scheduledMessage };
  return jsonResponse(body);
}

/** DELETE /api/scheduled-messages/:scheduledMessageId */
export async function handleScheduledMessageCancel({
  auth,
  workspace,
  params,
}: ScheduledMessageContext): Promise<Response> {
  const result = await workspace.cancelScheduledMessage({
    actingUserId: auth.identity.user.id,
    id: params.scheduledMessageId,
  });
  if (result.status !== "ok") {
    return refusal(result);
  }
  const body: CancelScheduledMessageResponse = { id: params.scheduledMessageId };
  return jsonResponse(body);
}

/** POST /api/scheduled-messages/:scheduledMessageId/send: sends it now. */
export async function handleScheduledMessageSend({
  env,
  ctx,
  auth,
  workspace,
  params,
}: ScheduledMessageContext): Promise<Response> {
  const result = await workspace.sendScheduledMessage({
    actingUserId: auth.identity.user.id,
    id: params.scheduledMessageId,
  });
  if (result.status !== "created" && result.status !== "replayed") {
    return refusal(result);
  }
  if (result.status === "created") {
    pushNewMessage({ env, ctx, workspace }, result.message.id);
    previewLinkOf({ env, ctx, workspace }, result.message);
  }
  const body: SendScheduledMessageResponse = { message: result.message };
  return jsonResponse(body);
}
