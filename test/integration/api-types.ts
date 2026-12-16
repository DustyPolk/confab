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
