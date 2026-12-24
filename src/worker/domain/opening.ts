/**
 * Everything the first screen needs, read in one transaction. It adds no access
 * rule of its own: each part comes from the function behind the route it saves a
 * request to, which checks the acting Member itself. The addressed Conversation
 * is looked up in the Member's own list, so one they can't open is the same as
 * one that does not exist.
 */
import type { AdminResetNotice, OpenedConfab, OpenedConversation } from "../../shared/api";
import { findChannelBySlug } from "../../shared/channels";
import { MESSAGE_PAGE_DEFAULT_LIMIT } from "../../shared/messages";
import { isConversationRoute, type AppRoute } from "../../shared/routes";
import type { SessionDevice } from "../auth/device";
import { authenticateSession, type AuthenticatedSession } from "./auth";
import { readAlertSettings } from "./alert-settings";
import { listChannelMembers, listPublicChannels } from "./channels";
import { listConversations } from "./conversations";
import { listCustomEmoji } from "./custom-emoji";
import { listCustomStatuses } from "./custom-status";
import { listLaterIds } from "./later-list";
import { listDirectoryMembers } from "./members";
import { listMessages } from "./messages";
import { readAdminResetNotice } from "./password-resets";
import { listConversationPins } from "./pins";
import { readScheduledMessageCounts } from "./scheduled-messages";
import type { DomainSqlStorage } from "./sql-storage";
import { getThread } from "./threads";
import { readTwoFactorState } from "./two-factor";

export interface OpenConfabInput {
  /** Null when the visitor brought no session token. */
  tokenHash: string | null;
  device: SessionDevice;
  /** The address being opened. */
  route: AppRoute;
}

export interface OpenConfabResult extends Omit<OpenedConfab, "mark" | "session" | "keepsDeviceCopy"> {
  session: AuthenticatedSession;
  adminReset: AdminResetNotice | null;
}

function readMessages(
  sql: DomainSqlStorage,
  actingUserId: string,
  conversationId: string,
  messageSequence: number | null,
): OpenedConversation["messages"] {
  const result = listMessages(sql, {
    actingUserId,
    conversationId,
    cursor:
      messageSequence === null
        ? { kind: "latest" }
        : { kind: "around", sequence: messageSequence },
    limit: MESSAGE_PAGE_DEFAULT_LIMIT,
  });
  if (result.status !== "ok") {
    return null;
  }
  const { status: _, ...messages } = result;
  return messages;
}

function readThread(
  sql: DomainSqlStorage,
  actingUserId: string,
  conversationId: string,
  rootMessageId: string,
): OpenedConversation["thread"] {
  const result = getThread(sql, {
    actingUserId,
    conversationId,
    rootMessageId,
    beforeSequence: null,
    limit: MESSAGE_PAGE_DEFAULT_LIMIT,
  });
  if (result.status !== "ok") {
    return null;
  }
  const { status: _, ...thread } = result;
  return thread;
}

/** Null without a usable session: unknown, expired, revoked, or of a deactivated Member. */
export function openConfab(
  sql: DomainSqlStorage,
  { tokenHash, device, route }: OpenConfabInput,
  nowMs: number,
): OpenConfabResult | null {
  const session = tokenHash === null ? null : authenticateSession(sql, tokenHash, nowMs, device);
  if (session === null) {
    return null;
  }
  const actingUserId = session.identity.user.id;
  const listed = listConversations(sql, { actingUserId });
  const later = listLaterIds(sql, actingUserId);
  const statuses = listCustomStatuses(sql, actingUserId, nowMs);
  const customEmoji = listCustomEmoji(sql, actingUserId);
  if (
    listed.status !== "ok" ||
    later.status !== "ok" ||
    statuses.status !== "ok" ||
    customEmoji.status !== "ok"
  ) {
    return null;
  }
  const { conversations } = listed;
  const opened: OpenConfabResult = {
    session,
    adminReset: readAdminResetNotice(sql, actingUserId, nowMs),
    twoFactor: readTwoFactorState(sql, { userId: actingUserId, sessionId: session.sessionId }, nowMs),
    conversations: { conversations },
    laterIds: { messageIds: later.messageIds, reminders: later.reminders },
    scheduledMessageCounts: readScheduledMessageCounts(sql, actingUserId),
    customStatuses: { customStatuses: statuses.customStatuses },
    alertSettings: { alertSettings: readAlertSettings(sql, actingUserId) },
    customEmoji: { customEmoji: customEmoji.customEmoji },
    channels: null,
    conversation: null,
  };
  if (!isConversationRoute(route)) {
    return opened;
  }

  const channels = conversations.flatMap(({ channel }) => (channel === null ? [] : [channel]));
  const conversationId =
    route.kind === "dm"
      ? conversations.find(({ kind, id }) => kind === "dm" && id === route.conversationId)?.id
      : route.kind === "home"
        ? channels.find(({ isGeneral }) => isGeneral)?.id
        : findChannelBySlug(channels, route.slug)?.id;
  if (conversationId === undefined) {
    if (route.kind !== "dm") {
      const directory = listPublicChannels(sql, { actingUserId });
      opened.channels = directory.status === "ok" ? { channels: directory.channels } : null;
    }
    return opened;
  }

  const pins = listConversationPins(sql, { actingUserId, conversationId });
  const members =
    route.kind === "dm"
      ? listDirectoryMembers(sql, { actingUserId })
      : listChannelMembers(sql, { actingUserId, channelId: conversationId });
  if (pins.status !== "ok" || members.status !== "ok") {
    return opened;
  }
  const showsMessages = "messageSequence" in route;
  opened.conversation = {
    id: conversationId,
    messages: showsMessages
      ? readMessages(sql, actingUserId, conversationId, route.messageSequence)
      : null,
    members: { members: members.members },
    pins: { pins: pins.pins },
    thread:
      showsMessages && route.threadRootId !== null
        ? readThread(sql, actingUserId, conversationId, route.threadRootId)
        : null,
  };
  return opened;
}
