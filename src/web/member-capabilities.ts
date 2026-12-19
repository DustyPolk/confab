import type { MembershipStatus, Role } from "../shared/api";

export interface MemberAdminSubject {
  role: Role;
  status: MembershipStatus;
}

/** The last active Admin cannot be demoted or deactivated; the server refuses it (`last_admin`). */
export function isLastActiveAdmin(member: MemberAdminSubject, activeAdminCount: number): boolean {
  return member.role === "admin" && member.status === "active" && activeAdminCount === 1;
}

export interface MemberAdminCapabilities {
  canPromote: boolean;
  canDemote: boolean;
  canDeactivate: boolean;
  canReactivate: boolean;
}

/** Role and status changes an active Admin may request for one Member; refused ones are not offered. */
export function memberAdminCapabilities(
  member: MemberAdminSubject,
  activeAdminCount: number,
): MemberAdminCapabilities {
  const lastAdmin = isLastActiveAdmin(member, activeAdminCount);
  return {
    canPromote: member.role === "member",
    canDemote: member.role === "admin" && !lastAdmin,
    canDeactivate: member.status === "active" && !lastAdmin,
    canReactivate: member.status === "deactivated",
  };
}
