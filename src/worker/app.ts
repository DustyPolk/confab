import type { Env } from "./env";
import { errorResponse } from "./http";
import {
  handleAdminMemberItem,
  handleAdminMemberPasswordReset,
  handleAdminMembers,
} from "./routes/admin-members";
import { handleAdminInviteItem, handleAdminInvites } from "./routes/admin-invites";
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMe,
  handleChangePassword,
} from "./routes/auth";
import { handleAttachmentItem, handleAttachmentsCollection } from "./routes/attachments";
import {
  handleChannelJoin,
  handleChannelLeave,
  handleChannelMemberItem,
  handleChannelMembers,
  handleChannels,
} from "./routes/channels";
import { handleConversations } from "./routes/conversations";
import { handleDirectMessageSend } from "./routes/dms";
import { handleHealth } from "./routes/health";
import { handleInviteAccept, handleInviteInspect } from "./routes/invites";
import { handleConversationMessages, handleMessageItem } from "./routes/messages";
import { handleMentions } from "./routes/mentions";
import { handlePasswordResetAccept, handlePasswordResetInspect } from "./routes/password-resets";
import { handleConversationRead, handleThreadRead } from "./routes/read-state";
import { handleMessageReactionItem, handleMessageReactions } from "./routes/reactions";
import { handleRealtime } from "./routes/realtime";
import { handleSetup } from "./routes/setup";
import {
  handleConversationThread,
  handleConversationThreadReplies,
} from "./routes/threads";
import { handleMembers, handleWorkspace } from "./routes/workspace";
import { handleStaticAsset } from "./static-assets";

const ALLOWED_HEALTH_METHODS = "GET";

/**
 * Decodes one path segment for an ID: rejects empty values, malformed
 * percent-encoding, and decoded values that would introduce extra segments.
 */
function decodePathSegment(segment: string | undefined): string | null {
  if (segment === undefined || segment.length === 0) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes("/")) {
    return null;
  }
  return decoded;
}

async function handleApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
): Promise<Response> {
  if (pathname === "/api/health") {
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Method not allowed", {
        allow: ALLOWED_HEALTH_METHODS,
      });
    }
    return handleHealth(ctx);
  }

  if (pathname === "/api/setup") {
    return handleSetup(request, env, ctx);
  }

  if (pathname === "/api/auth/me") {
    return handleAuthMe(request, env, ctx);
  }

  if (pathname === "/api/auth/me/password") {
    return handleChangePassword(request, env, ctx);
  }

  if (pathname === "/api/auth/login") {
    return handleAuthLogin(request, env, ctx);
  }

  if (pathname === "/api/auth/logout") {
    return handleAuthLogout(request, env, ctx);
  }

  if (pathname === "/api/invites/inspect") {
    return handleInviteInspect(request, env, ctx);
  }

  if (pathname === "/api/invites/accept") {
    return handleInviteAccept(request, env, ctx);
  }

  if (pathname === "/api/password-resets/inspect") {
    return handlePasswordResetInspect(request, env, ctx);
  }

  if (pathname === "/api/password-resets/accept") {
    return handlePasswordResetAccept(request, env, ctx);
  }

  if (pathname === "/api/admin/invites") {
    return handleAdminInvites(request, env, ctx);
  }

  if (pathname === "/api/workspace") {
    return handleWorkspace(request, env, ctx);
  }

  if (pathname === "/api/members") {
    return handleMembers(request, env, ctx);
  }

  if (pathname === "/api/channels") {
    return handleChannels(request, env, ctx);
  }

  if (pathname === "/api/attachments") {
    return handleAttachmentsCollection(request, env, ctx);
  }

  if (pathname.startsWith("/api/attachments/")) {
    const encodedAttachmentId = pathname.slice("/api/attachments/".length);
    if (encodedAttachmentId.length === 0 || encodedAttachmentId.includes("/")) {
      return errorResponse(404, "not_found", "Not found");
    }
    const attachmentId = decodePathSegment(encodedAttachmentId);
    if (attachmentId === null) {
      return errorResponse(404, "not_found", "Not found");
    }
    return handleAttachmentItem(request, env, ctx, attachmentId);
  }

  if (pathname.startsWith("/api/dm/")) {
    const rest = pathname.slice("/api/dm/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "messages") {
      const recipientUserId = decodePathSegment(segments[0]);
      if (recipientUserId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleDirectMessageSend(request, env, ctx, recipientUserId);
    }
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname.startsWith("/api/channels/")) {
    const rest = pathname.slice("/api/channels/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "join") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleChannelJoin(request, env, ctx, channelId);
    }
    if (segments.length === 2 && segments[1] === "leave") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleChannelLeave(request, env, ctx, channelId);
    }
    if (segments.length === 2 && segments[1] === "members") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleChannelMembers(request, env, ctx, channelId);
    }
    if (segments.length === 3 && segments[1] === "members") {
      const channelId = decodePathSegment(segments[0]);
      const userId = decodePathSegment(segments[2]);
      if (channelId === null || userId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleChannelMemberItem(request, env, ctx, channelId, userId);
    }
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname.startsWith("/api/conversations/")) {
    const rest = pathname.slice("/api/conversations/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "messages") {
      const conversationId = decodePathSegment(segments[0]);
      if (conversationId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleConversationMessages(request, env, ctx, conversationId);
    }
    if (segments.length === 3 && segments[1] === "threads") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId === null || rootMessageId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleConversationThread(request, env, ctx, conversationId, rootMessageId);
    }
    if (segments.length === 4 && segments[1] === "threads" && segments[3] === "replies") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId === null || rootMessageId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleConversationThreadReplies(request, env, ctx, conversationId, rootMessageId);
    }
    if (segments.length === 2 && segments[1] === "read") {
      const conversationId = decodePathSegment(segments[0]);
      if (conversationId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleConversationRead(request, env, ctx, conversationId);
    }
    if (segments.length === 4 && segments[1] === "threads" && segments[3] === "read") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId === null || rootMessageId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleThreadRead(request, env, ctx, conversationId, rootMessageId);
    }
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname === "/api/conversations") {
    return handleConversations(request, env, ctx);
  }

  if (pathname === "/api/mentions") {
    return handleMentions(request, env, ctx);
  }

  if (pathname.startsWith("/api/messages/")) {
    const rest = pathname.slice("/api/messages/".length);
    const segments = rest.split("/");
    if (segments.length === 3 && segments[1] === "reactions") {
      // /api/messages/:messageId/reactions/:emoji — the emoji is a decoded path
      // segment; the router only rejects malformed/empty/extra-segment paths so
      // the reaction route can return its structured validation error.
      const messageId = decodePathSegment(segments[0]);
      const emoji = decodePathSegment(segments[2]);
      if (messageId === null || emoji === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleMessageReactionItem(request, env, ctx, messageId, emoji);
    }
    if (segments.length === 2 && segments[1] === "reactions") {
      // /api/messages/:messageId/reactions
      const messageId = decodePathSegment(segments[0]);
      if (messageId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleMessageReactions(request, env, ctx, messageId);
    }
    if (segments.length !== 1) {
      return errorResponse(404, "not_found", "Not found");
    }
    const messageId = decodePathSegment(segments[0]);
    if (messageId === null) {
      return errorResponse(404, "not_found", "Not found");
    }
    return handleMessageItem(request, env, ctx, messageId);
  }

  if (pathname === "/api/admin/members") {
    return handleAdminMembers(request, env, ctx);
  }

  if (pathname.startsWith("/api/admin/members/")) {
    const rest = pathname.slice("/api/admin/members/".length);
    const segments = rest.split("/");
    if (segments.length === 1) {
      const userId = decodePathSegment(segments[0]);
      if (userId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleAdminMemberItem(request, env, ctx, userId);
    }
    if (segments.length === 2 && segments[1] === "password-resets") {
      const userId = decodePathSegment(segments[0]);
      if (userId === null) {
        return errorResponse(404, "not_found", "Not found");
      }
      return handleAdminMemberPasswordReset(request, env, ctx, userId);
    }
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname.startsWith("/api/admin/invites/")) {
    const encodedInviteId = pathname.slice("/api/admin/invites/".length);
    if (encodedInviteId.length === 0 || encodedInviteId.includes("/")) {
      return errorResponse(404, "not_found", "Not found");
    }
    let inviteId: string;
    try {
      inviteId = decodeURIComponent(encodedInviteId);
    } catch {
      return errorResponse(404, "not_found", "Not found");
    }
    if (inviteId.length === 0 || inviteId.includes("/")) {
      return errorResponse(404, "not_found", "Not found");
    }
    return handleAdminInviteItem(request, env, ctx, inviteId);
  }

  return errorResponse(404, "not_found", "Not found");
}

/**
 * Worker entry routing. In the production-style config, workerd runs the
 * Worker first for /api, /api/*, /ws, /ws/*, and /assets/*; everything else is
 * served from the built SPA with single-page-application fallback.
 */
export async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return handleApi(request, env, ctx, pathname);
  }

  if (pathname === "/ws") {
    return handleRealtime(request, env, ctx);
  }

  if (pathname.startsWith("/ws/")) {
    return errorResponse(404, "not_found", "Not found");
  }

  if (pathname.startsWith("/assets/")) {
    return handleStaticAsset(request, env);
  }

  if (env.ASSETS !== undefined) {
    return env.ASSETS.fetch(request);
  }

  return errorResponse(404, "not_found", "Not found");
}
