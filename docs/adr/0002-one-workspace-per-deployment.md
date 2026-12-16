# One Workspace per deployment, with distinct Users and Memberships

Each deployment serves exactly one Workspace. **User** is an authenticated account, while **Membership** is that User's relationship to the Workspace and carries role and active/deactivated status. This matches a self-hosted team installing the app for itself and avoids multi-tenant routing and isolation, while keeping roles and invitations clean and leaving room for multi-workspace support later.

## Considered Options

- **Multi-workspace per deployment** — more Slack-like, but adds tenant routing, cross-workspace accounts, and isolation work before we need it.
- **User == Member** — simpler, but conflates account identity with Workspace role and status and complicates a later multi-workspace move.

## Consequences

- One deployment is one trust and administration domain; Admins and invites are Workspace-scoped.
- Every User has at most one Membership, and an active Membership is what grants access.
