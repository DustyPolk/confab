# Team Chat

A self-hosted, single-Workspace, Slack-style team chat for a small team, built on open-source
[workerd](https://github.com/cloudflare/workerd) with a SQLite-backed Workspace Durable Object and a
React + Vite single-page app. There is no Postgres, MinIO, S3, SMTP, or external CDN; the whole
application is one Worker, one Durable Object, and static assets served by workerd.

> **Current state: tickets 01–05.** The containerized development stack, pinned workerd runtime with
> the Workspace Durable Object and versioned schema migrations, `/api/health`, built SPA serving with
> fallback, black-box test harness, multi-stage production image, hardened production Compose stack
> with Caddy TLS ingress, and safe JSON application logging come from tickets 01–02. Ticket 03 adds
> first-run setup state and token rotation, the token-gated setup API and page, salted password
> hashing, server-side sessions with an HttpOnly/SameSite cookie, the authenticated application shell
> showing the Workspace, Admin identity, and `#general` sidebar, and the identity/session/Channel
> schema foundation. Ticket 04 adds email/password sign-in, sign-out, the profile surface for display
> name and password changes (revoking the User's other sessions), a real `/signin` page, and
> deployment-configurable sign-in and password-change throttling with Origin checks. Ticket 05 adds
> email-bound, single-use, 7-day invitations: Admin invite create/list/revoke endpoints and an
> `/admin/invites` screen, a public `/invite` acceptance page that reads the raw token from the URL
> fragment, invite inspection/acceptance endpoints with automatic `#general` membership and a fresh
> Member session, and deployment-configurable invite throttling with Origin checks. Members and
> roles administration, Channels beyond `#general`, Messages, DMs, Attachments, and realtime
> WebSockets arrive in later tickets: `/ws` returns a structured `501 not_implemented` JSON response,
> and the shell has no composer yet.

## Pinned toolchain

| Piece | Version |
| --- | --- |
| workerd | `1.20261214.1` (npm binary for tests, `cloudflare/workerd` image in production) |
| Node | `26.12.1` Debian trixie slim in containers; host Node 26+ for build/tests |
| pnpm | `12.29.0` (`packageManager` field; `allowBuilds` in `pnpm-workspace.yaml`) |
| React / Vite | `19.3.1` / `8.4.4` |
| TypeScript / Vitest | `7.0.2` / `5.1.2` |
| Playwright (Chromium) | `1.66.0` |
| esbuild | `0.28.2` |

All dependency versions are exact in `package.json` and locked in `pnpm-lock.yaml`.

## Development with Docker (no host Node required)

Prerequisites: Docker Engine with Compose. The development stack runs two containers built from one
development image (`docker/dev.Dockerfile`, Node 26 + pnpm + pinned workerd + esbuild):

- **workerd** serves the Worker in `--watch` mode, bundling TypeScript with esbuild and persisting
  workspace data in the `dev-data` volume.
- **web** runs Vite with HMR on port 5173 and proxies `/api` and `/ws` to `workerd:8787` over the
  private Compose network (workerd is not published to the host).

```sh
# Start the development stack (first run builds the image)
docker compose -f compose.dev.yaml up --build

# Watch workerd logs for the first-run setup URL and token (fresh dev volume):
docker compose -f compose.dev.yaml logs -f workerd

# In another terminal, check the running stack through the Vite port
node scripts/check-dev-stack.mjs   # or: pnpm dev:check
```

Open <http://localhost:5173>. The Vite port is published only on the host loopback interface, and
workerd is not published at all. Source under `src/`, `env/`, and the runtime configs is
bind-mounted, so editing a file does not require a container restart:

- Edit `src/web/**` — Vite hot-replaces the module in the browser (HMR) without a page reload.
- Edit `src/worker/**` — workerd notices the change, rebundles, and restarts the Worker; the Vite
  proxy briefly returns errors while it reloads. Before setup completes, each workerd restart rotates
  the setup token and logs the new one; the old token stops working.
- Edit `env/development.env` — workerd `--watch` reloads with the new bindings.

Things to know:

- **Dependencies are baked into the image.** Re-run `docker compose -f compose.dev.yaml up --build`
  after changing `package.json` or `pnpm-lock.yaml`.
- **Development data** lives in the `dev-data` Docker volume. Reset it with
  `docker compose -f compose.dev.yaml down -v` to return to first-run setup.
- **Stop** the stack with `docker compose -f compose.dev.yaml down` (SIGTERM, graceful workerd exit).
- The development image is not the hardened production image; see
  [Production deployment](#production-deployment-self-hosted) for the multi-stage production image,
  Caddy ingress, and production Compose.
- Host scripts `pnpm dev:worker` and `pnpm dev:web` exist for running both processes directly on a
  host with Node 26+ and `pnpm install` done, but Docker is the normal workflow. With `pnpm dev:worker`,
  the setup log line appears on stdout.

`scripts/check-dev-stack.mjs` verifies the running stack end-to-end through the Vite port: health
(reaching the Workspace DO), the Vite SPA shell with its HMR client, Worker-first JSON routing for
unknown `/api` paths, and that `/ws` upgrades are proxied to workerd.

## First-run setup

A fresh deployment has no Workspace. When the Workspace Durable Object starts, it generates a random
256-bit setup token, stores only its SHA-256 hash in SQLite, and logs one JSON line to stdout:

```json
{"ts":"2026-12-16T17:00:00.000Z","level":"info","event":"setup","msg":"first-run setup required","setupUrl":"http://localhost:5173/setup","setupToken":"setup_…"}
```

- `setupUrl` is built from `APP_URL` at `<APP_URL>/setup`; the request `Host` header is never used.
- The raw setup token is the only secret intentionally written to logs, and only while setup is
  still required. Passwords, session tokens, and token hashes are never logged.
- Restarting the server before setup rotates the token and invalidates the previous one. Once a
  Workspace exists, setup is closed and no setup token is generated or logged.
- Open the setup page, paste the current token, and enter the Workspace name and first Admin's
  email, Handle, display name, and password.
- `POST /api/setup` verifies the token, hashes the password, and **atomically** creates the
  Workspace, the first Admin User with an active Admin Membership, the fixed public `#general`
  Channel with the Admin as a member, and a server-side session. It clears the setup token hash,
  closes setup, sets the session cookie, and returns the signed-in session state; the setup page
  then lands on the application shell.
- Once the Workspace exists, further setup attempts are refused (`409 setup_already_completed`) and
  a restart neither reopens setup nor logs a token. Setup state cannot be used to create a second
  Admin or Workspace.

In production, watch workerd's stdout for the `first-run setup required` event (for example
`docker compose logs workerd | grep "first-run setup required"`), open `APP_URL/setup`, and complete
setup before exposing the deployment publicly. `SESSION_COOKIE_SECURE=false` is available for
local HTTP production-like runs only.

### Setup, session, and profile API

The API is same-origin JSON under `/api`. Errors are structured as
`{ "error": { "code": "machine_code", "message": "Human readable message", "fields"?: { … } } }`.
Invalid input is `422` (`validation_failed` with per-field messages) or `400` (`invalid_json`);
missing/invalid sessions are `401` (`unauthenticated`); disallowed origins are `403`
(`origin_not_allowed`); wrong or stale setup tokens are `403` (`invalid_setup_token`); bad sign-in
credentials are `401` (`invalid_credentials`, generic for wrong password, unknown email, and
deactivated Membership); a wrong current password on password change is `403`
(`invalid_current_password`); unavailable invites (unknown, malformed, used, revoked, or expired
tokens) are a single generic `404` (`invite_unavailable`) that leaks no email or Workspace; non-Admin
access to Admin endpoints is `403` (`forbidden`); closed setup, taken invite emails/Handles, and
non-pending invite revocation are `409`; throttling is `429` (`rate_limited`) with `Retry-After`;
oversized JSON bodies are `413`. No CORS headers are ever sent.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/setup` | Public | Reports `{ "setupRequired": boolean }`; reveals no token or Workspace/user data. |
| `POST /api/setup` | Public while unconfigured | Requires a same-origin `Origin`; is throttled; accepts `setupToken`, `workspaceName`, `email`, `handle`, `displayName`, `password`; creates the Workspace, Admin, session, and `#general` atomically; returns `201` with the session state and `Set-Cookie`. |
| `POST /api/auth/login` | Public | Requires a same-origin `Origin`; is throttled; accepts `email` and `password`; verifies the password for an active Membership and starts a fresh session; returns the session state with `Set-Cookie`. Wrong password, unknown email, and deactivated Membership all return the same generic `401 invalid_credentials` with no cookie. |
| `POST /api/auth/logout` | Active session | Requires a same-origin `Origin`; revokes the current session, clears the session cookie (`Max-Age=0`, keeping `HttpOnly`, `SameSite=Lax`, and `Secure` where applicable), and returns `{ "loggedOut": true }`. Other sessions for the same User stay valid. |
| `GET /api/auth/me` | Active session | Returns the signed-in User, Membership (role/status), Workspace, joined `#general` Channel summary, and effective capabilities; refreshes the rolling session cookie. |
| `PATCH /api/auth/me` | Active session | Requires a same-origin `Origin`; updates `displayName` (1–80 characters); rejects `email`, `handle`, and `password` attempts with per-field `422` errors; returns the refreshed session state and re-issues the rolling cookie. |
| `POST /api/auth/me/password` | Active session | Requires a same-origin `Origin`; is throttled per User; validates `currentPassword` and `newPassword` (12–256 characters), verifies the current password, installs a new salted hash, revokes the User's other sessions, retains and refreshes the current session, and returns `{ "passwordChanged": true }`. |
| `POST /api/invites/inspect` | Public | Requires a same-origin `Origin` and is throttled; accepts `token` only in the JSON body; returns `{ "valid": true, "email", "workspaceName", "expiresAt" }` for a valid pending invite, and the generic `404 invite_unavailable` for every other token. |
| `POST /api/invites/accept` | Public | Requires a same-origin `Origin` and is throttled; accepts `token`, `handle`, `displayName`, and `password` in the body (never an email); creates the User with the invite's bound email, an active Member Membership, `#general` membership, and a fresh session; consumes the invite; returns `201` with the session state and `Set-Cookie`. |
| `GET /api/admin/invites` | Admin | Lists invite metadata and derived status (`pending`, `used`, `revoked`, `expired`) newest-first; never returns raw tokens, token hashes, or invite URLs. |
| `POST /api/admin/invites` | Admin | Requires a same-origin `Origin` and is throttled per Admin; accepts `email`, rejects emails already belonging to a User (`409 email_taken`), and returns `201` with invite metadata plus the one-time `inviteUrl` whose raw token is in the URL fragment. |
| `DELETE /api/admin/invites/:inviteId` | Admin | Requires a same-origin `Origin` and is throttled per Admin; revokes a pending invite (`409 invite_not_pending` for used, revoked, or expired invites; `404 invite_not_found` for unknown ids) and returns the updated metadata. |
| `GET /api/health` | Public | Lightweight liveness check of Worker, Workspace DO, and SQLite storage; no sensitive details. |
| `GET /ws` | Public (placeholder) | Returns `501 not_implemented` until the realtime ticket. |

`POST /api/setup`, `POST /api/auth/login`, `GET /api/auth/me`, `PATCH /api/auth/me`, and
`POST /api/invites/accept` share this session response shape:

```json
{
  "user": {
    "id": "usr_…",
    "email": "ada@example.test",
    "handle": "ada-lovelace",
    "displayName": "Ada Lovelace",
    "avatar": { "initials": "AL", "color": "#0f766e" },
    "createdAt": "2026-12-16T17:00:00.000Z"
  },
  "membership": { "role": "admin", "status": "active", "createdAt": "…" },
  "workspace": { "id": "wsp_…", "name": "Acme Engineering", "createdAt": "…" },
  "generalChannel": {
    "id": "cnv_…",
    "slug": "general",
    "visibility": "public",
    "isGeneral": true,
    "joined": true
  },
  "capabilities": {
    "manageWorkspace": true,
    "manageInvites": true,
    "manageMembers": true,
    "moderatePublicChannels": true,
    "createChannels": true,
    "joinPublicChannels": true,
    "startDirectMessages": true,
    "manageOwnProfile": true
  }
}
```

Behavior and session-response notes:

- Role values are lowercase JSON enums `"admin"` and `"member"`; Membership status is `"active"` or
  `"deactivated"`. Channel visibility is `"public"` or `"private"`. Timestamps are UTC ISO 8601.
- A Channel's ID is its Conversation ID (`cnv_…`).
- `generalChannel` is included in the session response so the ticket 03 shell can render the sidebar
  before the Channel directory and Conversation summary endpoints land in later tickets. Later
  tickets may keep it or switch the shell to the directory/conversation endpoints.
- `PATCH /api/auth/me` accepts only the display name. Handle and email are immutable identity: sending
  `email` or `handle` (or `password`) is rejected with a `422 validation_failed` field error instead
  of being silently ignored, and no update is applied. Successful updates return the refreshed
  session state, including the re-derived Avatar initials.
- `POST /api/auth/me/password` requires the current password; a wrong current password returns
  `403 invalid_current_password` with `fields.currentPassword` and changes nothing. A successful
  change revokes every other session for that User while retaining the current one, and old
  credentials stop working for new sign-ins.
- `POST /api/auth/logout` requires an active session (`401 unauthenticated` otherwise) and a
  same-origin `Origin`. The revoked token is rejected on all later authenticated requests, while
  other devices' sessions for the same User continue to work.
- Unauthenticated visitors to protected client routes are directed to `/signin`; `/signin` routes to
  `/setup` on an unconfigured deployment and to the shell when already signed in. `/invite` is
  public before sign-in (but setup still comes first on an unconfigured deployment), and
  `/admin/invites` is reachable only for Admins.

### Invitation API and flow

Invitations are Admin-created, email-bound, single-use links that expire after 7 days. There is no
self-signup, email delivery, or SMTP: an Admin copies the one-time link and shares it out of band.

- **Creating an invite:** `POST /api/admin/invites` with `{ "email": "…" }` validates and normalizes
  the email, rejects an email that already belongs to any User (active or deactivated) with
  `409 email_taken`, and returns `201`:

  ```json
  {
    "invite": {
      "id": "inv_…",
      "email": "new.member@example.test",
      "status": "pending",
      "createdBy": { "id": "usr_…", "handle": "ada", "displayName": "Ada Lovelace" },
      "createdAt": "2026-12-16T17:00:00.000Z",
      "expiresAt": "2026-12-23T17:00:00.000Z",
      "usedAt": null,
      "usedBy": null,
      "revokedAt": null
    },
    "inviteUrl": "http://localhost:5173/invite#inv_…"
  }
  ```

  `inviteUrl` is built from `APP_URL` (never the request `Host`) and is the only place the raw token
  ever appears. Only the SHA-256 hash of the token is stored. `GET /api/admin/invites` lists
  metadata and derived status newest-first and never returns raw tokens, token hashes, or links.
  `DELETE /api/admin/invites/:inviteId` revokes a pending invite; used, revoked, and expired invites
  cannot be revoked (`409 invite_not_pending`).
  Creating multiple pending invites for the same email is allowed; once one is accepted, the email
  belongs to that User and other pending invites for it fail at acceptance with `409 email_taken`
  (and can be revoked) until they expire.
- **Inspecting an invite:** `POST /api/invites/inspect` accepts `{ "token": "inv_…" }` only in the
  body. A valid pending invite returns `{ "valid": true, "email", "workspaceName", "expiresAt" }`;
  unknown, malformed, used, revoked, and expired tokens all return the identical
  `404 { "error": { "code": "invite_unavailable", "message": "This invite link is invalid or has expired." } }`
  with no email or Workspace name. A token in a query string is ignored, `GET` returns `405`, and
  the response starts no session.
- **Accepting an invite:** `POST /api/invites/accept` accepts `token`, `handle`, `displayName`, and
  `password`. The email is bound by the invite: submitting `email` is rejected with
  `422 validation_failed` and `fields.email`. Handle, display name, and password use the shared
  account rules (12–256 character password); validation errors never echo submitted secrets. The
  route follows Origin → parse/validate → throttle → KDF → DO transaction. The acceptance
  transaction re-checks the pending invite, bound email, and Handle atomically, then creates the
  User with the bound email, an active `member` Membership, `#general` membership, and a fresh
  session (rotating out any session cookie presented on the request), consumes the invite, and
  clears the acceptance throttle window. It returns `201` with the session response (role `member`,
  Admin capabilities false) and `Set-Cookie`.
- **Conflicts and single use:** a taken Handle or email returns `409 handle_taken` or
  `409 email_taken` with a per-field message and leaves the invite pending and usable; concurrent
  acceptances of one invite produce one `201` and one generic `404 invite_unavailable`; concurrent
  acceptances that race for the same Handle or bound email produce one `201` and one `409`. Used,
  revoked, and forged invitations create no User, Membership, or session. Handle and email remain
  reserved forever after creation.
- **Thresholds and expiry:** invite status is derived from timestamps (`used` > `revoked` > `expired`
  > `pending`) using pure expiry helpers with injected time. A valid invite has
  `expiresAt = createdAt + 7 days`; production has no test-only clock, so expiry arithmetic is
  tested in the pure-function seam and integration tests reject used and revoked invites.
- **Client flow:** `/invite` reads the raw token from `window.location.hash`, clears the fragment
  from the address bar, inspects the invite, and shows the bound email and Workspace name before
  collecting Handle, display name, and password. Used, revoked, expired, forged, and missing tokens
  all show the same “Invite unavailable” state with no bound email or Workspace. On success the new
  Member is taken to the authenticated shell. `/admin/invites` (linked from the shell's
  Administration section for Admins, hidden for Members) creates invites, shows and copies the
  one-time link once, lists invite statuses, and revokes pending invites.

## Security parameters and behavior

- **Password hashing:** PBKDF2-HMAC-SHA-256 via Web Crypto, **600,000 iterations** (OWASP 2023
  recommendation), a 16-byte random salt per password, and a 32-byte derived key, stored as
  `pbkdf2-sha256$600000$<salt base64url>$<hash base64url>`. Verification reads the stored parameters
  and compares in constant time, so parameters can be raised later without a schema change. Raw
  passwords are never logged, returned, or passed to the Durable Object; only the encoded hash is.
  Sign-in performs the same PBKDF2 work against a dummy derivation when the email has no User, so
  unknown emails and wrong passwords take comparable time (no account-enumeration timing shortcut).
- **Tokens and IDs:** setup, session, and invite tokens are 256-bit random values (`setup_…`,
  `sess_…`, `inv_…` base64url); entity IDs are 96-bit random values with prefixes (`wsp_`, `usr_`,
  `ses_`, `cnv_`, `inv_`). Only SHA-256 hashes of setup, session, and invite tokens are stored;
  setup-token hashes are compared in constant time, and invite tokens are looked up by their unique
  stored hash. Raw invite tokens exist only in the one-time creation response's URL fragment and are
  never returned by listing, stored, or logged.
- **Session cookie:** `team_chat_session`; `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`
  (30 days), plus `Secure` when `ENVIRONMENT=production`, when `APP_URL` is `https`, or when
  `SESSION_COOKIE_SECURE=true`; `SESSION_COOKIE_SECURE=false` overrides it for local HTTP
  production-like setups. Sessions are server-side records with `created_at`, `last_used_at`,
  `expires_at`, and `revoked_at`. Every authenticated request rolls `last_used_at`/`expires_at`
  30 days forward and re-issues the cookie; expired, revoked, unknown, or deactivated-Membership
  sessions receive `401 unauthenticated`. The raw session token is accepted only from the cookie,
  never from an `Authorization` header.
- **Sign-in and sign-out:** `POST /api/auth/login` verifies email and password for an active
  Membership and creates a **fresh** server-side session, rotated out of any session cookie
  presented on the sign-in request. Wrong passwords, unknown emails, and deactivated Memberships all
  return the same generic `401 invalid_credentials` with no cookie; the dummy PBKDF2 derivation
  keeps unknown-email timing comparable. `POST /api/auth/logout` revokes the current session,
  returns `{ "loggedOut": true }`, and clears the cookie; the old token fails every later request.
- **Profile and password change:** `PATCH /api/auth/me` changes the display name only; Handle and
  email are immutable and rejected if supplied. `POST /api/auth/me/password` verifies the current
  password, installs a new salted hash, revokes all of that User's other sessions immediately, and
  retains the current session. The same `revokeSessionsForUser` domain helper is ready for password
  resets and Membership deactivation in ticket 06. Session revocation never changes the User's
  Messages or identity.
- **CSRF / cross-origin:** every state-changing endpoint (setup, sign-in, sign-out, profile update,
  password change, invite inspection/acceptance, and Admin invite create/revoke) requires an `Origin`
  header exactly matching the `APP_URL` origin; missing, `null`, malformed, or cross-origin values
  are rejected with `403 origin_not_allowed` before any authentication, throttling, or state change.
  No CORS is enabled and `Host` is never trusted.
- **Setup throttling:** fixed-window attempts stored in SQLite (`rate_limit_buckets`), keyed per
  deployment, configured by `SETUP_RATE_LIMIT_MAX` (default `10`) and
  `SETUP_RATE_LIMIT_WINDOW_SECONDS` (default `900`). Rejected origins do not consume attempts;
  denied attempts get `429` with `Retry-After`. Setup checks the token before hashing the password
  so invalid guesses stay cheap.
- **Sign-in throttling:** fixed-window attempts stored in SQLite, keyed per deployment, configured by
  `SIGN_IN_RATE_LIMIT_MAX` (default `10`) and `SIGN_IN_RATE_LIMIT_WINDOW_SECONDS` (default `900`).
  Attempts are counted before password verification, so once the window is exhausted even valid
  credentials receive `429 rate_limited` with `Retry-After` and no cookie. A successful sign-in
  clears the window so ordinary team sign-ins do not consume the guessing budget; validation errors
  and rejected origins consume no attempts.
- **Password-change throttling:** fixed-window attempts stored in SQLite, keyed per User
  (`password_change:<userId>`), configured by `PASSWORD_CHANGE_RATE_LIMIT_MAX` (default `10`) and
  `PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS` (default `900`). Malformed input is rejected before an
  attempt is spent; `429` responses carry `Retry-After` and change nothing. A successful change
  clears that User's window.
- **Invite throttling:** fixed-window attempts stored in SQLite. Invite inspection and acceptance use
  deployment-wide buckets configured by `INVITE_INSPECT_RATE_LIMIT_MAX`/
  `INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS` and `INVITE_ACCEPT_RATE_LIMIT_MAX`/
  `INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` (both default `10` per `900` seconds); Admin invite
  create/revoke use a per-Admin bucket (`admin_invite:<userId>`) configured by
  `ADMIN_INVITE_RATE_LIMIT_MAX`/`ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS` (default `10` per `900`
  seconds). Rejected origins and validation errors consume no attempts. Invalid/unavailable tokens
  and conflicts consume attempts; a valid inspection, a successful acceptance, and a successful
  Admin create/revoke clear the relevant window. Denied attempts return `429 rate_limited` with
  `Retry-After` and change nothing.
- **Request bounds:** JSON API bodies are capped at 16 KiB (`413 payload_too_large`).
- **Secrets in responses:** responses never include password hashes, token hashes, raw setup or
  session tokens (except the one-time startup setup log), or another User's email. The sole raw
  invite token is the one-time `inviteUrl` fragment returned by `POST /api/admin/invites`; Admin
  invite lists and all other responses never include raw invite tokens, hashes, or links.
  `/api/auth/me` returns the caller's own email only. Sign-in failures never reveal whether the email
  exists, whether the password matched a stored hash, or whether a Membership is deactivated;
  unavailable invites all share one generic failure that leaks no bound email or Workspace, and an
  acceptance attempt that supplies an email is rejected without revealing whether it exists.
- **Avatars:** derived deterministically from Handle (color palette) and display name (initials);
  no image is uploaded or stored.
- **Logs:** application logs are JSON lines on stdout with `ts`, `level`, `event`, `msg`, and
  allowlisted context. Passwords, session tokens, request bodies, and raw error messages are never
  logged; sign-in, sign-out, profile, password-change, invite, and Admin invite requests appear only
  as safe request events (method, pathname, status, duration) without emails, passwords, tokens, or
  hashes. Raw invite tokens are carried in URL fragments and POST bodies, never in paths or query
  strings, so they never reach the logger or Caddy access-log URIs. The setup token is logged only
  while setup is required, and `workspace setup completed` logs IDs only. Workerd's own runtime
  logs stay plain text on stderr.

## Production deployment (self-hosted)

The production stack is one Compose command (`compose.yaml`) on a single Linux host: Caddy `2.11.9`
publishes 80/443, manages TLS through automatic HTTPS, compresses responses, writes JSON access
logs, health-checks `/api/health`, and proxies HTTP and WebSocket traffic to a hardened, pinned
`cloudflare/workerd:1.20261214.1` container on a private internal network. workerd serves the
prebundled Worker and built SPA, runs as UID/GID `65532` with a read-only root filesystem, dropped
capabilities, a named `/data` volume, and a read-only env file; there is no external database,
object store, SMTP, CDN, or managed service. Caddy does not serve the SPA.

```sh
cp env/production.env.example env/production.env   # edit APP_URL, TEAM_CHAT_DOMAIN, TEAM_CHAT_ACME_EMAIL
docker compose up -d --build
pnpm smoke:production                             # optional production-like verification
```

See [docs/deployment.md](docs/deployment.md) for deployment configuration, required environment
variables, TLS/DNS/port requirements, local Caddy internal-CA and plain-HTTP equivalents,
hardening, logging, health checks, and operations. Live WebSocket verification through Caddy lands
with ticket 10; backups, restore, and upgrades with ticket 18.

## Runtime configuration and routing

- **Worker name:** fixed and stable as `team-chat` in both `wrangler.jsonc` and `wrangler.dev.jsonc`,
  because Durable Object namespace keys include the Worker name. Keep both configs in sync.
- **Configuration:** workerd does not read `.env` or `.dev.vars`; bindings come from the file passed
  with `--env-file`. `env/development.env` sets `APP_URL=http://localhost:5173`,
  `ENVIRONMENT=development`, and the default setup, sign-in, password-change, and invite throttling
  values. The test harness writes a per-run env file with
  `APP_URL=http://127.0.0.1:<random port>`, `ENVIRONMENT=test`, and any per-test overrides.
  `env/production.env.example` is the production template; see
  [docs/deployment.md](docs/deployment.md) for Caddy/Compose variables.
- **Environment bindings:**

  | Binding | Required | Default | Purpose |
  | --- | --- | --- | --- |
  | `APP_URL` | Yes for setup, invite links, and Origin checks | — | Sole source of absolute links (setup and invite URLs) and the allowed Origin. `scheme://host[:port]` only. |
  | `ENVIRONMENT` | No | — | `production` marks session cookies `Secure` by default. |
  | `SESSION_COOKIE_SECURE` | No | derived | `true`/`false` override for the session cookie `Secure` flag. |
  | `SETUP_RATE_LIMIT_MAX` | No | `10` | Setup attempts allowed per window (positive integer). |
  | `SETUP_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Setup throttling window length in seconds. |
  | `SIGN_IN_RATE_LIMIT_MAX` | No | `10` | Sign-in attempts allowed per window, per deployment (positive integer). |
  | `SIGN_IN_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Sign-in throttling window length in seconds. |
  | `PASSWORD_CHANGE_RATE_LIMIT_MAX` | No | `10` | Password-change attempts allowed per window, per User (positive integer). |
  | `PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Password-change throttling window length in seconds. |
  | `INVITE_INSPECT_RATE_LIMIT_MAX` | No | `10` | Invite inspection attempts allowed per window, per deployment (positive integer). |
  | `INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Invite inspection throttling window length in seconds. |
  | `INVITE_ACCEPT_RATE_LIMIT_MAX` | No | `10` | Invite acceptance attempts allowed per window, per deployment (positive integer). |
  | `INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Invite acceptance throttling window length in seconds. |
  | `ADMIN_INVITE_RATE_LIMIT_MAX` | No | `10` | Admin invite create/revoke attempts allowed per window, per Admin (positive integer). |
  | `ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Admin invite throttling window length in seconds. |

  Invalid throttling values fall back to the defaults. Sign-in, password-change, and invite
  thresholds are ordinary deployment settings; tests set env values rather than using any test
  bypass, and no test-only session or invite clock exists. Successful sign-in/password changes,
  valid invite inspection, successful invite acceptance, and successful Admin invite create/revoke
  clear the relevant window so ordinary use does not count against the guessing budget. If
  `APP_URL` is missing, origin checks fail closed and the setup log line has
  `"setupUrl": null` alongside a JSON error log event.
- **Production-style config (`wrangler.jsonc`):** `no_bundle: true` with the prebundled
  `dist/worker/index.js`, and experimental static assets from `dist/web` with
  `not_found_handling: "single-page-application"`. Worker-first routes are `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Unknown `/api` and `/ws` paths never fall through to SPA HTML. `/invite`
  and `/admin/invites` are ordinary SPA paths handled by the existing single-page-application
  fallback, so no Worker-first config change is needed; raw invite tokens travel in the URL
  fragment, which is never sent to the server, and in POST bodies, which are never logged.
- **Static caching:** `/assets/*` is Worker-first so hashed Vite assets get
  `Cache-Control: public, max-age=31536000, immutable` and a missing asset returns 404 instead of the
  SPA fallback HTML. `index.html` and SPA fallback responses are served by workerd with revalidation
  (`Cache-Control: public, max-age=0, must-revalidate`).
- **Migrations:** the Workspace DO creates `schema_migrations`, reads the highest applied version,
  and applies pending migrations from `MIGRATIONS` inside one `transactionSync` when it starts.
  Migration 1 creates `app_meta`; migration 2 creates the identity, session, and Channel
  foundation:
  - `setup_state` — singleton row with the current setup token hash, issue time, and completion
    time. Whether a Workspace exists is derived from `workspace`.
  - `workspace` — singleton row (`singleton = 1`, opaque `id`, name, timestamps).
  - `users` — unique lowercase `email` and `handle`, `display_name`, `password_hash`, timestamps.
    Triggers make `email`/`handle` immutable and forbid hard deletion.
  - `memberships` — one row per User (`user_id` primary key) with `role` in `admin|member` and
    `status` in `active|deactivated`. The at-least-one-active-Admin invariant is enforced in
    application transactions.
  - `sessions` — `id`, `user_id`, unique `token_hash`, `created_at`, `last_used_at`, `expires_at`,
    `revoked_at`, plus indexes for user and expiry.
  - `conversations` — shared identity for Channels/DMs (`kind` in `channel|dm`, monotonic
    `last_sequence` counter, timestamps; id/kind immutable).
  - `channels` — `conversation_id` primary key, unique lowercase slug (1–50 `[a-z0-9-]`),
    `visibility` in `public|private`, `is_general` marker. Constraints require `general` to be the
    single public `#general` Channel; triggers forbid updates and deletes.
  - `channel_members` — `(conversation_id, user_id)` access records; a trigger forbids removing
    `#general` membership.
  - `rate_limit_buckets` — fixed-window throttling state.

  Migration 3 adds invitations:
  - `invites` — `id`, unique lowercase `email`, unique `token_hash`, `created_by` Admin reference,
    `created_at`, `expires_at`, `used_at`/`used_by`, and `revoked_at`/`revoked_by`. Checks pair
    consumption/revocation metadata and forbid an invite being both used and revoked; triggers keep
    identity fields immutable, make used/revoked invites terminal, and forbid deletion. Indexes
    cover email, expiry, and listing order. Status is derived from timestamps rather than stored.

  Later tickets append migrations 4+ to `MIGRATIONS`; the `schema_migrations` runner, downgrade
  refusal, and health storage-version check stay unchanged. workerd never migrates stored state
  itself.
- **Self-contained SPA:** React, styles, and the SVG favicon are bundled or served from the same
  origin. There are no third-party fonts, scripts, CDNs, analytics, or runtime external requests.
  The setup page, real sign-in page, public `/invite` acceptance page, `/admin/invites` screen,
  shell, and profile dialog use semantic landmarks (`header`, `nav`, `main`, `dialog`), labelled
  controls, visible focus, `aria-invalid`/described field errors, loading/success/error states, and
  a responsive layout for desktop and mobile widths. The invite page shows the bound email and
  Workspace name read-only and collects Handle, display name, and password; the Admin invitations
  screen creates invites, displays and copies the one-time link once, lists statuses, and revokes
  pending invites. The signed-in header shows the User's Avatar, display name, Handle, role, a
  profile button, and a sign-out control; the sidebar shows `#general` and, for Admins only, the
  Administration link to Invites; the profile surface shows Handle/email read-only and edits display
  name and password.
- **Data directory:** workerd stores the Workspace DO's SQLite database under
  `<data-dir>/team-chat-Workspace/` and local R2 objects under `<data-dir>/r2/` once attachments
  land. Backups and restores copy the whole data directory while workerd is stopped.
- **Production configuration and hardening:** `compose.yaml` passes `env/production.env` read-only
  to workerd and Caddy, runs workerd non-root (UID/GID `65532`) with a read-only root filesystem,
  `cap_drop: ALL`, no published ports, a named `/data` volume, and a 30s stop grace period on an
  internal backend network. Caddy terminates TLS, proxies HTTP and WebSockets, compresses responses,
  writes JSON access logs, and actively probes `/api/health`. Details, required variables, TLS
  requirements, local internal-CA/HTTP verification, and operations are in
  [docs/deployment.md](docs/deployment.md).
- **Logging:** application logs are JSON lines on stdout written by `src/worker/logging.ts`
  (request and safe error events) plus the setup lifecycle events from the Workspace DO. They never
  include query strings, headers, cookies, request bodies, raw error messages, or
  Message/Attachment content, invite tokens or hashes, or invitee emails; the setup token is the
  sole deliberate exception while setup is required. Invite tokens reach the API only in POST
  bodies and the SPA only in URL fragments, so they never appear in request paths, Caddy access-log
  URIs, or application logs. workerd runtime logs stay plain text on stderr; Caddy access/runtime
  logs are JSON with request and response headers stripped.

## Build and tests

Tests and builds run with host Node 26+ and pnpm (`pnpm install`), or in any Node 26 container with
the repository mounted. They do not use the Vite dev server: integration tests and the browser smoke
run the **production-style built app** (prebundled Worker + built SPA) under the pinned workerd
binary.

```sh
pnpm install
pnpm exec playwright install chromium   # one-time: Chromium for the browser smoke

pnpm build          # dist/web (SPA) + dist/worker/index.js (prebundled Worker)
pnpm typecheck      # worker, web, node/test, and browser test projects
pnpm test           # Vitest: pure units, harness self-tests, and running-app integration
pnpm test:unit      # narrow pure-function unit tests only (no build needed)
pnpm test:e2e       # Playwright Chromium smoke against the built SPA served by workerd
pnpm test:all       # Vitest + Playwright
pnpm smoke:production  # Docker production stack smoke (needs Docker + free loopback 80/443)
```

Vitest and Playwright build the app in their global setup before running; set
`TEAM_CHAT_SKIP_BUILD=1` to reuse an existing `dist/` (useful when iterating on tests).

`pnpm smoke:production` builds the real multi-stage production image, runs workerd + Caddy locally
with Caddy's internal CA for `localhost`, verifies image/container hardening, TLS, HTTP→HTTPS
redirect, SPA and asset compression, Worker-first routing, WebSocket upgrade proxying, Caddy and
application JSON logs, active health checks with 503 failover/recovery, and `/data` persistence
across a graceful restart, then removes all containers, volumes, networks, and temporary files.

### Test seams and the black-box harness

Only two seams are tested:

1. **The running application boundary.** `test/harness/` builds the app, launches the pinned native
   workerd binary on an OS-assigned random port with a fresh temporary data directory, an env file,
   and captured stdout/stderr, waits for `/api/health`, and cleans up process, port, and temporary
   directory afterwards. It provides a cookie-jar HTTP client (`HttpClient`/`CookieJar`), a WebSocket
   client (`connectWebSocket`/`AppWebSocket`), unique identifier helpers, bounded polling
   (`pollUntil`), and first-run setup helpers: `waitForSetupInfo` parses the setup URL and token from
   the startup log line, and `completeFirstRunSetup` drives the real setup API. Invite helpers
   (`createInvite`, `acceptInvite`, `extractInviteToken`, `joinViaInvite`) drive the real Admin and
   public invite APIs and read the raw token only from the returned URL fragment. Tests interact
   only through HTTP, WebSocket upgrades, the browser, startup logs, and process/data-directory
   lifecycle. There are no storage or network mocks and no direct Durable Object, SQLite, or R2
   state access.
2. **Narrow pure functions.** `test/unit/` covers deterministic, dependency-free helpers: validation
   rules (including sign-in, profile-update, password-change, and invite create/accept validation),
   Avatar derivation, capabilities, config resolution (including setup, sign-in, password-change,
   and invite throttling and invite URL fragment links), token/ID/encoding helpers, invite
   expiry/status helpers and invite-fragment parsing with injected time, PBKDF2 known vectors and
   hash-encoding, session expiry/rolling/cookie helpers with injected time, fixed-window rate-limit
   arithmetic with injected time, the migration planner, and the safe logging event
   builders/sanitizers in `src/worker/logging.ts`.

`test/harness/*.test.ts` also self-tests the harness against local test servers and processes (cookie
jar round-trips, WebSocket headers/messages, log capture, polling, isolation and cleanup).

Coverage in these tickets:

- `test/unit/migrations.test.ts` — migration planning, definitions, and downgrade refusal.
- `test/unit/validation.test.ts` — Workspace/display name, email, Handle, password rules and
  boundaries, setup-form validation, sign-in input validation (no creation-length rule on sign-in,
  no value echo), profile-update validation (immutable Handle/email/password rejection, display-name
  rules), password-change validation (current password required, new password 12–256), and invite
  create/token/accept validation (email override rejection, required token, Handle/display-name/
  password rules), all without echoing submitted secrets.
- `test/unit/password.test.ts` — PBKDF2-HMAC-SHA-256 published vectors, hash encoding/decoding,
  random salting, verification, and recorded parameters.
- `test/unit/tokens.test.ts` — base64url, token/ID formats, SHA-256 vectors, constant-time compare.
- `test/unit/invites.test.ts` — invite token generation and SHA-256 hashing, 7-day expiry and
  status derivation with injected time (pending/used/revoked/expired precedence), use/pending
  checks, `/invite` + `/admin/invites` paths, and fragment link building/parsing.
- `test/unit/session.test.ts` — 30-day rolling expiry, revocation/expiry checks with injected time,
  cookie attributes, cookie parsing, and cookie-clearing header.
- `test/unit/rate-limit.test.ts` — fixed-window allow/deny, Retry-After rounding, window reset, and
  invalid-limit rejection with injected time.
- `test/unit/config.test.ts` — `APP_URL` origin/URL resolution, Origin allowlist, cookie `Secure`
  resolution, invite URL fragment links, and setup, sign-in, password-change, and invite
  (inspect/accept/Admin) throttling config defaults, overrides, independence, and invalid-value
  fallback.
- `test/unit/avatar.test.ts`, `test/unit/capabilities.test.ts` — deterministic Avatar initials/color
  and role capabilities.
- `test/unit/logging.test.ts` — JSON log event shapes, path/query/method sanitization, error
  message exclusion, status-to-level mapping, and safe handling of handler/log-sink failures.
- `test/integration/setup.test.ts` — fresh-start setup token logging, token rotation and stale-token
  rejection across restarts, hash-only storage (data-directory scan), Origin/CORS rejection,
  throttle defaults/config/recovery, missing/invalid/oversized bodies, field validation, atomic
  setup completion (including a concurrent-request race), `#general` creation and Admin membership,
  closed-setup replay refusal, restart persistence, boundary/unicode values, production `Secure`
  cookie and override, and no secret leakage in logs or storage.
- `test/integration/auth.test.ts` — unauthenticated/invalid-session rejection, `/api/auth/me`
  identity payload and rolling cookie refresh, cookie-only authentication (no bearer header),
  method handling (`GET, PATCH`), sign-in for an active Membership with a fresh session cookie,
  email case/whitespace normalization, rotation of a presented session cookie, identical generic
  failures for wrong passwords and unknown emails (including no-cookie/no-session behavior and
  comparable PBKDF2 timing), pre-setup generic failure, sign-in input/JSON/method validation,
  Origin/CORS rejection without consuming throttling, configured sign-in throttling with
  `Retry-After` and reset on success, production `Secure` cookies for sign-in and sign-out,
  sign-out revocation/cookie clearing/replay rejection/multi-session isolation, and no secret,
  email, or Workspace leakage in responses or logs.
- `test/integration/profile.test.ts` — display-name updates with refreshed session/Avatar and
  immutable Handle/email rejection, boundary/unicode names, restart persistence, display-name
  validation, session/Origin/JSON bounds, password change with current-password verification,
  retained current session and immediate revocation of other sessions, old-vs-new credential
  behavior, hash-only storage and restart persistence, wrong-current-password no-op, password
  validation, session/Origin/JSON bounds, and configured per-User password-change throttling with
  `Retry-After` and reset on success.
- `test/integration/invites.test.ts` — Admin invite create/list/revoke (one-time fragment link,
  newest-first metadata, no raw tokens/hashes on list, email normalization and existing-User
  rejection, validation/JSON/method bounds, Admin-only 401/403, Origin checks, per-Admin throttling
  with reset and 429); public inspect/accept (bound email + Workspace for valid pending invites;
  byte-identical generic failure for unknown/malformed/used/revoked invites with no email leak;
  Origin checks; inspection and acceptance throttling defaults/config/reset; input validation,
  JSON/method bounds, email-override rejection, Handle/email conflicts, atomic same-invite,
  same-Handle, and same-email races; used/revoked/forged rejection with no account or session;
  no self-signup path; pre-setup rejection; session cookie/role/capabilities, `#general`
  auto-join, session rotation, and production `Secure` cookie; token absence from GET paths,
  query strings, logs, and the data directory with hash-only storage and restart persistence).
- `test/integration/logging.test.ts` — application JSON request logs on stdout with workerd runtime
  logs remaining plain text on stderr, and no query strings, cookies, Authorization headers, or
  request bodies (canary values) in any log stream.
- `test/integration/health-and-spa.test.ts` — `/api/health` liveness through the real Workspace DO and
  SQLite, no sensitive details in responses, fixed Worker name / SQLite state under the fresh data
  directory, SPA index + fallback, hashed-asset caching and missing-asset 404, Worker-first `/api`
  and `/ws` routing, method handling (unchanged from ticket 01).
- `test/harness/app.test.ts`, `test/harness/helpers.test.ts`, `test/harness/clients.test.ts` —
  harness self-tests (startup/stop/restarts, polling, log capture, IDs, cookie jar, HTTP/WS clients;
  unchanged from ticket 01).
- `test/browser/smoke.spec.ts` — **updated from ticket 01:** the placeholder status page was
  replaced by the setup-first SPA, so the smoke now verifies that an unconfigured deployment lands
  on the setup page, that client-side routes load through SPA fallback and redirect to setup, and
  that the setup page renders at a mobile viewport without overflow. `/api/health` coverage remains
  in the integration suite.
- `test/browser/setup-and-shell.spec.ts` — end-to-end setup journey in Chromium (client validation,
  rejected setup token, successful setup, shell with Workspace/Admin/Avatar/`#general`, reload
  persistence, closed setup, no third-party requests/console errors), unauthenticated redirects to
  sign-in without Workspace leakage, and mobile-width setup + shell rendering.
- `test/browser/sign-in-and-profile.spec.ts` — `/signin` → `/setup` redirect on an unconfigured
  deployment; sign-in client validation, generic failure with no cookie, success into the shell,
  HttpOnly/SameSite cookie, reload persistence, signed-in `/signin` redirect, and sign-out to
  `/signin` with protected routes closed; profile dialog display-name validation/update/avatar and
  persistence, wrong-current-password and short-new-password errors, successful password change,
  and sign-in only with the new password; mobile-width sign-in and profile dialog with no
  horizontal overflow; no third-party requests or unexpected console errors.
- `test/browser/invites.spec.ts` — Admin creates an invite, copies the one-time link, sees pending
  metadata, reloads (link gone), revokes it, and sees the revoked status; a second browser context
  opens the invite link, sees the bound email and Workspace, gets client and server Handle errors,
  accepts, and lands in the shell as a Member with an HttpOnly/SameSite session; Members see no
  Administration navigation and are redirected away from `/admin/invites`; bad, used, revoked, and
  token-less invite links show one generic unavailable state with no email/Workspace leak; mobile
  widths have no horizontal overflow and no third-party requests or unexpected console errors.
- `scripts/smoke-production.mjs` — production image, Compose/container hardening, Caddy TLS/ingress,
  compression, JSON logs and header stripping, active health checks and failover, and data
  persistence (run with `pnpm smoke:production`).

## Project layout

```
src/
  shared/                    pure helpers shared by worker, web, and tests
    validation.ts            field rules; setup, sign-in, profile-update, password-change, and invite validation
    avatar.ts                deterministic initials + handle-derived color
    api.ts                   API response types, invite metadata/inspect responses, capabilities
    invite-link.ts           /invite + /admin/invites paths and URL-fragment token helpers
  worker/                    Worker + Workspace Durable Object (TypeScript)
    index.ts                 Worker entry; exports default fetch and Workspace DO class
    app.ts                   Worker-first routing (/api, /ws, /assets)
    routes/health.ts         GET /api/health (Worker, Workspace DO, SQLite)
    routes/setup.ts          GET/POST /api/setup
    routes/auth.ts           login, logout, GET/PATCH /api/auth/me, password change
    routes/invites.ts        POST /api/invites/inspect and /api/invites/accept
    routes/admin-invites.ts  Admin GET/POST /api/admin/invites and DELETE /api/admin/invites/:id
    config.ts                APP_URL origin/links, cookie Secure, setup/sign-in/password-change/invite throttling config
    rate-limit.ts            pure fixed-window rate-limit arithmetic
    security/tokens.ts       opaque tokens/IDs, base64url, SHA-256 hashing, constant-time compare
    security/password.ts     PBKDF2-HMAC-SHA-256 hashing/verification, parameter encoding, dummy verification
    auth/session.ts          session expiry/rolling helpers and cookie build/parse
    auth/invite.ts           invite lifetime, expiry, and status derivation helpers
    auth/admin.ts            Admin-only request authentication guard
    auth/origin.ts           same-origin guard for state-changing requests
    auth/request.ts          cookie session authentication (identity + session id) for protected routes
    auth/presentation.ts     identity → public session response mapping
    domain/setup.ts          setup state, attempt gate, atomic completion transaction
    domain/auth.ts           session validation/sign-in/revocation, display-name + password changes, identity reads
    domain/invites.ts        invite create/list/revoke/inspect/accept transactions and validation
    domain/rate-limit.ts     persisted fixed-window buckets, sign-in, password-change, invite, and Admin invite keys
    static-assets.ts         /assets/*: immutable caching, 404 for missing hashed assets
    workspace.ts             Workspace DO: single writer, SQLite, migrations, setup/auth/invite RPCs
    migrations.ts            versioned migration definitions + pure migration planner
    http.ts                  structured JSON responses/errors, bounded JSON body parsing
    env.ts                   Env bindings + Workspace instance name
    logging.ts               safe JSON application logging + request/error wiring
  web/                       React + Vite SPA (root for Vite)
    index.html, main.tsx, App.tsx, router.ts, api.ts
    SetupPage.tsx, SignInPage.tsx, InvitePage.tsx, AdminInvitesPage.tsx, AppShell.tsx, ProfileDialog.tsx,
    styles.css, public/favicon.svg
test/
  harness/                   black-box app harness (app lifecycle, HTTP, WS, logs, polling, IDs, setup, invites)
  unit/                      pure-function unit tests
  integration/               running-app boundary tests (+ api-types, data-dir scan helpers)
  browser/                   Playwright Chromium smoke, setup/shell, sign-in/profile, and invites tests
  global-setup.ts            builds the app before Vitest runs
scripts/
  build.mjs                  Vite SPA build + esbuild Worker bundle
  check-dev-stack.mjs        verifies a running Compose dev stack through the Vite port
  smoke-production.mjs       production image/Compose/TLS/logs/health smoke
docker/dev.Dockerfile        development image (Node 26 + pnpm + pinned workerd + esbuild)
docker/production.Dockerfile multi-stage production image (Node 26 build + pinned workerd runtime)
docker/Caddyfile             production TLS ingress, compression, JSON logs, active health checks
compose.dev.yaml             containerized development stack (workerd watch + Vite HMR)
compose.yaml                 production stack (hardened workerd + Caddy on private networks)
wrangler.jsonc               production-style workerd config (built assets, no_bundle)
wrangler.dev.jsonc           development workerd config (TypeScript main, watch-mode bundling)
env/development.env          development bindings passed to workerd with --env-file
env/production.env.example   production configuration template (copy to gitignored env/production.env)
docs/deployment.md           production deployment, TLS, hardening, logging, and operations
```

## Development status and next tickets

In scope for tickets 01–05 and done here: containerized Vite HMR + workerd watch development stack,
pinned workerd with fixed Worker name and SQLite Workspace DO, migration runner foundation, built
SPA served by workerd with SPA fallback, `/api/health`, black-box test harness, Vitest and Playwright
configuration with unit/integration/browser tests, multi-stage production image, hardened production
Compose stack with Caddy TLS ingress and active health checks, safe JSON application logging, a
production-like Docker smoke, first-run setup state, startup setup URL/token logging, restart token
rotation, token-gated setup API and page, Workspace/Admin/session/`#general` atomic creation, setup
closure and replay refusal, PBKDF2-SHA-256 password hashing, server-side sessions with rolling
HttpOnly/SameSite cookies, `/api/auth/me`, Origin checks and setup throttling, the
identity/session/Channel schema migration, authenticated shell with sidebar, and its black-box plus
browser tests. Ticket 04 adds email/password sign-in with generic enumeration-safe failures and
fresh sessions, sign-out with session revocation and cookie clearing, `PATCH /api/auth/me` for the
display name with immutable Handle/email, `POST /api/auth/me/password` with current-password
verification and other-session revocation, the real sign-in page, the profile dialog and header
sign-out control, deployment-configurable sign-in and per-User password-change throttling, and the
corresponding unit, black-box integration, and Chromium browser coverage. Ticket 05 adds migration 3
(`invites`, hashed tokens, derived statuses), pure invite lifetime/link/token helpers, Admin invite
create/list/revoke endpoints with one-time URL-fragment links, public invite inspection and
acceptance with email binding, atomic Handle/email rechecks, `#general` auto-join and a fresh Member
session, generic unavailable failures, Origin checks, deployment-configurable inspection,
acceptance, and per-Admin invite throttling, the public `/invite` acceptance page, the Admin-only
`/admin/invites` screen linked from the shell, invite harness helpers, and unit, running-app, and
Chromium browser coverage (including a second browser context, non-Admin denial, generic link
errors, and mobile layouts).

Deliberately not implemented yet:

- Ticket 06+: Admin member management (Member listing, role promotion/demotion, Membership
  deactivation/reactivation, password-reset links reusing the ticket 04 session-revocation helper,
  Workspace rename, and the Members/Workspace settings Admin UI), Channels beyond `#general`,
  Messages, Threads, DMs, Reactions, Mentions, read state, Attachments, and realtime WebSocket
  events. `/ws` stays Worker-first and returns `501 not_implemented` until ticket 10. There is no
  self-signup and no email delivery/SMTP; the only Admin surface so far is invitations, and the
  profile surface covers only the signed-in User's display name and password.
- Ticket 10: live WebSocket verification through Caddy.
- Ticket 18: backup/restore script, timer, restore drill, and upgrade procedure.
- Ticket 19: full cross-feature Playwright smoke and release verification.
