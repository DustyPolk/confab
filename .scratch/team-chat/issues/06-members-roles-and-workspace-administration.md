# 06: Members, roles, and Workspace administration

**What to build:** Admins can manage the Workspace's Members and access: view roles, status, and emails; promote and demote; deactivate and reactivate; generate and accept password-reset links; and rename the Workspace. Every Member gets recognizable derived Avatars, email privacy, and a picker for active Members.

**Blocked by:** 05 — Invitations

**Status:** ready-for-agent

- [ ] Admins can list all Members with email, role, status, and timestamps, and pending invite metadata; non-Admins cannot access Admin member data or emails.
- [ ] Admins can promote a Member to Admin and demote an Admin to Member; the last active Admin cannot be demoted or deactivated; role changes take effect immediately for authorization.
- [ ] Admins can deactivate and reactivate a Membership; deactivation immediately blocks sign-in and data access and revokes all sessions while preserving the User, their authored Messages, and attribution; reactivation restores sign-in and access.
- [ ] Admins can generate a single-use 7-day password-reset link for a Member (returned once, token in fragment); inspecting and accepting the link sets a new password, consumes the token, and revokes all sessions; used, expired, or revoked links are rejected.
- [ ] Active Members have derived initials Avatars and colors from Handle and display name; member picker results include ID, Handle, display name, and Avatar but no emails; Member management UI shows emails only to Admins.
- [ ] An Admin can rename the Workspace, and Members see the updated name; the change persists across restart.
- [ ] Deactivated Users cannot appear as DM or Channel picker targets, and their Handles and emails remain reserved and are never reused.
- [ ] Integration tests cover role changes, last-Admin protection, deactivation/reactivation and session revocation, reset-link lifecycle and session revocation, email privacy, picker data, Avatars, and Workspace rename; Admin, profile, and picker UI are included.
