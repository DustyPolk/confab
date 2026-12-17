import { resolveRateLimit } from "../config";
import type { Env } from "../env";
import {
  activeMembershipRequiredResponse,
  channelNotFoundResponse,
  conversationAccessErrorResponse,
  errorResponse,
  jsonResponse,
  memberNotFoundResponse,
  rateLimitedResponse,
  readJsonObject,
  validationErrorResponse,
  withAuth,
} from "../http";
import { generateId } from "../security/tokens";
import {
  validateAddChannelMemberInput,
  validateCreateChannelInput,
} from "../../shared/validation";
import type {
  AddChannelMemberResponse,
  ChannelDirectoryResponse,
  ChannelMemberListResponse,
  CreateChannelResponse,
  JoinChannelResponse,
  LeaveChannelResponse,
  RemoveChannelMemberResponse,
} from "../../shared/api";

function generalFixedResponse(): Response {
  return errorResponse(
    403,
    "general_channel_fixed",
    "Membership of #general is automatic and cannot be changed.",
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

/** GET /api/channels — lists public Channels (including `#general`) with joined status. */
export function handleChannelsList(
  request: Request,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.listPublicChannels({
      actingUserId: auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return activeMembershipRequiredResponse();
    }
    const body: ChannelDirectoryResponse = { channels: result.channels };
    return jsonResponse(body);
  });
}

/** POST /api/channels — creates a public or private Channel and auto-joins its creator. */
export function handleChannelCreate(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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
  });
}

/** POST /api/channels/:channelId/join — joins a public Channel (idempotent). */
export function handleChannelJoin(
  request: Request,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.joinChannel({
      actingUserId: auth.identity.user.id,
      channelId,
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
    }
  });
}

/** POST /api/channels/:channelId/leave — leaves a Channel and drops access immediately. */
export function handleChannelLeave(
  request: Request,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.leaveChannel({
      actingUserId: auth.identity.user.id,
      channelId,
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
    }
  });
}

/** GET /api/channels/:channelId/members — lists active Members of a Channel. */
export function handleChannelMembersList(
  request: Request,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.listChannelMembers({
      actingUserId: auth.identity.user.id,
      channelId,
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
  });
}

/** POST /api/channels/:channelId/members — adds an active Member to a Channel (idempotent). */
export function handleChannelMemberAdd(
  request: Request,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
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
      channelId,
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
      case "member_not_active":
        return memberNotActiveResponse();
    }
  });
}

/** DELETE /api/channels/:channelId/members/:userId — removes a Member from a Channel. */
export function handleChannelMemberRemove(
  request: Request,
  ctx: ExecutionContext,
  channelId: string,
  userId: string,
): Promise<Response> {
  return withAuth(request, ctx, async ({ auth, workspace }) => {
    const result = await workspace.removeChannelMember({
      actingUserId: auth.identity.user.id,
      channelId,
      targetUserId: userId,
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
    }
  });
}
