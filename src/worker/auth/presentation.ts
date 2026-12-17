import { deriveAvatar } from "../../shared/avatar";
import { deriveCapabilities, type AuthSessionResponse } from "../../shared/api";
import type { SessionIdentity } from "../domain/auth";

/**
 * Maps an authenticated identity to the public API session response, adding
 * the derived Avatar and effective capabilities. Never includes password
 * hashes, token hashes, or another User's email.
 */
export function toAuthSessionResponse(identity: SessionIdentity): AuthSessionResponse {
  return {
    user: {
      id: identity.user.id,
      email: identity.user.email,
      handle: identity.user.handle,
      displayName: identity.user.displayName,
      avatar: deriveAvatar(
        identity.user.handle,
        identity.user.displayName,
        identity.user.avatarId,
      ),
      createdAt: identity.user.createdAt,
    },
    membership: identity.membership,
    workspace: identity.workspace,
    generalChannel: identity.generalChannel,
    capabilities: deriveCapabilities(identity.membership.role),
  };
}
