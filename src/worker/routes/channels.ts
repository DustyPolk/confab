import { rejectDisallowedOrigin } from "../auth/origin";
import { authenticateRequest } from "../auth/request";
import { WORKSPACE_INSTANCE_NAME, type Env } from "../env";
import { errorResponse, jsonResponse, readJsonObject, validationErrorResponse } from "../http";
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

const ALLOWED_COLLECTION_METHODS = "GET, POST";
const ALLOWED_ACTION_METHODS = "POST";
const ALLOWED_MEMBER_COLLECTION_METHODS = "GET, POST";
const ALLOWED_MEMBER_ITEM_METHODS = "DELETE";

function forbiddenResponse(): Response {
  return errorResponse(403, "forbidden", "An active Membership is required.");
}

function channelNotFoundResponse(): Response {
  return errorResponse(404, "channel_not_found", "Channel not found.");
}

function generalFixedResponse(): Response {
  return errorResponse(
    403,
    "general_channel_fixed",
    "Membership of #general is automatic and cannot be changed.",
  );
}

function memberRequiredResponse(): Response {
  return errorResponse(
    403,
    "channel_member_required",
    "You must be a member of this Channel to do that.",
  );
}

function memberNotFoundResponse(): Response {
  return errorResponse(404, "member_not_found", "Member not found.");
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
 * /api/channels — GET returns the public Channel directory (including
 * `#general`) with joined status for any active Member; private Channels are
 * never listed. POST creates a public or private Channel and auto-joins its
 * creator.
 */
export async function handleChannels(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method === "GET") {
    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.listPublicChannels({
      actingUserId: authentication.auth.identity.user.id,
    });
    if (result.status === "forbidden") {
      return forbiddenResponse();
    }
    const body: ChannelDirectoryResponse = { channels: result.channels };
    return jsonResponse(body);
  }

  if (request.method === "POST") {
    const originRejection = rejectDisallowedOrigin(request, env);
    if (originRejection !== null) {
      return originRejection;
    }

    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }

    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateCreateChannelInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.createChannel({
      actingUserId: authentication.auth.identity.user.id,
      channelId: generateId("cnv"),
      slug: validation.values.slug,
      visibility: validation.values.visibility,
    });

    switch (result.status) {
      case "created": {
        const responseBody: CreateChannelResponse = { channel: result.channel };
        return jsonResponse(responseBody, { status: 201 });
      }
      case "forbidden":
        return forbiddenResponse();
      case "slug_taken":
        return slugTakenResponse();
    }
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_COLLECTION_METHODS,
  });
}

/**
 * POST /api/channels/:channelId/join — joins a public Channel as an active
 * Member (idempotent). `#general` is refused; private Channels are not
 * self-joinable and return not-found to non-members.
 */
export async function handleChannelJoin(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_ACTION_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_ACTION_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.joinChannel({
    actingUserId: authentication.auth.identity.user.id,
    channelId,
  });
  switch (result.status) {
    case "joined": {
      const body: JoinChannelResponse = { channel: result.channel };
      return jsonResponse(body);
    }
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "general_fixed":
      return generalFixedResponse();
  }
}

/**
 * POST /api/channels/:channelId/leave — leaves a Channel as an active Member
 * and drops access immediately (idempotent for public Channels). `#general`
 * cannot be left, and non-members of private Channels receive not-found.
 */
export async function handleChannelLeave(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_ACTION_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_ACTION_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.leaveChannel({
    actingUserId: authentication.auth.identity.user.id,
    channelId,
  });
  switch (result.status) {
    case "left": {
      const body: LeaveChannelResponse = { channel: result.channel };
      return jsonResponse(body);
    }
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "general_fixed":
      return generalFixedResponse();
  }
}

/**
 * /api/channels/:channelId/members — GET lists the Channel's active Members
 * for any Channel member (ID, Handle, display name, Avatar; never emails).
 * POST adds an active Member for any Channel member; adding is idempotent.
 * `#general` membership changes are refused with `general_channel_fixed`.
 */
export async function handleChannelMembers(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  channelId: string,
): Promise<Response> {
  if (request.method === "GET") {
    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }
    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.listChannelMembers({
      actingUserId: authentication.auth.identity.user.id,
      channelId,
    });
    switch (result.status) {
      case "ok": {
        const body: ChannelMemberListResponse = { members: result.members };
        return jsonResponse(body);
      }
      case "forbidden":
        return forbiddenResponse();
      case "not_found":
        return channelNotFoundResponse();
      case "member_required":
        return memberRequiredResponse();
    }
  }

  if (request.method === "POST") {
    const originRejection = rejectDisallowedOrigin(request, env);
    if (originRejection !== null) {
      return originRejection;
    }

    const authentication = await authenticateRequest(request, ctx);
    if (!authentication.ok) {
      return authentication.response;
    }

    const body = await readJsonObject(request);
    if (!body.ok) {
      return body.response;
    }

    const validation = validateAddChannelMemberInput(body.value);
    if (!validation.ok) {
      return validationErrorResponse(validation.fields);
    }

    const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
    const result = await workspace.addChannelMember({
      actingUserId: authentication.auth.identity.user.id,
      channelId,
      targetUserId: validation.values.userId,
    });
    switch (result.status) {
      case "added": {
        const responseBody: AddChannelMemberResponse = { member: result.member };
        return jsonResponse(responseBody);
      }
      case "forbidden":
        return forbiddenResponse();
      case "not_found":
        return channelNotFoundResponse();
      case "member_required":
        return memberRequiredResponse();
      case "general_fixed":
        return generalFixedResponse();
      case "member_not_found":
        return memberNotFoundResponse();
      case "member_not_active":
        return memberNotActiveResponse();
    }
  }

  return errorResponse(405, "method_not_allowed", "Method not allowed", {
    allow: ALLOWED_MEMBER_COLLECTION_METHODS,
  });
}

/**
 * DELETE /api/channels/:channelId/members/:userId — removes a Member
 * (including the acting Member themselves) from a Channel for any Channel
 * member. Idempotent; `#general` membership changes are refused.
 */
export async function handleChannelMemberItem(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  channelId: string,
  userId: string,
): Promise<Response> {
  if (request.method !== ALLOWED_MEMBER_ITEM_METHODS) {
    return errorResponse(405, "method_not_allowed", "Method not allowed", {
      allow: ALLOWED_MEMBER_ITEM_METHODS,
    });
  }

  const originRejection = rejectDisallowedOrigin(request, env);
  if (originRejection !== null) {
    return originRejection;
  }

  const authentication = await authenticateRequest(request, ctx);
  if (!authentication.ok) {
    return authentication.response;
  }

  const workspace = ctx.exports.Workspace.getByName(WORKSPACE_INSTANCE_NAME);
  const result = await workspace.removeChannelMember({
    actingUserId: authentication.auth.identity.user.id,
    channelId,
    targetUserId: userId,
  });
  switch (result.status) {
    case "removed": {
      const body: RemoveChannelMemberResponse = { removed: result.removed };
      return jsonResponse(body);
    }
    case "forbidden":
      return forbiddenResponse();
    case "not_found":
      return channelNotFoundResponse();
    case "member_required":
      return memberRequiredResponse();
    case "general_fixed":
      return generalFixedResponse();
    case "member_not_found":
      return memberNotFoundResponse();
  }
}
