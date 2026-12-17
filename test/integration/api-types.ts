/**
 * Integration-test API response type aliases derived directly from the shared
 * HTTP contract (`src/shared/api.ts`) so tests stay aligned with zero drift.
 */
import type {
  AddChannelMemberResponse,
  AdminMemberListResponse,
  ApiErrorBody,
  Attachment,
  AuthSessionResponse,
  Avatar,
  Capabilities,
  ChannelDirectoryResponse,
  ChannelMemberListResponse,
  ChannelSummary,
  ConversationListResponse,
  ConversationReadResponse,
  ConversationReadState,
  ConversationSummary,
  CreateChannelResponse,
  CreateInviteResponse,
  CreatePasswordResetResponse,
  DirectMessageSummary,
  InviteActor,
  InviteInspectResponse,
  InviteListResponse,
  InviteStatus,
  InviteSummary,
  JoinChannelResponse,
  LeaveChannelResponse,
  LogoutResponse,
  MemberDirectoryEntry,
  MemberDirectoryResponse,
  MembershipStatus,
  MembershipSummary,
  MemberSummary,
  MentionConversationContext,
  MentionItem,
  MentionListResponse,
  MentionThreadContext,
  Message,
  MessageAuthor,
  MessageListResponse,
  MessageMention,
  MessageMutationResponse,
  PasswordChangeResponse,
  PasswordResetAcceptResponse,
  PasswordResetInspectResponse,
  PasswordResetStatus,
  PasswordResetSummary,
  PublicUser,
  ReactionMutationResponse,
  ReactionSummary,
  RemoveChannelMemberResponse,
  RevokeInviteResponse,
  Role,
  SendDirectMessageResponse,
  SendMessageResponse,
  SendReplyResponse,
  SetupStatusResponse,
  ThreadReadResponse,
  ThreadReadState,
  ThreadResponse,
  ThreadSummary,
  UpdateMemberResponse,
  UpdateWorkspaceResponse,
  UploadAttachmentResponse,
  WorkspaceResponse,
  WorkspaceSummary,
} from "../../src/shared/api";

export type {
  ApiErrorBody,
  InviteStatus,
  MembershipStatus,
  PasswordResetStatus,
  Role,
};

export type SessionUser = PublicUser;
export type SessionMembership = MembershipSummary;
export type SessionWorkspace = WorkspaceSummary;
export type SessionGeneralChannel = ChannelSummary;
export type ChannelSummaryBody = ChannelSummary;
export type ChannelDirectoryBody = ChannelDirectoryResponse;
export type CreateChannelBody = CreateChannelResponse;
export type JoinChannelBody = JoinChannelResponse;
export type LeaveChannelBody = LeaveChannelResponse;
export type SessionCapabilities = Capabilities;
export type SessionBody = AuthSessionResponse;
export type LoginBody = AuthSessionResponse;
export type LogoutBody = LogoutResponse;
export type PasswordChangeBody = PasswordChangeResponse;
export type SetupStatusBody = SetupStatusResponse;

export type InviteActorBody = InviteActor;
export type InviteSummaryBody = InviteSummary;
export type InviteListBody = InviteListResponse;
export type CreateInviteBody = CreateInviteResponse;
export type RevokeInviteBody = RevokeInviteResponse;
export type InviteInspectBody = InviteInspectResponse;

export type AvatarBody = Avatar;
export type MemberDirectoryEntryBody = MemberDirectoryEntry;
export type MemberDirectoryBody = MemberDirectoryResponse;
export type ChannelMemberListBody = ChannelMemberListResponse;
export type AddChannelMemberBody = AddChannelMemberResponse;
export type RemoveChannelMemberBody = RemoveChannelMemberResponse;

export type DirectMessageSummaryBody = DirectMessageSummary;
export type ConversationSummaryBody = ConversationSummary;
export type SendDirectMessageBody = SendDirectMessageResponse;
export type ConversationListBody = ConversationListResponse;

export type MessageAuthorBody = MessageAuthor;
export type MessageMentionBody = MessageMention;
export type ThreadSummaryBody = ThreadSummary;
export type ReactionSummaryBody = ReactionSummary;
export type AttachmentBody = Attachment;
export type UploadAttachmentBody = UploadAttachmentResponse;
export type MessageBody = Message;
export type MessageListBody = MessageListResponse;
export type SendMessageBody = SendMessageResponse;
export type ReactionMutationBody = ReactionMutationResponse;
export type MessageMutationBody = MessageMutationResponse;
export type ThreadBody = ThreadResponse;

export type ConversationReadStateBody = ConversationReadState;
export type ThreadReadStateBody = ThreadReadState;
export type ConversationReadBody = ConversationReadResponse;
export type ThreadReadBody = ThreadReadResponse;

export type MentionChannelContextBody = ChannelSummary;
export type MentionConversationContextBody = MentionConversationContext;
export type MentionThreadContextBody = MentionThreadContext;
export type MentionItemBody = MentionItem;
export type MentionListBody = MentionListResponse;
export type SendReplyBody = SendReplyResponse;

export type PasswordResetSummaryBody = PasswordResetSummary;
export type MemberSummaryBody = MemberSummary;
export type AdminMemberListBody = AdminMemberListResponse;
export type UpdateMemberBody = UpdateMemberResponse;
export type CreatePasswordResetBody = CreatePasswordResetResponse;
export type PasswordResetInspectBody = PasswordResetInspectResponse;
export type PasswordResetAcceptBody = PasswordResetAcceptResponse;
export type WorkspaceBody = WorkspaceResponse;
export type UpdateWorkspaceBody = UpdateWorkspaceResponse;
