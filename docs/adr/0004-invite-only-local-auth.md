# Invite-only local authentication with server-side sessions

Accounts use email and password plus a unique handle; there is no self-signup, email verification, SMTP, or SSO in v1. A one-time setup page creates the Workspace and first Admin: while no Workspace exists, workerd generates a random setup token at startup and logs it (with the setup URL) to stdout, and the setup page requires it; the token is invalidated and the route closed once the Workspace and first Admin exist. Admins create single-use 7-day invite links and password-reset links and deliver them out of band. Sessions are opaque random tokens in `HttpOnly; SameSite=Lax` cookies (`Secure` in production), stored server-side with a 30-day rolling expiry and revoked on logout or Membership deactivation; CSRF is guarded by SameSite plus Origin checks.

## Considered Options

- **OIDC/SSO from day one** — better for larger organizations, but requires an identity provider and more setup for a self-contained small-team deployment.
- **Email magic links** — require SMTP, which v1 deliberately avoids.
- **Stateless signed sessions** — fewer writes, but immediate revocation and deactivation are harder.

## Consequences

- The operator must read the first-boot logs to obtain the setup token and complete initial setup.
- Invites and password resets depend on an Admin delivering links manually.
- No email verification means Admins vouch for invitee emails; links are single-use and expire after 7 days.
- WebSocket upgrades authenticate with the same session cookie as HTTP requests.

> Partly superseded by [ADR-0008](0008-optional-outbound-email.md): a deployment may now opt in to sending Invites and password resets by email. Without mail settings, everything above still holds.
>
> [ADR-0013](0013-admins-do-not-see-reset-links-when-email-is-on.md) decides that an Admin no longer sees a password reset link when email is on, and that sessions also end 90 days after sign-in is a rule of [the security model](../security-model.md). The session limit is not built yet.
