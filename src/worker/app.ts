import type { Env } from "./env";
import { decodePathSegment, dispatchRoute, notFoundResponse } from "./http";
import {
  handleAdminInviteCreate,
  handleAdminInviteRevoke,
  handleAdminInvitesList,
} from "./routes/admin-invites";
import {
  handleAdminMemberPasswordReset,
  handleAdminMemberUpdate,
  handleAdminMembersList,
} from "./routes/admin-members";
import { handleAttachmentDownload, handleAttachmentUpload } from "./routes/attachments";
import {
  handleAvatarDownload,
  handleAvatarRemove,
  handleAvatarUpload,
} from "./routes/avatars";
import {
  handleAuthLogin,
  handleAuthLogout,
  handleAuthMeGet,
  handleAuthMePatch,
  handleChangePassword,
} from "./routes/auth";
import {
  handleChannelCreate,
  handleChannelJoin,
  handleChannelLeave,
  handleChannelMemberAdd,
  handleChannelMemberRemove,
  handleChannelMembersList,
  handleChannelsList,
} from "./routes/channels";
import { handleConversationsList } from "./routes/conversations";
import { handleDirectMessageSend } from "./routes/dms";
import { handleHealth } from "./routes/health";
import { handleInviteAccept, handleInviteInspect } from "./routes/invites";
import { handleMentionsList } from "./routes/mentions";
import {
  handleConversationMessageSend,
  handleConversationMessagesList,
  handleMessageDelete,
  handleMessageEdit,
} from "./routes/messages";
import {
  handlePasswordResetAccept,
  handlePasswordResetInspect,
} from "./routes/password-resets";
import {
  handleMessageReactionAdd,
  handleMessageReactionRemove,
} from "./routes/reactions";
import { handleConversationRead, handleThreadRead } from "./routes/read-state";
import { handleRealtime } from "./routes/realtime";
import { handleSetupComplete, handleSetupStatus } from "./routes/setup";
import {
  handleConversationThreadGet,
  handleConversationThreadReplySend,
} from "./routes/threads";
import {
  handleMembersList,
  handleWorkspaceGet,
  handleWorkspacePatch,
} from "./routes/workspace";
import { handleSpaAsset, handleStaticAsset } from "./static-assets";

async function handleApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
): Promise<Response> {
  if (pathname === "/api/health") {
    return dispatchRoute(request, env, {
      GET: () => handleHealth(ctx),
    });
  }

  if (pathname === "/api/setup") {
    return dispatchRoute(request, env, {
      GET: () => handleSetupStatus(ctx),
      POST: () => handleSetupComplete(request, env, ctx),
    });
  }

  if (pathname === "/api/auth/me") {
    return dispatchRoute(request, env, {
      GET: () => handleAuthMeGet(request, env, ctx),
      PATCH: () => handleAuthMePatch(request, env, ctx),
    });
  }

  if (pathname === "/api/auth/me/password") {
    return dispatchRoute(request, env, {
      POST: () => handleChangePassword(request, env, ctx),
    });
  }

  if (pathname === "/api/auth/me/avatar") {
    return dispatchRoute(request, env, {
      PUT: () => handleAvatarUpload(request, env, ctx),
      DELETE: () => handleAvatarRemove(request, env, ctx),
    });
  }

  if (pathname.startsWith("/api/avatars/")) {
    const rest = pathname.slice("/api/avatars/".length);
    const segments = rest.split("/");
    if (segments.length === 1) {
      const avatarId = decodePathSegment(segments[0]);
      if (avatarId !== null) {
        return dispatchRoute(request, env, {
          GET: () => handleAvatarDownload(request, env, ctx, avatarId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname === "/api/auth/login") {
    return dispatchRoute(request, env, {
      POST: () => handleAuthLogin(request, env, ctx),
    });
  }

  if (pathname === "/api/auth/logout") {
    return dispatchRoute(request, env, {
      POST: () => handleAuthLogout(request, env, ctx),
    });
  }

  if (pathname === "/api/invites/inspect") {
    return dispatchRoute(request, env, {
      POST: () => handleInviteInspect(request, env, ctx),
    });
  }

  if (pathname === "/api/invites/accept") {
    return dispatchRoute(request, env, {
      POST: () => handleInviteAccept(request, env, ctx),
    });
  }

  if (pathname === "/api/password-resets/inspect") {
    return dispatchRoute(request, env, {
      POST: () => handlePasswordResetInspect(request, env, ctx),
    });
  }

  if (pathname === "/api/password-resets/accept") {
    return dispatchRoute(request, env, {
      POST: () => handlePasswordResetAccept(request, env, ctx),
    });
  }

  if (pathname === "/api/admin/invites") {
    return dispatchRoute(request, env, {
      GET: () => handleAdminInvitesList(request, ctx),
      POST: () => handleAdminInviteCreate(request, env, ctx),
    });
  }

  if (pathname.startsWith("/api/admin/invites/")) {
    const rest = pathname.slice("/api/admin/invites/".length);
    const segments = rest.split("/");
    if (segments.length === 1) {
      const inviteId = decodePathSegment(segments[0]);
      if (inviteId !== null) {
        return dispatchRoute(request, env, {
          DELETE: () => handleAdminInviteRevoke(request, env, ctx, inviteId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname === "/api/workspace") {
    return dispatchRoute(request, env, {
      GET: () => handleWorkspaceGet(request, ctx),
      PATCH: () => handleWorkspacePatch(request, env, ctx),
    });
  }

  if (pathname === "/api/members") {
    return dispatchRoute(request, env, {
      GET: () => handleMembersList(request, ctx),
    });
  }

  if (pathname === "/api/channels") {
    return dispatchRoute(request, env, {
      GET: () => handleChannelsList(request, ctx),
      POST: () => handleChannelCreate(request, env, ctx),
    });
  }

  if (pathname === "/api/attachments") {
    return dispatchRoute(request, env, {
      POST: () => handleAttachmentUpload(request, env, ctx),
    });
  }

  if (pathname.startsWith("/api/attachments/")) {
    const rest = pathname.slice("/api/attachments/".length);
    const segments = rest.split("/");
    if (segments.length === 1) {
      const attachmentId = decodePathSegment(segments[0]);
      if (attachmentId !== null) {
        return dispatchRoute(request, env, {
          GET: () => handleAttachmentDownload(request, env, ctx, attachmentId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname.startsWith("/api/dm/")) {
    const rest = pathname.slice("/api/dm/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "messages") {
      const recipientUserId = decodePathSegment(segments[0]);
      if (recipientUserId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleDirectMessageSend(request, ctx, recipientUserId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname.startsWith("/api/channels/")) {
    const rest = pathname.slice("/api/channels/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "join") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleChannelJoin(request, ctx, channelId),
        });
      }
    }
    if (segments.length === 2 && segments[1] === "leave") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleChannelLeave(request, ctx, channelId),
        });
      }
    }
    if (segments.length === 2 && segments[1] === "members") {
      const channelId = decodePathSegment(segments[0]);
      if (channelId !== null) {
        return dispatchRoute(request, env, {
          GET: () => handleChannelMembersList(request, ctx, channelId),
          POST: () => handleChannelMemberAdd(request, ctx, channelId),
        });
      }
    }
    if (segments.length === 3 && segments[1] === "members") {
      const channelId = decodePathSegment(segments[0]);
      const userId = decodePathSegment(segments[2]);
      if (channelId !== null && userId !== null) {
        return dispatchRoute(request, env, {
          DELETE: () => handleChannelMemberRemove(request, ctx, channelId, userId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname.startsWith("/api/conversations/")) {
    const rest = pathname.slice("/api/conversations/".length);
    const segments = rest.split("/");
    if (segments.length === 2 && segments[1] === "messages") {
      const conversationId = decodePathSegment(segments[0]);
      if (conversationId !== null) {
        return dispatchRoute(request, env, {
          GET: () => handleConversationMessagesList(request, ctx, conversationId),
          POST: () => handleConversationMessageSend(request, ctx, conversationId),
        });
      }
    }
    if (segments.length === 3 && segments[1] === "threads") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId !== null && rootMessageId !== null) {
        return dispatchRoute(request, env, {
          GET: () => handleConversationThreadGet(request, ctx, conversationId, rootMessageId),
        });
      }
    }
    if (segments.length === 4 && segments[1] === "threads" && segments[3] === "replies") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId !== null && rootMessageId !== null) {
        return dispatchRoute(request, env, {
          POST: () =>
            handleConversationThreadReplySend(request, ctx, conversationId, rootMessageId),
        });
      }
    }
    if (segments.length === 2 && segments[1] === "read") {
      const conversationId = decodePathSegment(segments[0]);
      if (conversationId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleConversationRead(request, ctx, conversationId),
        });
      }
    }
    if (segments.length === 4 && segments[1] === "threads" && segments[3] === "read") {
      const conversationId = decodePathSegment(segments[0]);
      const rootMessageId = decodePathSegment(segments[2]);
      if (conversationId !== null && rootMessageId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleThreadRead(request, ctx, conversationId, rootMessageId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname === "/api/conversations") {
    return dispatchRoute(request, env, {
      GET: () => handleConversationsList(request, ctx),
    });
  }

  if (pathname === "/api/mentions") {
    return dispatchRoute(request, env, {
      GET: () => handleMentionsList(request, ctx),
    });
  }

  if (pathname.startsWith("/api/messages/")) {
    const rest = pathname.slice("/api/messages/".length);
    const segments = rest.split("/");
    if (segments.length === 3 && segments[1] === "reactions") {
      const messageId = decodePathSegment(segments[0]);
      const emoji = decodePathSegment(segments[2]);
      if (messageId !== null && emoji !== null) {
        return dispatchRoute(request, env, {
          DELETE: () => handleMessageReactionRemove(request, ctx, messageId, emoji),
        });
      }
    }
    if (segments.length === 2 && segments[1] === "reactions") {
      const messageId = decodePathSegment(segments[0]);
      if (messageId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleMessageReactionAdd(request, ctx, messageId),
        });
      }
    }
    if (segments.length === 1) {
      const messageId = decodePathSegment(segments[0]);
      if (messageId !== null) {
        return dispatchRoute(request, env, {
          PATCH: () => handleMessageEdit(request, ctx, messageId),
          DELETE: () => handleMessageDelete(request, ctx, messageId),
        });
      }
    }
    return notFoundResponse();
  }

  if (pathname === "/api/admin/members") {
    return dispatchRoute(request, env, {
      GET: () => handleAdminMembersList(request, ctx),
    });
  }

  if (pathname.startsWith("/api/admin/members/")) {
    const rest = pathname.slice("/api/admin/members/".length);
    const segments = rest.split("/");
    if (segments.length === 1) {
      const userId = decodePathSegment(segments[0]);
      if (userId !== null) {
        return dispatchRoute(request, env, {
          PATCH: () => handleAdminMemberUpdate(request, env, ctx, userId),
        });
      }
    }
    if (segments.length === 2 && segments[1] === "password-resets") {
      const userId = decodePathSegment(segments[0]);
      if (userId !== null) {
        return dispatchRoute(request, env, {
          POST: () => handleAdminMemberPasswordReset(request, env, ctx, userId),
        });
      }
    }
    return notFoundResponse();
  }

  return notFoundResponse();
}

/**
 * Worker entry routing. In the production-style config, workerd runs the
 * Worker first so every API, WebSocket, static-asset, and SPA response
 * receives consistent routing and baseline security headers.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    return handleApi(request, env, ctx, pathname);
  }

  if (pathname === "/ws") {
    return handleRealtime(request, env, ctx);
  }

  if (pathname.startsWith("/ws/")) {
    return notFoundResponse();
  }

  if (pathname.startsWith("/assets/")) {
    return handleStaticAsset(request, env);
  }

  if (env.ASSETS !== undefined) {
    return handleSpaAsset(request, env);
  }

  return notFoundResponse();
}
