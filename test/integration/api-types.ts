/** Hand-written API response shapes asserted at the running-application boundary. */

export interface ApiErrorBody {
  error: { code: string; message: string; fields?: Record<string, string> };
}

export interface SessionUser {
  id: string;
  email: string;
  handle: string;
  displayName: string;
  avatar: { initials: string; color: string };
  createdAt: string;
}

export interface SessionMembership {
  role: "admin" | "member";
  status: "active" | "deactivated";
  createdAt: string;
}

export interface SessionWorkspace {
  id: string;
  name: string;
  createdAt: string;
}

export interface SessionGeneralChannel {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

export interface ChannelSummaryBody {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

export interface ChannelDirectoryBody {
  channels: ChannelSummaryBody[];
}

export interface CreateChannelBody {
  channel: ChannelSummaryBody;
}

export interface JoinChannelBody {
  channel: ChannelSummaryBody;
}

export interface LeaveChannelBody {
  channel: ChannelSummaryBody;
}

export interface SessionCapabilities {
  manageWorkspace: boolean;
  manageInvites: boolean;
  manageMembers: boolean;
  moderatePublicChannels: boolean;
  createChannels: boolean;
  joinPublicChannels: boolean;
  startDirectMessages: boolean;
  manageOwnProfile: boolean;
}

export interface SessionBody {
  user: SessionUser;
  membership: SessionMembership;
  workspace: SessionWorkspace;
  generalChannel: SessionGeneralChannel;
  capabilities: SessionCapabilities;
}

export type LoginBody = SessionBody;

export interface LogoutBody {
  loggedOut: boolean;
}

export interface PasswordChangeBody {
  passwordChanged: boolean;
}

export interface SetupStatusBody {
  setupRequired: boolean;
}

export type InviteStatus = "pending" | "used" | "revoked" | "expired";

export interface InviteActorBody {
  id: string;
  handle: string;
  displayName: string;
}

export interface InviteSummaryBody {
  id: string;
  email: string;
  status: InviteStatus;
  createdBy: InviteActorBody;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: InviteActorBody | null;
  revokedAt: string | null;
}

export interface InviteListBody {
  invites: InviteSummaryBody[];
}

export interface CreateInviteBody {
  invite: InviteSummaryBody;
  inviteUrl: string;
}

export interface RevokeInviteBody {
  invite: InviteSummaryBody;
}

export interface InviteInspectBody {
  valid: true;
  email: string;
  workspaceName: string;
  expiresAt: string;
}

export type Role = "admin" | "member";
export type MembershipStatus = "active" | "deactivated";
export type PasswordResetStatus = "pending" | "used" | "revoked" | "expired";

export interface AvatarBody {
  initials: string;
  color: string;
}

export interface MemberDirectoryEntryBody {
  id: string;
  handle: string;
  displayName: string;
  avatar: AvatarBody;
}

export interface MemberDirectoryBody {
  members: MemberDirectoryEntryBody[];
}

export interface ChannelMemberListBody {
  members: MemberDirectoryEntryBody[];
}

export interface AddChannelMemberBody {
  member: MemberDirectoryEntryBody;
}

export interface RemoveChannelMemberBody {
  removed: boolean;
}

export interface DirectMessageSummaryBody {
  counterpart: MemberDirectoryEntryBody;
}

export interface ConversationSummaryBody {
  id: string;
  kind: "channel" | "dm";
  channel: ChannelSummaryBody | null;
  dm: DirectMessageSummaryBody | null;
  lastActivityAt: string | null;
  unreadCount: number;
  unreadMentionCount: number;
}

export interface SendDirectMessageBody {
  conversation: ConversationSummaryBody;
  message: MessageBody;
}

export interface ConversationListBody {
  conversations: ConversationSummaryBody[];
}

export interface MessageAuthorBody {
  id: string;
  handle: string;
  displayName: string;
  avatar: AvatarBody;
}

/** Email-free Member reference carried by one structured Message Mention. */
export type MessageMentionBody = MessageAuthorBody;

export interface ThreadSummaryBody {
  replyCount: number;
  lastReplyAt: string | null;
  lastReplyAuthor: MessageAuthorBody | null;
  version: number;
}

export interface ReactionSummaryBody {
  emoji: string;
  count: number;
  reactors: MessageAuthorBody[];
  reactedByMe: boolean;
}

export interface AttachmentBody {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
}

/** Response of POST /api/attachments: pending Attachment metadata and its expiry. */
export interface UploadAttachmentBody {
  attachment: AttachmentBody;
  expiresAt: string;
}

export interface MessageBody {
  id: string;
  conversationId: string;
  sequence: number;
  author: MessageAuthorBody;
  body: string;
  attachments: AttachmentBody[];
  mentions: MessageMentionBody[];
  clientMessageId: string;
  rootMessageId: string | null;
  thread: ThreadSummaryBody | null;
  reactions: ReactionSummaryBody[];
  reactionsVersion: number;
  /** Viewer-specific Thread participation flag on root Messages; false for Replies. */
  threadParticipant: boolean;
  /** Viewer-specific unread Reply count for participants; 0 for non-participants and Replies. */
  unreadReplyCount: number;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
}

export interface MessageListBody {
  messages: MessageBody[];
  nextCursor: string | null;
  latestSequence: number;
}

export interface SendMessageBody {
  message: MessageBody;
}

/** Response of POST /api/messages/:messageId/reactions and DELETE .../reactions/:emoji. */
export interface ReactionMutationBody {
  message: MessageBody;
}

/** Response of PATCH /api/messages/:messageId and DELETE /api/messages/:messageId. */
export interface MessageMutationBody {
  message: MessageBody;
  rootThread: ThreadSummaryBody | null;
}

export interface ThreadBody {
  root: MessageBody;
  replies: MessageBody[];
  nextCursor: string | null;
  replyCount: number;
  latestSequence: number;
  threadState: ThreadReadStateBody;
}

/** Viewer-specific Conversation read state returned by read endpoints and realtime events. */
export interface ConversationReadStateBody {
  conversationId: string;
  readSequence: number;
  latestSequence: number;
  unreadCount: number;
  unreadMentionCount: number;
}

/** Viewer-specific Thread read state returned by Thread reads and read endpoints. */
export interface ThreadReadStateBody {
  conversationId: string;
  rootMessageId: string;
  participant: boolean;
  readSequence: number | null;
  latestSequence: number;
  unreadReplyCount: number;
  unreadMentionCount: number;
}

/** Response of POST /api/conversations/:conversationId/read. */
export interface ConversationReadBody {
  readState: ConversationReadStateBody;
}

/** Channel context carried by one Mentions-view item (email-free). */
export interface MentionChannelContextBody {
  id: string;
  slug: string;
  visibility: "public" | "private";
  isGeneral: boolean;
  joined: boolean;
}

/** Conversation context carried by one Mentions-view item. */
export interface MentionConversationContextBody {
  id: string;
  kind: "channel" | "dm";
  channel: MentionChannelContextBody | null;
  dm: DirectMessageSummaryBody | null;
}

/** Thread root context carried by Reply Mentions; null for root Mentions. */
export interface MentionThreadContextBody {
  rootMessageId: string;
  rootAuthor: MessageAuthorBody;
  rootExcerpt: string;
  rootDeleted: boolean;
}

/** One direct Mention as returned by GET /api/mentions. */
export interface MentionItemBody {
  messageId: string;
  mentionedAt: string;
  unread: boolean;
  conversation: MentionConversationContextBody;
  thread: MentionThreadContextBody | null;
  message: MessageBody;
}

/** Response of GET /api/mentions. */
export interface MentionListBody {
  mentions: MentionItemBody[];
  nextCursor: string | null;
}

/** Response of POST /api/conversations/:conversationId/threads/:rootMessageId/read. */
export interface ThreadReadBody {
  threadState: ThreadReadStateBody;
}

export interface SendReplyBody {
  message: MessageBody;
  thread: ThreadSummaryBody;
}

export interface PasswordResetSummaryBody {
  id: string;
  userId: string;
  status: PasswordResetStatus;
  createdBy: InviteActorBody;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
}

export interface MemberSummaryBody {
  id: string;
  email: string;
  handle: string;
  displayName: string;
  avatar: AvatarBody;
  role: Role;
  status: MembershipStatus;
  createdAt: string;
  joinedAt: string;
  updatedAt: string;
  passwordReset: PasswordResetSummaryBody | null;
}

export interface AdminMemberListBody {
  members: MemberSummaryBody[];
}

export interface UpdateMemberBody {
  member: MemberSummaryBody;
}

export interface CreatePasswordResetBody {
  reset: PasswordResetSummaryBody;
  resetUrl: string;
}

export interface PasswordResetInspectBody {
  valid: true;
  email: string;
  workspaceName: string;
  expiresAt: string;
}

export interface PasswordResetAcceptBody {
  passwordReset: boolean;
}

export interface WorkspaceBody {
  workspace: SessionWorkspace;
}

export interface UpdateWorkspaceBody {
  workspace: SessionWorkspace;
}
