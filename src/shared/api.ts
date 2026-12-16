/**
 * Shared API response types and pure derivation helpers used by both the
 * Worker and the web client. Keep these aligned with the HTTP contracts.
 */
import type { Avatar } from "./avatar";

export type { Avatar };

export type Role = "admin" | "member";
export type MembershipStatus = "active" | "deactivated";
export type ChannelVisibility = "public" | "private";
export type InviteStatus = "pending" | "used" | "revoked" | "expired";

export interface PublicUser {
  id: string;
  email: string;
  handle: string;
  displayName: string;
  avatar: Avatar;
  createdAt: string;
}

export interface MembershipSummary {
  role: Role;
  status: MembershipStatus;
  createdAt: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  createdAt: string;
}

export interface ChannelSummary {
  id: string;
  slug: string;
  visibility: ChannelVisibility;
  isGeneral: boolean;
  joined: boolean;
}

export interface Capabilities {
  manageWorkspace: boolean;
  manageInvites: boolean;
  manageMembers: boolean;
  moderatePublicChannels: boolean;
  createChannels: boolean;
  joinPublicChannels: boolean;
  startDirectMessages: boolean;
  manageOwnProfile: boolean;
}

/** Response of GET /api/auth/me and POST /api/setup. */
export interface AuthSessionResponse {
  user: PublicUser;
  membership: MembershipSummary;
  workspace: WorkspaceSummary;
  generalChannel: ChannelSummary;
  capabilities: Capabilities;
}

export interface SetupStatusResponse {
  setupRequired: boolean;
}

export interface LogoutResponse {
  loggedOut: true;
}

export interface PasswordChangeResponse {
  passwordChanged: true;
}

/** Admin-visible actor reference attached to invite metadata. */
export interface InviteActor {
  id: string;
  handle: string;
  displayName: string;
}

/**
 * Invite metadata returned to Admins. Never includes raw invite tokens or
 * token hashes; the one-time invite URL is only returned by creation.
 */
export interface InviteSummary {
  id: string;
  email: string;
  status: InviteStatus;
  createdBy: InviteActor;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: InviteActor | null;
  revokedAt: string | null;
}

/** Response of GET /api/admin/invites. */
export interface InviteListResponse {
  invites: InviteSummary[];
}

/** Response of POST /api/admin/invites; the only response that carries a raw invite token. */
export interface CreateInviteResponse {
  invite: InviteSummary;
  inviteUrl: string;
}

/** Response of DELETE /api/admin/invites/:inviteId. */
export interface RevokeInviteResponse {
  invite: InviteSummary;
}

/** Response of POST /api/invites/inspect for a valid pending invite. */
export interface InviteInspectResponse {
  valid: true;
  email: string;
  workspaceName: string;
  expiresAt: string;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** Per-field validation messages for 422 validation responses. */
    fields?: Record<string, string>;
  };
}

/** Effective capabilities derived from the acting Membership's role. */
export function deriveCapabilities(role: Role): Capabilities {
  const isAdmin = role === "admin";
  return {
    manageWorkspace: isAdmin,
    manageInvites: isAdmin,
    manageMembers: isAdmin,
    moderatePublicChannels: isAdmin,
    createChannels: true,
    joinPublicChannels: true,
    startDirectMessages: true,
    manageOwnProfile: true,
  };
}
