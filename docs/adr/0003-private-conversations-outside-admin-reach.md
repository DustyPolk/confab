# Private conversations are outside Admin reach

Admins manage Workspace settings, invitations, Memberships, roles, and public channels, but they have no override to read or moderate private channels or DMs they are not members of. Conversation membership is the access boundary; in private channels and DMs, only authors edit or delete their own messages. We chose privacy over Admin god-mode; deactivating a User's Membership remains the Workspace-level remedy for abuse.

## Considered Options

- **Admin god-mode** — Admins could read and moderate every conversation for trust and safety, but that breaks the privacy promise of private channels and DMs.
- **Audit or break-glass access** — a middle ground, but extra machinery and a weaker privacy guarantee for v1.

## Consequences

- Admins cannot moderate content inside private channels or DMs, and there is no break-glass path in v1.
- Admins cannot manage membership of a private channel they are not in; channel members manage it themselves.
- Deactivating a Membership cuts off access to all conversations without deleting the User or their authored Messages.
- Deactivating a Membership also removes the User from every private channel. Reactivation does not restore those seats, because an Admin must not decide who belongs to a private channel: its members add the User again. A private channel whose last member is deactivated is left with no members and can no longer be opened by anyone. DMs cannot be left, so a reactivated User can read their DM history again.
