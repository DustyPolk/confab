/**
 * Channels, Conversation sidebar summaries, Read positions, and Mentions routes.
 */
import {
  MAX_PINS_PER_CONVERSATION,
  type AddChannelMemberResponse,
  type ArchiveChannelResponse,
  type ChannelDirectoryResponse,
  type ChannelMemberListResponse,
  type ConversationListResponse,
  type ConversationFavoriteResponse,
  type ConversationNotificationPreferenceResponse,
  type ConversationPinsResponse,
  type ConversationReadResponse,
  type CreateChannelResponse,
  type JoinChannelResponse,
  type LeaveChannelResponse,
  type MentionListResponse,
  type PinMessageResponse,
  type RemoveChannelMemberResponse,
  type RenameChannelResponse,
  type SearchResponse,
  type ThreadReadResponse,
  type UnpinMessageResponse,
  type UpdateChannelTopicResponse,
} from "../../shared/api";
import { parseMentionPageQuery } from "../../shared/mentions";
import { parseSearchPageQuery } from "../../shared/search";
import {
  validateAddChannelMemberInput,
  validateChannelTopicInput,
  validateCreateChannelInput,
  validateMessageIdInput,
  validateNotificationPreferenceInput,
  validateReadPositionInput,
  validateRenameChannelInput,
  type ReadPositionFormValues,
} from "../../shared/validation";
import { resolveRateLimit } from "../config";
import type { RateLimited } from "../domain/channel-content";
import type { MarkUnreadResult } from "../domain/mark-unread";
import {
  MAX_JSON_BODY_BYTES,
  activeMembershipRequiredResponse,
  channelNotFoundResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  memberNotFoundResponse,
  messageNotFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  threadNotFoundResponse,
  validationErrorResponse,
  type ApiAuthContext,
} from "../http";
import { generateId } from "../security/tokens";

function generalFixedResponse(): Response {
  return errorResponse(
    403,
    "general_channel_fixed",
    "Membership of #general is automatic and cannot be changed.",
  );
}

function generalSettingsFixedResponse(): Response {
  return errorResponse(
    403,
    "general_channel_fixed",
    "The #general Channel cannot be renamed or archived.",
  );
}

function memberNotActiveResponse(): Response {
  return errorResponse(
    409,
    "member_not_active",
    "Deactivated Members cannot be added to a Channel.",
  );
}

function slugTakenResponse(): Response {
  const message = "That Channel name is already in use.";
  return errorResponse(409, "slug_taken", message, undefined, { slug: message });
}

/**
 * Reads and validates an optional read-position body for a POST read request:
 * `{}` (or an empty body) advances to the newest Message, while
 * `{ "sequence": <non-negative integer> }` advances to that sequence. `seenRevision` says how new
 * the sender's read state was; one from before the Member marked something unread changes nothing.
 */
async function readReadPositionRequest(
  request: Request,
): Promise<{ ok: true; values: ReadPositionFormValues } | { ok: false; response: Response }> {
  const body = await readJsonObject(request, MAX_JSON_BODY_BYTES, { allowEmpty: true });
  if (!body.ok) {
    return { ok: false, response: body.response };
  }
  const validation = validateReadPositionInput(body.value);
  if (!validation.ok) {
    return { ok: false, response: validationErrorResponse(validation.fields) };
  }
  return { ok: true, values: validation.values };
}

/** Reads a body that names one Message, to pin it or to mark it unread. */
async function readMessageIdRequest(
  request: Request,
): Promise<{ ok: true; messageId: string } | { ok: false; response: Response }> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return { ok: false, response: body.response };
  }
  const validation = validateMessageIdInput(body.value);
  return validation.ok
    ? { ok: true, messageId: validation.values.messageId }
    : { ok: false, response: validationErrorResponse(validation.fields) };
}

/** GET /api/channels — lists public Channels (including `#general`) with joined status. */
export async function handleChannelsList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listPublicChannels({
    actingUserId: auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return activeMembershipRequiredResponse();
  }
  const body: ChannelDirectoryResponse = { channels: result.channels };
  return jsonResponse(body);
}

/** POST /api/channels — creates a public or private Channel and auto-joins its creator. */
export async function handleChannelCreate({
  request,
  env,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateCreateChannelInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const limits = resolveRateLimit(env, "channelCreate");
  const result = await workspace.createChannel({
    actingUserId: auth.identity.user.id,
    channelId: generateId("cnv"),
    slug: validation.values.slug,
    visibility: validation.values.visibility,
    maxAttempts: limits.maxAttempts,
    windowSeconds: limits.windowSeconds,
  });

  switch (result.status) {
    case "created": {
      const responseBody: CreateChannelResponse = { channel: result.channel };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "slug_taken":
      return slugTakenResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel creation attempts. Try again later.",
      );
  }
}

/** POST /api/channels/:channelId/join — joins a public Channel (idempotent). */
export async function handleChannelJoin({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const result = await workspace.joinChannel({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
  });
  switch (result.status) {
    case "joined": {
      const body: JoinChannelResponse = { channel: result.channel };
      return jsonResponse(body);
    }
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "general_fixed":
      return generalFixedResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel membership changes. Try again shortly.",
      );
  }
}

/** POST /api/channels/:channelId/leave — leaves a Channel and drops access immediately. */
export async function handleChannelLeave({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const result = await workspace.leaveChannel({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
  });
  switch (result.status) {
    case "left": {
      const body: LeaveChannelResponse = { channel: result.channel };
      return jsonResponse(body);
    }
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "general_fixed":
      return generalFixedResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel membership changes. Try again shortly.",
      );
  }
}

/** GET /api/channels/:channelId/members — lists active Members of a Channel. */
export async function handleChannelMembersList({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const result = await workspace.listChannelMembers({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
  });
  switch (result.status) {
    case "ok": {
      const body: ChannelMemberListResponse = { members: result.members };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
  }
}

/** POST /api/channels/:channelId/members — adds an active Member to a Channel (idempotent). */
export async function handleChannelMemberAdd({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateAddChannelMemberInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.addChannelMember({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
    targetUserId: validation.values.userId,
  });
  switch (result.status) {
    case "added": {
      const responseBody: AddChannelMemberResponse = { member: result.member };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "general_fixed":
      return generalFixedResponse();
    case "member_not_found":
      return memberNotFoundResponse();
    case "bot_maker_not_in_channel":
      return errorResponse(409, "bot_maker_not_in_channel", "Its maker isn't in this Channel.");
    case "member_not_active":
      return memberNotActiveResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel membership changes. Try again shortly.",
      );
  }
}

/**
 * PATCH /api/channels/:channelId/topic — updates or clears a Channel's topic.
 * Admin-only on `#general` (`403 forbidden` for ordinary Members); active
 * Channel membership required on all other Channels (`403 channel_member_required`
 * for unjoined public Channels, `404 channel_not_found` for inaccessible private
 * Channels with zero Admin override per ADR-0003).
 */
export async function handleChannelTopicPatch({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateChannelTopicInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.updateChannelTopic({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
    topic: validation.values.topic,
  });

  switch (result.status) {
    case "updated": {
      const responseBody: UpdateChannelTopicResponse = { channel: result.channel };
      return jsonResponse(responseBody);
    }
    case "admin_required":
      return errorResponse(
        403,
        "forbidden",
        "Only Admins can edit the #general Channel topic.",
      );
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel topic updates. Try again later.",
      );
  }
}

/** PATCH /api/channels/:channelId/name — renames a Channel, as any of its members. */
export async function handleChannelNamePatch({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const validation = validateRenameChannelInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }
  const result = await workspace.renameChannel({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
    slug: validation.values.slug,
  });
  switch (result.status) {
    case "renamed": {
      const responseBody: RenameChannelResponse = { channel: result.channel };
      return jsonResponse(responseBody);
    }
    case "slug_taken":
      return slugTakenResponse();
    case "general_fixed":
      return generalSettingsFixedResponse();
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel name changes. Try again later.",
      );
  }
}

/** POST /api/channels/:channelId/archive — makes a Channel read-only, as any of its members. */
export function handleChannelArchive(
  context: ApiAuthContext<{ readonly channelId: string }>,
): Promise<Response> {
  return setChannelArchived(context, true);
}

/** POST /api/channels/:channelId/restore — brings an archived Channel back as it was. */
export function handleChannelRestore(
  context: ApiAuthContext<{ readonly channelId: string }>,
): Promise<Response> {
  return setChannelArchived(context, false);
}

async function setChannelArchived(
  { auth, workspace, params }: ApiAuthContext<{ readonly channelId: string }>,
  archived: boolean,
): Promise<Response> {
  const result = await workspace.setChannelArchived({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
    archived,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: ArchiveChannelResponse = { channel: result.channel };
      return jsonResponse(responseBody);
    }
    case "general_fixed":
      return generalSettingsFixedResponse();
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel changes. Try again later.",
      );
  }
}

/** DELETE /api/channels/:channelId/members/:userId — removes a Member from a Channel. */
export async function handleChannelMemberRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly channelId: string; readonly userId: string }>): Promise<Response> {
  const result = await workspace.removeChannelMember({
    actingUserId: auth.identity.user.id,
    channelId: params.channelId,
    targetUserId: params.userId,
  });
  switch (result.status) {
    case "removed": {
      const body: RemoveChannelMemberResponse = { removed: result.removed };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "general_fixed":
      return generalFixedResponse();
    case "member_not_found":
      return memberNotFoundResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Channel membership changes. Try again shortly.",
      );
  }
}

/**
 * GET /api/conversations — sidebar summaries for the acting Member's joined
 * Channels (including `#general` and private Channels they belong to) followed
 * by existing DMs, with last-activity metadata and derived unread/mention counts.
 */
export async function handleConversationsList({
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const result = await workspace.listConversations({
    actingUserId: auth.identity.user.id,
  });
  if (result.status === "forbidden") {
    return activeMembershipRequiredResponse();
  }
  const body: ConversationListResponse = { conversations: result.conversations };
  return jsonResponse(body);
}

/**
 * PUT /api/conversations/:conversationId/notifications — updates the acting
 * Member's Notification preference (`all`, `mentions`, or `muted`) for an
 * accessible Conversation and syncs across their open tabs.
 */
export async function handleConversationNotificationPreferencePut({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }

  const validation = validateNotificationPreferenceInput(body.value);
  if (!validation.ok) {
    return validationErrorResponse(validation.fields);
  }

  const result = await workspace.setConversationNotificationPreference({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    level: validation.values.level,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: ConversationNotificationPreferenceResponse = {
        conversationId: result.conversationId,
        level: result.level,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many notification setting changes. Try again shortly.",
      );
  }
}

/** PUT /api/conversations/:conversationId/favorite: `{ "favorite": boolean }`, for the acting Member only. */
export async function handleConversationFavoritePut({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body.ok) {
    return body.response;
  }
  const { favorite, ...others } = body.value;
  const unsupported = Object.keys(others);
  if (typeof favorite !== "boolean" || unsupported.length > 0) {
    return validationErrorResponse({
      ...Object.fromEntries(unsupported.map((key) => [key, "Unsupported field."])),
      ...(typeof favorite === "boolean" ? {} : { favorite: "Must be true or false." }),
    });
  }
  const result = await workspace.setConversationFavorite({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    favorite,
  });
  switch (result.status) {
    case "ok": {
      const responseBody: ConversationFavoriteResponse = {
        conversationId: result.conversationId,
        favoritedAt: result.favoritedAt,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many changes to your favorites. Try again shortly.",
      );
  }
}

/**
 * POST /api/conversations/:conversationId/read — advances the acting Member's
 * Conversation read position monotonically, capped at the newest Message.
 */
export async function handleConversationRead({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const parsed = await readReadPositionRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const result = await workspace.markConversationRead({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    requestedSequence: parsed.values.sequence,
    seenRevision: parsed.values.seenRevision,
  });
  switch (result.status) {
    case "ok": {
      const body: ConversationReadResponse = { readState: result.readState };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many read updates. Try again shortly.",
      );
  }
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/read —
 * advances the acting Member's Thread read position monotonically.
 */
export async function handleThreadRead({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{
  readonly conversationId: string;
  readonly rootMessageId: string;
}>): Promise<Response> {
  const parsed = await readReadPositionRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const result = await workspace.markThreadRead({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    rootMessageId: params.rootMessageId,
    requestedSequence: parsed.values.sequence,
    seenRevision: parsed.values.seenRevision,
  });
  switch (result.status) {
    case "ok": {
      const body: ThreadReadResponse = { threadState: result.threadState };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "thread_not_found":
      return threadNotFoundResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many read updates. Try again shortly.",
      );
  }
}

/** Answers a "mark unread" that was refused. */
function markUnreadErrorResponse(
  result: Exclude<MarkUnreadResult, { status: "ok" }> | RateLimited,
): Response {
  switch (result.status) {
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
    case "thread_not_found":
      return threadNotFoundResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "message_deleted":
      return errorResponse(409, "message_deleted", "Deleted Messages cannot be marked as unread.");
    case "own_message":
      return errorResponse(409, "own_message", "Your own Messages are never unread.");
    case "not_participant":
      return errorResponse(
        409,
        "not_thread_participant",
        "You can only mark a Reply as unread in a Thread you take part in.",
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many read updates. Try again shortly.",
      );
  }
}

/**
 * POST /api/conversations/:conversationId/unread — makes a root Message and everything after it
 * unread again for the acting Member.
 */
export async function handleConversationUnread({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const parsed = await readMessageIdRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }
  const result = await workspace.markUnread({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    rootMessageId: null,
    messageId: parsed.messageId,
  });
  if (result.status !== "ok") {
    return markUnreadErrorResponse(result);
  }
  const body: ConversationReadResponse = { readState: result.conversationReadState! };
  return jsonResponse(body);
}

/**
 * POST /api/conversations/:conversationId/threads/:rootMessageId/unread — makes a Reply and
 * everything after it in the Thread unread again. Only a Thread participant can.
 */
export async function handleThreadUnread({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{
  readonly conversationId: string;
  readonly rootMessageId: string;
}>): Promise<Response> {
  const parsed = await readMessageIdRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }
  const result = await workspace.markUnread({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    rootMessageId: params.rootMessageId,
    messageId: parsed.messageId,
  });
  if (result.status !== "ok") {
    return markUnreadErrorResponse(result);
  }
  const body: ThreadReadResponse = { threadState: result.threadReadState! };
  return jsonResponse(body);
}

/**
 * GET /api/mentions — returns the acting Member's direct Mentions newest-first,
 * one cursor-paged page at a time, filtered to currently accessible live Messages.
 */
export async function handleMentionsList({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const page = parseMentionPageQuery({
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }

  const result = await workspace.listMentions({
    actingUserId: auth.identity.user.id,
    before: page.values.before,
    limit: page.values.limit,
  });
  if (result.status === "forbidden") {
    return activeMembershipRequiredResponse();
  }
  const body: MentionListResponse = {
    mentions: result.mentions,
    nextCursor: result.nextCursor,
  };
  return jsonResponse(body);
}

/**
 * GET /api/search — rate-limited, ADR-0003-scoped full-text Message search
 * newest-first with inline filters (`in:#slug`, `from:@handle`, `has:attachment`),
 * safe FTS5 escaping, cursor pagination, and plain-text highlight metadata.
 */
export async function handleSearch({
  request,
  auth,
  workspace,
}: ApiAuthContext): Promise<Response> {
  const { searchParams } = new URL(request.url);
  const page = parseSearchPageQuery({
    q: searchParams.get("q"),
    before: searchParams.get("before"),
    limit: searchParams.get("limit"),
  });
  if (!page.ok) {
    return validationErrorResponse(page.fields);
  }

  const result = await workspace.searchMessages({
    actingUserId: auth.identity.user.id,
    parsed: page.values.parsed,
    before: page.values.before,
    limit: page.values.limit,
  });
  switch (result.status) {
    case "ok": {
      const body: SearchResponse = {
        query: result.query,
        results: result.results,
        nextCursor: result.nextCursor,
      };
      return jsonResponse(body);
    }
    case "forbidden":
      return activeMembershipRequiredResponse();
    case "rebuilding":
      return errorResponse(
        503,
        "search_rebuilding",
        "Search is unavailable while its index is rebuilt after an upgrade. Try again in a few minutes.",
        { "retry-after": "60" },
      );
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Search requests. Try again later.",
      );
  }
}

function dmPinParticipantNotActiveResponse(): Response {
  return errorResponse(
    409,
    "member_not_active",
    "Pins cannot be changed in a DM with a deactivated Member.",
  );
}

function pinMessageDeletedResponse(): Response {
  return errorResponse(409, "message_deleted", "Tombstoned Messages cannot be pinned or unpinned.");
}

function pinLimitReachedResponse(): Response {
  return errorResponse(
    422,
    "pin_limit_reached",
    `A Conversation can have at most ${MAX_PINS_PER_CONVERSATION} Pins.`,
  );
}

/** GET /api/conversations/:conversationId/pins — lists pinned live Messages newest-pinned-first. */
export async function handleConversationPinsList({
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const result = await workspace.listConversationPins({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
  });
  switch (result.status) {
    case "ok": {
      const body: ConversationPinsResponse = { pins: result.pins };
      return jsonResponse(body);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
      return conversationAccessErrorResponse(result.status);
  }
}

/**
 * POST /api/conversations/:conversationId/pins — pins a live Message in the
 * Conversation (201 on new Pin, 200 idempotently if already pinned).
 */
export async function handleConversationPinAdd({
  request,
  auth,
  workspace,
  params,
}: ApiAuthContext<{ readonly conversationId: string }>): Promise<Response> {
  const parsed = await readMessageIdRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const result = await workspace.pinMessage({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    messageId: parsed.messageId,
  });

  switch (result.status) {
    case "pinned": {
      const responseBody: PinMessageResponse = {
        pin: result.pin,
        pinCount: result.pinCount,
      };
      return jsonResponse(responseBody, { status: 201 });
    }
    case "already_pinned": {
      const responseBody: PinMessageResponse = {
        pin: result.pin,
        pinCount: result.pinCount,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "dm_participant_not_active":
      return dmPinParticipantNotActiveResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "message_deleted":
      return pinMessageDeletedResponse();
    case "pin_limit_reached":
      return pinLimitReachedResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Pin updates. Try again later.",
      );
  }
}

/**
 * DELETE /api/conversations/:conversationId/pins/:messageId — removes a Pin
 * from a live Message in the Conversation (idempotent 200).
 */
export async function handleConversationPinRemove({
  auth,
  workspace,
  params,
}: ApiAuthContext<{
  readonly conversationId: string;
  readonly messageId: string;
}>): Promise<Response> {
  const result = await workspace.unpinMessage({
    actingUserId: auth.identity.user.id,
    conversationId: params.conversationId,
    messageId: params.messageId,
  });

  switch (result.status) {
    case "ok": {
      const responseBody: UnpinMessageResponse = {
        removed: result.removed,
        messageId: result.messageId,
        pinCount: result.pinCount,
      };
      return jsonResponse(responseBody);
    }
    case "forbidden":
    case "not_found":
    case "member_required":
    case "archived":
      return conversationAccessErrorResponse(result.status);
    case "dm_participant_not_active":
      return dmPinParticipantNotActiveResponse();
    case "message_not_found":
      return messageNotFoundResponse();
    case "message_deleted":
      return pinMessageDeletedResponse();
    case "rate_limited":
      return rateLimitedResponse(
        result.retryAfterSeconds,
        "Too many Pin updates. Try again later.",
      );
  }
}
