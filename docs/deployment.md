# Production deployment and operations

Team Chat runs as a small self-hosted Docker Compose stack on one Linux host: pinned
`cloudflare/workerd` serves the built React/Vite SPA, the HTTP API, and the realtime endpoint, and
Caddy terminates TLS and proxies traffic to workerd over a private network. There is no Postgres,
MinIO, S3, SMTP, CDN, or managed service, and workerd stores all Workspace state (SQLite plus local
R2 Attachment bytes) under one `/data` volume.

This document covers the production image, Compose stack, configuration, TLS, hardening, logging,
health checks, and local verification, including the ticket 06 Admin Members, Workspace settings,
and password-reset workflows, ticket 07 Channels, ticket 08 Channel Messages, ticket 09 1:1 DMs,
and ticket 10 realtime WebSocket delivery and reconnect, ticket 11 Threads and Replies in Channels
and DMs, ticket 12 Message edits, deletes/Tombstones, and public-Channel Admin moderation,
ticket 13 Attachments with local R2 storage, streamed uploads/downloads, and pending cleanup,
ticket 14 Unicode emoji Reactions on Messages and Replies (including authenticated WebSocket and
Attachment verification through Caddy in the production smoke), and ticket 16 safe Markdown
formatting and structured direct Mentions (migration 10, renderer safety, Mention
resolution/reconciliation, realtime data, and composer Handle autocomplete; see
[Formatting and mentions in production](#formatting-and-mentions-in-production)).
Backups, restore, and upgrade drills are ticket 18.

## Quick start

Prerequisites:

- Linux host with Docker Engine and Compose (`docker compose`).
- A public DNS name for the deployment (for automatic HTTPS), with ports **80/tcp** and
  **443/tcp** reachable from the internet. **443/udp** is published for HTTP/3 and is optional.
- The host must be able to pull `node:26.12.1-trixie-slim` for the build stage (and the build stage
  needs npm registry access for `pnpm install`). The runtime images are pinned:
  `cloudflare/workerd:1.20261214.1` and `caddy:2.11.9`.

```sh
cp env/production.env.example env/production.env
# Edit APP_URL, TEAM_CHAT_DOMAIN, and TEAM_CHAT_ACME_EMAIL; keep APP_URL matching TEAM_CHAT_DOMAIN.
chmod 644 env/production.env

docker compose up -d --build
docker compose ps
docker compose logs -f workerd caddy
curl -fsS https://chat.example.com/api/health
```

That is the whole production stack: `docker compose up -d --build` builds the production image and
starts `workerd` and `caddy`. The first build installs locked dependencies and builds the SPA and
prebundled Worker inside the Node 26 build stage; the runtime image contains only the built
artifacts and workerd.

To stop without losing data, run `docker compose down`. `docker compose down -v` also deletes the
data volume and is destructive.

## Architecture and files

| File | Purpose |
| --- | --- |
| `docker/production.Dockerfile` | Multi-stage production image: Node 26.12.1 build stage + pinned workerd runtime |
| `compose.yaml` | Production stack: hardened workerd + Caddy on private networks |
| `docker/Caddyfile` | TLS, HTTP/WebSocket proxy, compression, JSON access logs, active health checks |
| `env/production.env.example` | Required configuration template (copy to gitignored `env/production.env`) |
| `scripts/smoke-production.mjs` | Production-like smoke covering image, stack, TLS, ingress, logs, health, persistence |

Topology:

- **workerd** runs from `team-chat:production` on the internal `backend` network. It has no host
  ports and no internet route. It listens on `:8787` only for Caddy and serves the SPA, `/api/*`,
  and `/ws`.
- **Caddy** `2.11.9` joins `backend` and the public `edge` network, publishes ports 80/443, obtains
  and renews TLS certificates, and proxies every request to `workerd:8787`. Caddy does **not** serve
  the SPA; workerd serves the built SPA and SPA fallback.
- Volumes: `data` (`/data`, Workspace SQLite + local R2), `caddy-data` (`/data`, certificates and
  ACME account state), `caddy-config` (`/config`, Caddy autosave/config state).

## Configuration

`env/production.env` is required. Compose mounts it read-only into workerd at
`/etc/team-chat/production.env`, passes the same file to workerd with `--env-file`, and loads it
into Caddy for the site address and ACME identity. workerd does not read `.env` or `.dev.vars`
automatically.

| Variable | Required | Consumed by | Meaning |
| --- | --- | --- | --- |
| `APP_URL` | yes | workerd app | Public origin used for absolute links (the first-run setup URL and one-time invite and password-reset links) and for the allowed `Origin` of state-changing requests. Must be the exact origin users visit and must match `TEAM_CHAT_DOMAIN`. The request `Host` header is never used to build links or authorize requests. |
| `TEAM_CHAT_DOMAIN` | yes | Caddy site address | Public DNS name for automatic HTTPS. For local HTTPS testing use `localhost` (Caddy internal CA); for plain HTTP use `http://localhost`. |
| `TEAM_CHAT_ACME_EMAIL` | yes | Caddy global `email` | ACME account email. Use a real operations mailbox in production; any syntactically valid address is accepted for local testing. |
| `ENVIRONMENT` | yes | workerd app | `production` in production; marks session cookies `Secure` by default. |
| `SESSION_COOKIE_SECURE` | no | derived | Optional `true`/`false` override for the session cookie `Secure` attribute. Defaults to `Secure` when `ENVIRONMENT=production` or `APP_URL` is `https://`; set `false` only for local HTTP production-like runs. |
| `SETUP_RATE_LIMIT_MAX` | no | `10` | Optional first-run setup throttling: attempts allowed per window (positive integer). |
| `SETUP_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional first-run setup throttling window length in seconds (positive integer). |
| `SIGN_IN_RATE_LIMIT_MAX` | no | `10` | Optional sign-in throttling: attempts allowed per window (positive integer). A successful sign-in clears the window. |
| `SIGN_IN_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional sign-in throttling window length in seconds (positive integer). |
| `PASSWORD_CHANGE_RATE_LIMIT_MAX` | no | `10` | Optional per-User password-change throttling: attempts allowed per window (positive integer). A successful change clears that User's window. |
| `PASSWORD_CHANGE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-change throttling window length in seconds (positive integer). |
| `INVITE_INSPECT_RATE_LIMIT_MAX` | no | `10` | Optional invite inspection throttling per deployment: attempts allowed per window (positive integer). A valid pending invite inspection clears the window. |
| `INVITE_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional invite inspection throttling window length in seconds (positive integer). |
| `INVITE_ACCEPT_RATE_LIMIT_MAX` | no | `10` | Optional invite acceptance throttling per deployment: attempts allowed per window (positive integer). A successful acceptance clears the window. |
| `INVITE_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional invite acceptance throttling window length in seconds (positive integer). |
| `ADMIN_INVITE_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin invite create/revoke throttling: attempts allowed per window (positive integer). A successful create or revoke clears that Admin's window. |
| `ADMIN_INVITE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin invite throttling window length in seconds (positive integer). |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX` | no | `10` | Optional password-reset inspection throttling per deployment: attempts allowed per window (positive integer). A valid pending reset inspection clears the window. |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-reset inspection throttling window length in seconds (positive integer). |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX` | no | `10` | Optional password-reset acceptance throttling per deployment: attempts allowed per window (positive integer). A successful acceptance clears the window. |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional password-reset acceptance throttling window length in seconds (positive integer). |
| `ADMIN_MEMBER_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin member-mutation throttling (role/status updates and reset-link creation): attempts allowed per window (positive integer). A successful mutation clears that Admin's window. |
| `ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin member-mutation throttling window length in seconds (positive integer). |
| `ADMIN_WORKSPACE_RATE_LIMIT_MAX` | no | `10` | Optional per-Admin Workspace rename throttling: attempts allowed per window (positive integer). Every accepted rename counts; the window is not cleared on success. |
| `ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS` | no | `900` | Optional Admin Workspace rename throttling window length in seconds (positive integer). |
| `ATTACHMENT_PENDING_TTL_SECONDS` | no | `86400` | Optional pending Attachment lifetime in seconds. Unclaimed uploads expire after this period (24 hours by default); expired uploads are rejected on claim/download and removed with their local R2 objects by the Workspace DO maintenance alarm. Keep the default in production. |
| `ATTACHMENT_CLEANUP_SWEEP_SECONDS` | no | `60` | Optional Attachment maintenance sweep cadence in seconds. The DO alarm sweeps expired pending uploads and retries failed R2 object deletions on this cadence (so cleanup retries happen within a minute, not after the pending TTL). Keep the default in production. |

Compose-level variables (set in the shell or `.env`, not inside `env/production.env`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `TEAM_CHAT_ENV_FILE` | `./env/production.env` | Path to the env file mounted into workerd and loaded into Caddy |
| `TEAM_CHAT_HTTP_BIND` | `0.0.0.0` | Host address for published port 80 |
| `TEAM_CHAT_HTTPS_BIND` | `0.0.0.0` | Host address for published ports 443/tcp and 443/udp |

The bind-mounted `env/production.env` and `docker/Caddyfile` must be readable by the containers
(mode `0644` is sufficient; workerd runs as UID/GID `65532` and Caddy runs root with all
capabilities dropped except `NET_BIND_SERVICE`). A `permission denied` startup error means the file
mode is too restrictive.

### First-run setup in production

On a fresh `/data` volume, workerd logs a `first-run setup required` JSON event to stdout with
`setupUrl` (built from `APP_URL`) and the one-time `setupToken`; the token hash is stored in SQLite
and the raw token is logged only while setup is still required. Open `APP_URL/setup`, paste the
token, and create the Workspace and first Admin there. Restarting workerd before setup completes
rotates the token and invalidates the previous one; once the Workspace exists, setup closes and no
token is logged. Complete setup before exposing a fresh deployment publicly, and prefer reading the
token from the host's `docker compose logs workerd` output rather than sharing logs.

### Sign-in, sessions, and profile in production

After setup, Users sign in at `APP_URL/signin` with their email and password. A successful sign-in
starts a fresh server-side session carried in the `team_chat_session` cookie: `HttpOnly`,
`SameSite=Lax`, `Path=/`, `Max-Age=2592000`, and `Secure` by default in production (see
`SESSION_COOKIE_SECURE` above). Sessions last 30 rolling days from the latest authenticated request;
every authenticated response refreshes the expiry and re-issues the cookie. The raw session token
exists only in the cookie, and only its SHA-256 hash is stored.

- **Sign-out:** `POST /api/auth/logout` revokes the current session, clears the cookie, and makes that
  token unusable immediately. Other sessions for the same User on other devices are unaffected.
- **Profile:** the shell header opens a profile surface where a User can edit their display name
  (1–80 characters) and change their password. Handle and email are fixed and have no edit path.
  Changing the password verifies the current password, installs a new salted PBKDF2 hash, revokes
  the User's other sessions immediately, and retains the current session.
- **Protection:** sign-in, sign-out, profile updates, and password changes are same-origin only and
  require an `Origin` exactly matching `APP_URL` (missing or cross-origin requests receive
  `403 origin_not_allowed`, and no CORS headers are ever sent). Sign-in and password-change endpoints
  are throttled with the fixed-window settings above. Wrong passwords, unknown emails, and
  deactivated Memberships all share one generic sign-in error without revealing which part failed,
  and unknown emails perform the same password-derivation work; a wrong current password is
  rejected without changing credentials or revoking sessions.
- **Sessions on deactivation/reset:** the same server-side session records are revoked immediately
  inside the same Workspace DO transaction when a Membership is deactivated or a password reset is
  accepted (reset links are delivered out of band by an Admin; see below). Deactivated Members
  cannot sign in or use existing sessions.

`GET /api/health` does not require a session. All Workspace data, profile, and auth endpoints other
than sign-in and the public setup/invite/reset inspection paths require an active session.

### Invitations in production

V1 has no SMTP, so Admins invite people out of band. A signed-in Admin opens
`APP_URL/admin/invites` (the `Invites` link under Administration in the shell) and creates an invite
for an email address. Creating an invite returns a one-time link built from `APP_URL`:

```text
https://chat.example.com/invite#inv_<raw token>
```

The raw token is returned only in that creation response, in the URL **fragment**; only its
SHA-256 hash is stored in the Workspace SQLite database, and the Admin invite list never returns raw
tokens, token hashes, or links. Copy the link and deliver it out of band. Each invite is bound to one
normalized email, is single-use, expires 7 days after creation, and can be revoked while pending.
An email that already belongs to a User (active or deactivated) cannot be invited; the Admin can
also revoke a pending invite from the same screen.

- **Invitee flow:** opening `APP_URL/invite#<token>` loads the public SPA route. The page reads the
  raw token from the fragment, clears it from the address bar, and sends it only in the
  `POST /api/invites/inspect` request body. For a valid pending invite it shows the bound email and
  Workspace name, then collects Handle, display name, and password. `POST /api/invites/accept`
  creates the User with the invite's email, an active Member Membership, and membership in
  `#general`, consumes the invite, and signs the new Member in with a fresh session cookie.
- **Email binding and conflicts:** the invitee cannot supply or change the email; a request that
  includes one is rejected with `422 validation_failed` and `fields.email`. Handle uniqueness and
  email uniqueness are rechecked atomically inside the acceptance transaction; conflicts return
  `409 handle_taken`/`email_taken`, and concurrent acceptances resolve to one winner. Handle and
  email remain reserved after account creation and are never reused.
- **Unavailable links:** unknown, malformed, used, revoked, and expired tokens all produce the same
  generic `404 invite_unavailable` for inspection and acceptance, revealing no email or Workspace.
  The invite page shows a single generic “Invite unavailable” state with no bound email or
  Workspace name. There is no self-signup path outside a valid pending invite.
- **Routing and token privacy:** `/invite` and `/admin/invites` are client-side SPA paths served by
  workerd's single-page-application fallback; Worker-first routing remains `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Invite tokens are accepted only in POST JSON bodies, never in API paths
  or query strings. Because links put the token in the fragment, browsers never send it to Caddy or
  workerd, so it does not appear in Caddy access-log URIs; request bodies are never logged either.
  A token in a query string is ignored (and query strings are dropped from logs), and `GET` on the
  invite API routes returns `405`.
- **Protection and throttling:** inspection, acceptance, and Admin create/revoke require an `Origin`
  exactly matching `APP_URL`; missing or cross-origin requests receive `403 origin_not_allowed`
  before authentication, throttling, or state changes. Inspection and acceptance are throttled
  per deployment, and Admin create/revoke per Admin, using the `*_RATE_LIMIT_*` settings above;
  exhausted windows return `429 rate_limited` with `Retry-After`, and rejected origins and invalid
  payloads do not consume attempts. Successful inspection/acceptance and successful Admin
  create/revoke clear the relevant window.
- **Acceptance session:** the new Member receives the same `team_chat_session` cookie
  (`HttpOnly`, `SameSite=Lax`, `Secure` in production, 30 rolling days); any session presented on
  the accepting request is rotated out. A successful acceptance returns `201` with the standard
  session response, with role `member` and `capabilities.manageInvites`/`manageMembers`/
  `manageWorkspace` false.

### Members, roles, and Workspace settings in production

Admins administer Memberships and the Workspace from the `Members`, `Invites`, and `Workspace`
links under **Administration** in the shell; Members never see that section and the API rejects
non-Admins with `403 forbidden`.

- **Members screen:** `APP_URL/admin/members` lists every Member (active and deactivated) with
  Avatar, display name, Handle, email, role, status, joined/updated timestamps, and latest
  password-reset status. Emails are visible only on this Admin surface; picker responses never
  include them. A pending-invitations summary links to the Invitations screen. Non-Admins are
  redirected to `/` and cannot call the Admin API.
- **Roles:** an Admin can promote a Member to Admin or demote an Admin to Member. Changes take
  effect immediately: the next request re-reads the Membership, so a promoted Member's existing
  session can use Admin endpoints and a demoted Admin's next Admin request is rejected. The final
  active Admin cannot be demoted or deactivated; the server returns `409 last_admin`, and the
  Members screen shows the error plus a hint on that row. Promote another active Member first.
- **Deactivation and reactivation:** deactivating a Membership revokes all of that User's sessions
  and any pending password-reset link in the same transaction, blocks sign-in with the generic
  credential error, and removes the Member from picker results. The User, Membership row, authored
  Messages, and attribution are preserved; email and Handle remain reserved forever. Reactivation
  restores sign-in and access, ensures `#general` membership, and requires a fresh sign-in (old
  sessions stay revoked).
- **Workspace rename:** `APP_URL/admin/workspace` renames the single Workspace (1–80 characters).
  The change is validated, persisted, and reflected immediately in the Admin's shell header and
  current session, and in every later session/Workspace read for all Members, including across
  restarts. The Workspace ID, creation time, Channels, and history are unchanged.
- **Member picker and privacy:** the reusable accessible Member picker (`GET /api/members`)
  searches active Members by display name or Handle, shows Avatars and Handles, and never returns
  emails, roles, statuses, or timestamps. It is used on the Members screen to choose who receives a
  reset link and in Channel details to add Members, and is available for later DM and Mention
  flows. There is no browsable member directory or rich profile.
- **Protection and throttling:** Member updates and reset-link creation require an active Admin
  and an `Origin` exactly matching `APP_URL`, and share a per-Admin throttle
  (`ADMIN_MEMBER_RATE_LIMIT_*`, default 10 attempts per 900 seconds, cleared on success). Workspace
  renames require an active Admin and matching `Origin` and use a separate per-Admin throttle
  (`ADMIN_WORKSPACE_RATE_LIMIT_*`, default 10 per 900 seconds); every accepted rename counts
  against the window and it is not cleared on success. Rejected origins and validation errors
  consume no attempts; exhausted windows return `429 rate_limited` with `Retry-After`.

### Channels and Channel membership in production

Every active Member can browse public Channels, create public or private Channels, join and leave
public Channels, and manage membership of Channels they belong to. `#general` is fixed, public,
automatically shared by every active Member, and cannot be joined, left, or otherwise changed
through membership actions. Channels have no rename, archive, delete, topic, description, owner, or
Channel-role controls. Messages and the timeline/composer are described in
[Channel Messages in production](#messages-and-the-channel-timeline-in-production).

- **Directory and creation:** `/channels` is the public Channel directory reached from
  `Browse channels` in the sidebar. `GET /api/channels` lists public Channels only (including
  `#general`, first) with per-Member joined state; private Channels never appear. Any active Member
  can create a Channel there with a unique lowercase slug (1–50 letters, digits, or hyphens;
  `general` reserved; trimmed and lowercased) and Public or Private visibility. The creator is
  auto-joined, names and visibility are immutable, and unsupported controls are rejected.
  Duplicate slugs return `409 slug_taken`; invalid/reserved input returns per-field `422` errors.
- **Joining and leaving public Channels:** a public Channel the Member has not joined shows a
  `Join #slug` affordance in the directory and on `/channels/:slug` instead of Members or
  contents. Joining and leaving are idempotent and take effect immediately; leaving removes access
  without deleting the User or any Messages. `#general` join/leave returns
  `403 general_channel_fixed`.
- **Channel members:** joined Channel views show a Members section. Any Channel member can add an
  active Member (deactivated Members are rejected with `409 member_not_active`) and remove a
  Member, including themselves. Removed Members lose access immediately: their sidebar drops the
  Channel on reload/next fetch, and their next request for Channel contents or Members receives
  `403 channel_member_required` for a public Channel or `404 channel_not_found` for a private
  Channel. `#general` lists active Members read-only with no add or remove controls.
- **Private Channels and Admin boundaries:** a private Channel is visible only to its members:
  non-members, including Admins, get `404 channel_not_found` for member, join, leave, and future
  content endpoints, byte-identical to an unknown Channel id, and never see it in the directory or
  their sidebar. Admins have no override: an Admin must join a public Channel or be added to a
  private Channel like any Member, and loses access immediately when removed. Channel member lists
  never include emails. Deactivated Members disappear from member lists and lose access; their
  Channel memberships are retained and restored on reactivation.
- **Sidebar:** the sidebar lists the Member's joined Channels (including `#general` and joined
  private Channels) from `GET /api/conversations`, updated immediately after create, join, leave,
  self-removal, and successful Message sends. The Conversations response carries `lastActivityAt`
  from the newest root Message (or `null` while empty); `unreadCount` and `unreadMentionCount`
  remain neutral values until tickets 15/17 fill them. The same response lists the Member's
  existing DMs after joined Channels, newest-activity-first, with email-free counterpart display
  data (`dm.counterpart`); see [Direct messages in production](#direct-messages-in-production).
  Channel ordering stays `#general` first then slugs A–Z. When another Member removes a user, the
  removed Member's sidebar drops the Channel and an open Channel view moves to its join affordance
  (public) or generic denied state (private) live from `conversation.updated`; reload and the next
  fetch remain authoritative if an event is missed. Creation, joins, adds, leaves, and removals
  update the affected Member's sidebar live the same way.
- **Routing and protection:** `/channels` and `/channels/:slug` are client-side SPA paths served by
  workerd's single-page-application fallback; `#general` remains at `/`. The DM routes `/dm/new` and
  `/dm/:conversationId` use the same fallback and Worker-first boundaries. Channel creation,
  join/leave, and member add/remove require an `Origin` exactly matching `APP_URL`; Message and DM
  sends require it too. Unauthenticated and deactivated callers receive `401`. Channel, Message,
  and DM endpoints are not throttled in v1 (the spec defines no Channel, Message, or DM rate
  limits).

### Messages and the Channel timeline in production

Every active Channel member can send root Messages and read retained history from the Channel view;
Messages deliver live over the authenticated `/ws` stream described in
[Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production). Threads
and Replies are delivered in ticket 11 (see [Threads and Replies in production](#threads-and-replies-in-production));
edits, deletes/Tombstones, and public-Channel Admin moderation are delivered in ticket 12; Unicode
emoji Reactions on roots and Replies are delivered in ticket 14, Attachments on root Messages,
Replies, and DMs are delivered in ticket 13 (see
[Attachments and local R2 in production](#attachments-and-local-r2-in-production)), and safe
Markdown formatting plus structured direct Mentions are delivered in ticket 16 (see
[Formatting and mentions in production](#formatting-and-mentions-in-production)). Read state and
the Mentions view arrive in later tickets.
The same Message rules, DTO, pagination, idempotency, and shared timeline/composer
apply to DMs delivered in ticket 09 (see
[Direct messages in production](#direct-messages-in-production)). Migration 5 adds the `messages`
table and triggers, migration 7 adds `messages.thread_version`, migration 8 adds Attachment
metadata and pending cleanup, migration 9 adds `messages.reactions_version` and the
`message_reactions` table, and migration 10 adds the `message_mentions` table; all run
automatically when the Workspace DO starts on upgrade and are safe on an existing data directory.

- **Sending and idempotency:** `POST /api/conversations/:conversationId/messages` requires an active
  session, a same-origin `Origin`, and Channel membership, and accepts `{ "body", "clientMessageId" }`
  only. Bodies must be non-empty text of at most 10,000 Unicode code points; `clientMessageId` is a
  1–128 character client-generated key (`[A-Za-z0-9._:-]`). The Workspace DO transaction re-checks
  access, assigns the next per-Conversation `sequence`, inserts the Message atomically, and
  resolves/stores structured Mentions from the body for active Members with Conversation access,
  returning `201 { "message": Message }` with empty derived `thread` metadata, the resolved
  `mentions`, and any claimed Attachments. Retrying the same key
  and compatible payload returns the original Message with `200` and its current Thread metadata,
  and consumes no new sequence; reusing a key for a different
  Conversation, body, or root returns `409 client_message_id_conflict`. Concurrent sends serialize in the
  DO, so identical retries create one Message and conflicting payloads have one winner. Bodies and
  client keys are never logged or echoed in errors. The endpoint accepts up to 128 KiB of JSON so a
  fully escaped 10,000-code-point body parses; larger bodies are `413 payload_too_large`.
- **History and access:** `GET /api/conversations/:conversationId/messages` returns root Messages
  only, newest-first as `{ "messages": [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`; `limit` defaults
  to 50 and caps at 100, and `before=<nextCursor>` pages older Messages by stable sequence with no
  gaps or duplicates. Message authors use the email-free `{ id, handle, displayName, avatar }`
  shape, and each root includes `rootMessageId: null`, derived `thread` (`replyCount`, `lastReplyAt`,
  `lastReplyAuthor`, `version`), `mentions` (structured direct Mentions ordered by Handle; email-free
  `{ id, handle, displayName, avatar }` references), `editedAt`, and `deletedAt`. Tombstoned roots
  stay in place with `body: ""`, `deletedAt` set, and `mentions: []`. Replies never
  appear in this list or affect root ordering; `latestSequence` is the shared Conversation sequence
  counter (Replies consume it) for client gap detection. Public non-members receive
  `403 channel_member_required`; unknown Conversations and private Channels to non-members return
  byte-identical `404 channel_not_found`; DMs to non-participants return that same response and
  Admins have no override. Leaving or being removed drops
  access immediately while Messages remain for remaining Members and for a rejoin; deactivating an
  author blocks their session and sends (`401`) while their Messages stay readable with attribution.
  `#general` is readable and writable by every active Member.
- **Editing, deleting, and moderation:** `PATCH /api/messages/:messageId` (author with current
  Conversation access only; `Origin` required) accepts exactly `{ "body" }` with the same
  non-empty, 10,000-code-point rule as a send, overwrites `body`, sets `editedAt`, keeps no
  revision history, preserves id/sequence/author/Conversation/Thread relation/`createdAt`, and
  returns `200 { "message": Message, "rootThread": ThreadSummary | null }`. The same transaction
  reconciles structured Mention rows from the edited body against current Conversation access
  (adding, removing, replacing, or clearing them). Non-authors including
  Admins get `403 not_message_author`; Tombstones get `409 message_deleted`; an author who lost
  access gets `403 channel_member_required`/`404 channel_not_found`; unknown Messages are
  `404 message_not_found`. `DELETE /api/messages/:messageId` (author with current access, or an
  active Admin for any public-Channel Message whether or not the Admin joined) creates a
  content-free Tombstone in place (`body: ""`, `deletedAt` set, identity/sequence/Thread position
  and existing Replies preserved) and returns `200 { "message": Tombstone, "rootThread":
  ThreadSummary | null }`. Admins have no private-Channel or DM override; in private Channels and
  DMs only the author may delete, and an Admin who is a member/participant gets
  `403 not_message_author` for someone else's Message. Non-member Admins get the byte-identical
  `404 channel_not_found`. A second delete, an edit of a Tombstone, and a new Reply to a Tombstoned
  root are `409 message_deleted` no-ops with no event; a successful edit/delete fans out
  `message.updated`/`message.deleted` to current Conversation members only. Message bodies are
  never logged or echoed in errors. `PATCH`/`DELETE` requests log only safe method/path/status
  metadata. `src/worker/domain/message-relations.ts` is the single hook where ticket 13 removes
  Attachment metadata and queues R2 cleanup, ticket 14 clears Reaction rows, and ticket 16 clears
  (on Tombstone) or reconciles (on edit) structured Mention rows inside the same transaction.
- **Timeline and composer:** joined Channel views show chronological history with author Avatar,
  display name, `@handle`, timestamp, body rendered through the safe Markdown subset with
  structured mention chips (or a content-free Tombstone placeholder), edited marker, and state,
  plus `Load older messages` for cursor pagination and loading/empty/error/`Try again` states. The composer validates non-empty
  text and the 10,000-code-point limit inline, appends an optimistic `Sending…` Message with a
  generated idempotency key while disabling the composer, reconciles to the canonical Message and
  `Sent` on success, and marks failures `Failed to send` with a `Retry` that reuses the same key and
  never duplicates. Sends refresh Conversation summaries so sidebar last-activity times update;
  `401` returns to sign-in and `403`/`404` refreshes Conversations toward the join affordance or
  generic unavailable state. Roots show `Reply` and reply-count buttons plus last-reply metadata,
  which open the inline Thread panel. Incoming `message.created` events reconcile roots into the
  timeline without duplicating optimistic or fetched Messages; `message.updated`/`message.deleted`
  reconcile edited roots and root Tombstones in place; Reply events update root Thread metadata by
  `version` and stay out of the main timeline. Gap detection uses the observed
  Conversation sequence frontier (`latestSequence` plus every observed event, roots and Replies
  alike), so non-contiguous root sequences never false-positive; a real gap or reconnect re-fetches
  the newest page. Author-only inline `Edit`/`Delete` controls (Admins also get `Delete` on public
  Channel Messages, never `Edit`) support client validation, Save/Cancel, edited markers with
  timestamp/title, inline delete confirmation, and content-free inert Tombstones. A Tombstoned
  root keeps its Thread reachable (`View thread` when no live Replies remain) but offers no
  Reply/Edit/Delete/Reaction actions. The shared composer adds `Attach files` with per-file upload
  progress, Retry/Remove, and client-side 10-file/25 MB/empty validation, and Messages render
  inline safe-raster previews and download cards (see
  [Attachments and local R2 in production](#attachments-and-local-r2-in-production)); live
  Messages also render a Reaction bar with emoji-grouped counts, accessible who-reacted names, an
  own-Reaction toggle, and a built-in Unicode emoji picker (see
  [Reactions in production](#reactions-in-production)). The composer also offers accessible
  Handle autocomplete for active Members with Conversation access, and Markdown bodies render
  chips from structured Mentions; see
  [Formatting and mentions in production](#formatting-and-mentions-in-production). Read/unread UI
  and the Mentions view arrive in later tickets.

### Threads and Replies in production

Any root Message in a Channel or DM can root a single-level Thread. Replies are normal Messages with
`rootMessageId` set; a Reply cannot be replied to, and a Reply ID or a root from another
Conversation is rejected like an unknown root. Ticket 11 reuses migration 5's
`messages.root_message_id` column, `messages_timeline_idx` index, and root-reference/immutable
triggers, so it adds no migration, env binding, or persistence; ticket 12 adds migration 7
(`messages.thread_version`) for versioned Thread metadata, ticket 13 adds migration 8
(`attachments` and `attachment_cleanup`) for Attachments, ticket 14 adds migration 9
(`messages.reactions_version` and `message_reactions`) for Reactions, and ticket 16 adds migration
10 (`message_mentions`) for structured Mentions, so the next migration number is 11. Replies claim
0–10 pending Attachments atomically with the Reply and may be Attachment-only,
with the same ownership, limit, idempotency, and Tombstone rules as root Messages, and each Reply
resolves and carries its own structured `mentions` with the same active-Member/Conversation-access
rules as roots (see [Formatting and mentions in production](#formatting-and-mentions-in-production)).
Roots and Replies share the per-Conversation sequence, so sequences are not contiguous; ordering
is always by sequence.

- **Reading a Thread:** `GET /api/conversations/:conversationId/threads/:rootMessageId` requires an
  active Conversation member (Channel member or DM participant). Access outcomes match Message
  reads: public non-members get `403 channel_member_required`, while unknown Conversations, private
  Channels to non-members, and DMs to non-participants (including non-member Admins) get the
  byte-identical `404 channel_not_found`; Admins have no override. The root must be a root Message
  in the addressed Conversation; an unknown root, a Reply ID, and a root from another Conversation
  all return the same `404 thread_not_found`. The response is `{ "root": Message, "replies":
  [Message], "nextCursor": "<sequence>" | null, "replyCount": number, "latestSequence": number }`;
  `root` carries current `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`,
  `version`), `replies` is newest-first (older pages via `before=<nextCursor>`, default 50, cap
  100), each Reply has `rootMessageId` set and `thread: null`, and no emails are included.
  `replyCount` counts non-Tombstone Replies; Tombstoned Replies stay in `replies` as content-free
  placeholders in sequence order, and a Tombstoned root stays readable with its Replies.
- **Sending a Reply:** `POST /api/conversations/:conversationId/threads/:rootMessageId/replies`
  requires a same-origin `Origin` and Conversation membership and accepts `{ "body",
  "clientMessageId", "attachmentIds" }` with root-Message rules (text of at most 10,000 Unicode
  code points and empty/whitespace only with at least one Attachment, 1–128 character key, ordered
  0–10 pending Attachment IDs; a body `rootMessageId` is `422`). The root must be a root
  Message in this Conversation (`404 thread_not_found` otherwise). A Tombstoned root rejects new
  Replies with `409 message_deleted`; a compatible retry of a Reply that already exists still
  returns that Reply. Attachment claim failures return the same `422 validation_failed`
  `fields.attachmentIds` errors as root sends and commit nothing. The DO transaction validates and
  claims Attachments with the Reply, assigns the next shared sequence, stores the Reply, and
  advances the root's `thread.version` atomically, returning `201 { "message": Reply,
  "thread": ThreadSummary }`; a compatible retry (including the ordered Attachment list) returns
  the original Reply with `200` and the root's current Thread summary; reusing a key for another
  Conversation, body, root, or Attachment list returns `409 client_message_id_conflict`. Reply
  bodies and client keys are never logged or echoed.
- **Root metadata and activity:** every root Message (main timeline, Thread root, root/DM send
  responses, DM responses, edit/delete responses, and realtime events) carries `thread: {
  replyCount, lastReplyAt, lastReplyAuthor, version }` derived from non-Tombstone Replies
  (`{ 0, null, null, version }` when none; after every Reply is deleted the version remains
  non-zero); Replies carry `thread: null`. Deleting a Reply can lower `replyCount` and move
  last-reply metadata backwards, so `version` (stored in `messages.thread_version`, migration 7)
  increments on every Reply creation and deletion and clients merge summaries by the higher
  version. A Tombstoned root keeps its Thread and reports the live summary of its non-Tombstone
  Replies. Replies and edits/deletes do not change Conversation `lastActivityAt` and never reorder
  DMs or Channels; sidebar activity remains root-Message activity, and a root Tombstone keeps its
  place and timestamp.
- **Realtime and reconnect:** Reply `message.created`, `message.updated`, and `message.deleted`
  events carry the canonical Message plus the root's current/updated `rootThread` summary; they
  are delivered only to sockets with current Conversation access (including the sender's tabs),
  update the main timeline's root counts/last-reply metadata and any open Thread panel by version,
  and are not re-emitted on idempotent replay or rejected edits/deletes. Deleting a root emits
  `message.deleted` with `rootThread: null` and the current summary on `message.thread`. Reconnect
  re-fetches the newest root page and the open Thread's newest page; a detected Conversation
  sequence gap triggers a resync newest-page fetch. See
  [Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production).
- **Thread panel UI:** clicking a root's `Reply` or reply-count button opens an inline `Thread`
  region beside the Conversation in both Channel and DM views. It shows the root, the live reply
  count, chronological Replies with Avatar/author/Handle/timestamp/body or Tombstone
  placeholder/state, `Load older replies` cursor pagination with loading/error/retry states,
  empty/initial-loading/error states, and a `Reply text` composer with `Send reply` and the same
  Attachment picker, progress, Retry/Remove, inline previews, and download cards as the main
  composer. Replies are optimistic with same-key `Retry` and reconcile by Message ID/client key;
  authors can edit or
  delete their own Replies (public-Channel Admins may delete any Reply), and a deleted Reply
  stays as a content-free placeholder while root counts/last-reply metadata update from the
  versioned summary. Deleting the root keeps Replies readable and replaces the Reply composer
  with a closed-Replies note; panel roots and Replies have no `Reply` action, and `Close thread`
  returns to the Conversation. `401` returns to sign-in; `403`/`404` refresh Conversations toward
  join/denied/unavailable. No Threads inbox, follow, or unread indicator exists yet (tickets
  15/17). Panel roots and Replies render the same Reaction bar as the main timeline (counts, who
  reacted, own toggle, built-in Unicode picker), with live `reaction.updated` updates for the
  panel's root and Replies; see [Reactions in production](#reactions-in-production). They also
  render the safe Markdown subset and structured mention chips, and the Reply composer offers the
  same Handle autocomplete as the main composer; see
  [Formatting and mentions in production](#formatting-and-mentions-in-production).

### Reactions in production

Ticket 14 adds Unicode emoji Reactions to non-Tombstone Messages, including Replies, in Channels and
DMs. Migration 9 adds `messages.reactions_version` and the `message_reactions` table (keyed by
`(message_id, user_id, emoji)` with Conversation/Message/User references, indexes, live-Message and
immutable-row triggers); it runs automatically when the Workspace DO starts and is safe on an
existing data directory. No env bindings are added.

- **Emoji rule:** a Reaction emoji must be one Unicode emoji sequence (pictographic base with
  optional U+FE0F/skin-tone modifier, regional-indicator flag pair, keycap, or tag-sequence flag,
  optionally ZWJ-joined; at most 16 code points). Text, shortcodes, multiple adjacent emoji,
  surrounding whitespace, control/invisible characters, and overlong values are rejected with
  `422 validation_failed`; multi-codepoint emoji such as `❤️`, `👍🏽`, `👨‍👩‍👧‍👦`, `🏳️‍🌈`, and `🇺🇸`
  are accepted. Custom emoji, images, shortcodes, and external emoji services/libraries are absent.
  The exact code-point sequence is the key, so `❤` and `❤️` are distinct.
- **Endpoints:** `POST /api/messages/:messageId/reactions` with exactly `{ "emoji": "…" }` adds the
  acting Member's Reaction; `DELETE /api/messages/:messageId/reactions/:emoji` (URL-encoded emoji
  path segment) removes only the acting Member's own tuple. Both require an active session, a
  same-origin `Origin`, and Conversation membership for the Message's Conversation; both return
  `200 { "message": Message }` whose `reactions` field is the acting Member's updated summary.
  Add/remove are idempotent: re-adding the same tuple or removing an absent own Reaction is a no-op
  that leaves `reactionsVersion` unchanged, and multiple distinct emoji per Member are allowed.
  Members cannot remove others' Reactions and Admins get no removal override; Admin non-members of
  a public Channel get `403 channel_member_required`, and inaccessible private Channels and DMs
  (including for Admins) return the byte-identical `404 channel_not_found`. Tombstoned Messages
  reject both endpoints with `409 message_deleted`; unknown Message IDs are `404 message_not_found`.
  Invalid emoji/body shape is `422` (never echoing the submitted value), malformed paths are
  `404 not_found`, and unsupported methods are `405` with the appropriate `Allow` header.
  Non-members cannot observe Reactions because the unchanged Conversation boundary hides the
  Conversation and its Messages. Reaction request logs carry only safe method/path/status/duration
  metadata; emoji bodies and Message content are never logged.
- **Summaries on every Message:** every Message DTO — timeline pages, Thread root and Replies,
  send/Reply/DM responses, edits, deletes, realtime events, and reconnect fetches — carries
  `reactions` and `reactionsVersion`. `reactions` groups by emoji with `count`, email-free
  `reactors` (`Display Name`/`Handle`/`Avatar`), and viewer-specific `reactedByMe`; groups sort by
  count descending then emoji code point, and reactors by reaction time then User ID so summaries
  are deterministic. Tombstones always carry `reactions: []` and keep their last
  `reactionsVersion`. `DELETE /api/messages/:messageId` clears Reaction rows inside the same
  Tombstone transaction through `removeMessageRelations`.
- **Realtime:** a changed add/remove emits `reaction.updated` with
  `{ conversationId, messageId, sequence, rootMessageId, message }` to sockets of active Members
  with current Conversation access only; `message` is rebuilt per receiving User so `reactedByMe`
  is correct for each socket, and multiple tabs of one User share the payload. No-ops emit no
  event; the Message is re-read after commit so Tombstoned Messages never emit a stale Reaction
  update; deleting a Message emits only `message.deleted` with cleared Reactions. There is no
  replay log; reconnect re-fetches recover missed Reactions. `message.updated` events also rebuild
  the canonical Message per receiving User because Reaction summaries are viewer-specific.
- **UI:** live non-Tombstone Messages in the main timeline and Thread panel render a Reaction bar
  with emoji-grouped chips (count, pressed state for the acting Member, accessible who-reacted
  names and tooltip), own-Reaction toggle (clicking someone else's chip adds the acting Member's
  Reaction, never removes theirs), and an `Add reaction` button opening a built-in Unicode picker
  (fixed bundled grid including multi-codepoint emoji; native text; no CDN, custom emoji, images,
  or search; any valid emoji is still accepted by the API). The picker focuses its first emoji,
  closes on Escape (restoring focus) or outside click, and fits mobile viewports without
  horizontal overflow. Pending requests disable controls and show `Saving…`; failures show an
  inline alert with `Retry`; Tombstones and optimistic local Messages render no Reaction controls;
  `409 message_deleted` re-fetches so the Tombstone replaces the Message. Non-members never see the
  timeline or Reaction UI. See [Reactions](#reactions) in the README for the full contract.

### Formatting and mentions in production

Ticket 16 adds a safe Markdown subset and structured direct `@handle` Mentions to Messages in
Channels and DMs, on roots and Replies. Migration 10 adds `message_mentions` (see
[Message Mentions](#message-mentions-in-production)); formatting is rendered in the browser from
canonical source text, so no rich-text markup is stored and no jobs, external services, or env
bindings are added. The Mentions view, unread Mention counts, and mention-based Thread
participation remain ticket 17 work on top of these records.

- **Rendering safety:** the browser renders bold, italic, strikethrough, inline code, fenced code
  blocks, blockquotes, and links through a bundled dependency-free parser and React renderer with
  no `dangerouslySetInnerHTML` and no external scripts or CDNs. Raw HTML-looking tags, comments,
  and declarations are shown as literal text and never interpreted; Markdown image syntax stays
  literal text; no `script`, `img`, `iframe`, `embed`, or `object` element is created from Message
  content. Links are restricted to `http:`, `https:`, and `mailto:` (trimmed, validated, and
  canonicalized for http(s)); unsafe or unsupported schemes such as `javascript:`, `data:`,
  `vbscript:`, `file:`, `blob:`, `about:`, protocol-relative, relative, and scheme-less URLs
  render as plain label text without an anchor. Rendered links use `target="_blank"` and
  `rel="noopener noreferrer nofollow"`. Malformed markup stays readable plain text, and no link
  previews, embeds, or rich-text editing exist. The SPA continues to make no third-party requests.
- **Mention rules and resolution:** only direct `@handle` tokens resolve, and only to active
  Members with current Conversation access — Channel members for Channels and the two active
  participants for DMs (self-mentions resolve for active authors with access). Unknown Handles,
  deactivated Members, non-members, non-participants, and reserved `@channel`/`@here`/`@everyone`
  tokens never become Mentions and stay plain text, even if a Member owns that Handle. Handles
  match case-insensitively and normalize to the canonical lowercase Handle; duplicates collapse to
  one record per Message/Member. Boundary and exclusion rules (email-like text, `@@handle`,
  overlong runs, inline code, fenced code, link labels/destinations, raw HTML tags, and
  backslash-escaped `@`) live in `src/shared/markdown.ts` and `src/shared/mentions.ts`, shared by
  the Worker and the browser. Mentions resolve inside the send/DM/Reply Workspace DO transaction,
  edit reconciliation replaces rows atomically from the edited body against current access, and
  Tombstoning deletes them; `message_relations`-based hooks keep all of this in the Message
  transaction. Rows persist if a Member later loses access or is deactivated, and read views must
  re-check current access when exposing Mentions.
- **Message DTO and realtime:** every Message response — timeline pages, Thread root and Replies,
  send/Reply/DM responses, edits, deletes, realtime events, and reconnect fetches — carries
  `mentions` ordered by Handle with email-free `{ id, handle, displayName, avatar }` references;
  Tombstones expose `mentions: []`. `message.created` carries resolved Mentions,
  `message.updated` carries the reconciled list, `message.deleted` carries a Tombstone with
  `mentions: []`, and viewer-specific `reaction.updated` payloads preserve Mentions alongside
  Reactions and Attachments. No new event type is added. Access-checked per-User fanout is
  unchanged, so non-members and DM non-participants never receive Mention data. The strict
  realtime parser validates the mention reference list and rejects email-bearing/extra fields,
  uppercase or reserved Handles, duplicate references, and Tombstones carrying Mentions.
- **UI and autocomplete:** the main timeline and Thread panel render Markdown and structured
  mention chips for Channels and DMs; unknown or non-member Handles remain plain text, optimistic
  local Messages show formatting with plain mention tokens until the canonical response arrives,
  and Tombstones render no body or chips. Channel/DM and Thread Reply composers offer accessible
  Handle autocomplete: typing `@` or `@prefix` opens a labelled `Mention suggestions` listbox of
  active Members with access to the Conversation (Channel members or DM participants, with
  recipient and self for a new DM), sorted by Handle and excluding non-members, deactivated
  Members, and reserved words. ArrowUp/ArrowDown move the active option, Enter or Tab selects it,
  Escape closes the menu without changing the draft, and a click selects it; selection inserts
  `@handle ` as plain text while preserving surrounding text and caret position. Enter sends as
  before when no suggestions are open, and edit/delete/Tombstone/Attachment/Retry flows are
  unchanged. The edit form stays a plain-text source editor; hints note that Markdown and
  `@mentions` render on save. Request logs still carry only safe method/path/status metadata and
  never Message bodies or emails.
- **Upgrade and verification:** migration 10 runs automatically on upgrade of an existing data
  directory and is additive; no configuration, env file, or storage-binding change is required.
  Unit tests cover the parser, sanitizer, Mention token boundaries, and composer helpers (including
  unsafe schemes, raw HTML/scripts/embeds, code/link/escape exclusions, and reserved tokens);
  running-app integration tests cover Channel/DM/root/Reply resolution, unknown/inactive/
  non-member/reserved/email/boundary cases, edit reconciliation, Tombstone cleanup, access
  changes, realtime Mention payloads, reconnect recovery, and log/email privacy; Chromium tests
  cover rendered formatting, DOM safety (no injected elements or unsafe hrefs), chips versus plain
  Handles, inline/live edit reconciliation, content-free Tombstones, and autocomplete insertion in
  Channel, DM, and Thread Reply composers. The production smoke continues to exercise Messages and
  the realtime stream through Caddy with the extended Message DTO.

### Direct messages in production

Every active Member can start a 1:1 DM with any other active Member. A DM is fixed to exactly two
participants, has no self-DM, group DM, leave, hide, or close, and is created only when its first
Message is sent. Migration 6 adds the `dm_conversations` table and triggers when the Workspace DO
starts; upgrades run it automatically and it is safe on an existing data directory. DMs support
single-level Threads and Replies, Unicode emoji Reactions, safe Markdown formatting, structured
direct Mentions, Attachments on roots and Replies (including Attachment-only first Messages), and
author-only edits/deletes/Tombstones with the same routes, metadata, and live delivery as Channels;
only the two fixed participants can open or reply in a DM Thread, react to its Messages, or be
mentioned (self-mentions included), and only an author may edit or delete a DM Message.
Ticket 11 adds no migration, ticket 12 adds migration 7 (`messages.thread_version`), ticket 13
adds migration 8 for Attachments, ticket 14 adds migration 9 (`messages.reactions_version`
and `message_reactions`), and ticket 16 adds migration 10 (`message_mentions`), so the next
migration number is 11.

- **Creation and sending:** `POST /api/dm/:recipientUserId/messages` requires an active session, a
  same-origin `Origin`, and an active recipient. The body is `{ "body", "clientMessageId",
  "attachmentIds" }` with the same validation, Attachment-claim, and idempotency rules as Channel
  Messages, including Attachment-only first Messages; a body `rootMessageId`, `recipientUserId`,
  and group-DM fields are rejected with `422`. Attachment ownership/state/expiry are validated
  before a new DM Conversation is created, so a rejected claim never leaves an empty DM. In one
  Workspace DO transaction it either creates the fixed participant pair and DM Conversation with
  the sequence-1 first Message (claiming its Attachments atomically), or sends into the existing
  DM through the shared Conversation rules. A matching retry (including the ordered Attachment
  list) returns the original Message
  and Conversation (`200`); reusing the key for another target or content is `409
  client_message_id_conflict`. Concurrent first Messages between the same two Members resolve to
  one unique pair/DM. Self-DMs are `422`; unknown recipients are `404 member_not_found`;
  deactivated recipients are `409 member_not_active`. The response is
  `{ "conversation": ConversationSummary, "message": Message }`; no emails are included.
- **Participant-only access:** DM history and sends use the shared Conversation access boundary.
  Only the two fixed participants may read or post; non-participants, including Admins, receive the
  byte-identical `404 channel_not_found` response as an unknown Conversation. DMs never appear in a
  non-participant's sidebar or directory, and `/dm/:conversationId` shows one generic "Direct
  message unavailable" state for non-participants, Admins, and unknown IDs. Edits and deletes
  follow the same boundary: only the author may edit or delete a DM Message, even when an Admin is
  a participant (`403 not_message_author` for the other participant's Message), and non-participant
  Admins get `404 channel_not_found`. DM edits/deletes fan out `message.updated`/`message.deleted`
  only to the two participants' sockets.
- **Deactivation:** a deactivated participant loses sign-in and existing-session access (`401`) and
  cannot be messaged through the DM route (`409 member_not_active`). The active participant keeps
  readability, history, and the sidebar DM entry, and can continue posting through the Conversation
  route. Reactivation restores the same DM pair and retained history; nothing is deleted.
- **Sidebar and UI:** the sidebar shows a `Direct messages` section with existing DMs (counterpart
  Avatar, display name, Handle, and last activity) and a `New message` link. `/dm/new` uses the
  reusable MemberPicker (active Members only, excluding the acting Member) and creates nothing
  until the first Message is sent; sending creates the DM, refreshes Conversations, and navigates
  to `/dm/:conversationId`. The DM view shows the counterpart header and the shared
  `ConversationTimeline` (optimistic sending, same-key Retry, pagination, empty/error states,
  access-loss handling, and the inline Thread panel) with no Members panel or leave control. Replies
  in a DM Thread do not change `lastActivityAt` or DM order; root Thread metadata updates live. The
  other participant's sidebar
  gains the DM live from `conversation.updated` and the first Message from `message.created`; an
  open `/dm/:conversationId` route resolves from the same events, and reload/next fetch remains
  authoritative if an event is missed. See
  [Realtime WebSocket delivery in production](#realtime-websocket-delivery-in-production).
- **Logging and privacy:** DM request logs carry only method, opaque path, status, and duration;
  Message bodies, client keys, and emails never appear in logs or errors. No new environment
  bindings are required.

### Attachments and local R2 in production

Attachments store file bytes in workerd's local R2 through the `FILES` binding (declared in both
`wrangler.jsonc` and `wrangler.dev.jsonc` as `r2_buckets: [{ "binding": "FILES", "bucket_name":
"team-chat-attachments" }]`). No S3, MinIO, Cloudflare account, or sidecar service is involved.
Bytes live under `<data-dir>/r2/` in the `/data` volume; Attachment metadata lives in the Workspace
DO's SQLite database. Migration 8 adds the `attachments` and `attachment_cleanup` tables,
migration 9 adds Reaction storage, and migration 10 adds Mention storage; all run automatically on
upgrade and the next migration number is 11.

- **Uploads:** `POST /api/attachments` accepts one raw file stream for an active Member with a
  same-origin `Origin`, a required `Content-Length`, a UTF-8 percent-encoded
  `X-Team-Chat-Filename`, and a `Content-Type` (missing/blank defaults to
  `application/octet-stream`; malformed values `400`). The declared length is bounded at 25 MB
  before reading (`413 attachment_too_large`); the body is piped through a counting
  `TransformStream` into a `FixedLengthStream` and `R2.put` without buffering the whole file. Empty
  (`400 empty_attachment`), unknown-length/incomplete (`400 invalid_upload`), and malformed or
  path-like filename (`400 invalid_filename`) uploads are rejected; Caddy's `request_body` limit
  is 30 MB so 25 MB files plus headers pass through the proxy. Pending metadata is created before
  streaming so interrupted uploads are tracked by expiry cleanup; failed uploads discard metadata
  and queue the R2 key for deletion. The response is `201 { "attachment": { "id", "filename",
  "contentType", "byteSize" }, "expiresAt" }`.
- **Downloads:** `GET /api/attachments/:attachmentId` streams from R2 only for an active Member
  with current access to the Attachment's Conversation (Channel membership or DM participation;
  no Admin override). Pending, expired, deleted, unknown, malformed, and inaccessible Attachments
  all return the same `404 attachment_not_found`. Responses include the stored `Content-Type`,
  original filename (`Content-Disposition` with ASCII fallback and RFC 5987 `filename*`),
  `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and
  `Content-Security-Policy: default-src 'none'; sandbox`. PNG/JPEG/GIF/WebP preview inline; every
  other type, including SVG and HTML, is an `attachment` download. No public or presigned URLs
  exist, and Caddy proxy logs strip request/response headers so filenames and cookies do not
  appear in access logs. Body/size limits and timeouts are Caddy defaults plus the `request_body`
  cap; no extra proxy tuning is required for 25 MB uploads.
- **Claims, edits, deletes:** root, Reply, and DM sends accept an ordered list of 0–10 pending
  Attachment IDs owned by the sender; validation and claim happen atomically with Message
  creation (and failed claims create no Message or empty DM). Attachment-only Messages store
  `body: ""`. Message DTOs everywhere (including realtime events) carry `attachments`; Tombstones
  expose `[]`. Edits cannot change Attachments; an empty/whitespace edit is allowed only when the
  Message already has at least one Attachment. Deleting a Message removes its Attachment metadata
  in the same transaction, queues R2 object keys, attempts object deletion immediately, and retries
  failures via the maintenance alarm. Deleting a Message therefore denies downloads immediately
  even if R2 cleanup has to retry.
- **Pending expiry and cleanup alarms:** pending Attachments expire after 24 hours
  (`ATTACHMENT_PENDING_TTL_SECONDS`, default `86400`) and are rejected on claim/download at expiry
  even before metadata removal. The Workspace DO schedules a Durable Object alarm on the
  `ATTACHMENT_CLEANUP_SWEEP_SECONDS` cadence (default `60`) whenever pending or cleanup work
  exists, removes expired metadata and queues object keys in one SQL transaction, deletes queued
  R2 objects, removes queue rows only for successful deletes, and reschedules while work remains.
  Failed R2 deletes are retried on the next sweep (within a minute, never after the 24-hour TTL);
  the same path covers failed-upload cleanup and Message-deletion cleanup. Attached files never
  expire and are untouched by sweeps. A sweep failure logs a safe error event and schedules a
  retry; no filenames, keys, or bytes are logged. The DO also ensures an alarm exists on startup
  for persisted work.
- **UI and realtime:** the Channel/DM and Thread composers show per-file upload progress, Retry,
  Remove, and client-side 10-file/25 MB/empty-file errors; Attachment-only drafts are sendable.
  Sent Messages show inline previews for safe raster images (with loading/error fallback) and
  download cards with filename/content type/size for everything else. No new realtime event type
  is added: Message events carry the same `attachments` metadata, delivered only to sockets with
  current Conversation access. Clients reconnect and re-fetch history as before, recovering
  Attachment metadata with the Messages.
- **Health, logging, and backup implications:** `/api/health` keeps its established
  Worker/DO/SQLite contract; Attachment storage failures surface through upload/download responses
  and retried cleanup rather than health probes. Application logs never include Attachment
  filenames, bytes, request headers, or bodies; request events show only `/api/attachments` and
  `/api/attachments/<opaque id>`. `/data` now contains both `team-chat-Workspace/` (SQLite) and
  `r2/` (Attachment bytes): backups must copy the whole data directory while workerd is stopped;
  restoring only SQLite loses Attachment bytes and restoring only R2 loses Messages/metadata.
  Keep the Worker name, pinned workerd version, R2 binding name, and state layout stable across
  upgrades and restores. The production smoke uploads/downloads Attachments through Caddy,
  verifies R2 files in `/data`, and re-downloads an Attachment after a workerd restart.

### Realtime WebSocket delivery in production

Connected browser tabs receive live Message and Conversation updates over one authenticated
same-origin WebSocket per tab at `/ws`. Mutations remain HTTP; the WebSocket is server-push only and
keeps no replay log. Quick reference:

- **Upgrade contract:** `GET /ws` requires the `team_chat_session` cookie and an `Origin` exactly
  matching `APP_URL`. Non-GET returns `405 method_not_allowed`; a non-upgrade request returns
  `426 upgrade_required`; a missing or foreign `Origin` returns `403 origin_not_allowed` before
  authentication; a missing, invalid, expired, revoked, or deactivated session returns
  `401 unauthenticated`. Every rejection is structured JSON before any upgrade; no CORS headers are
  sent. The Worker validates, then forwards the authenticated upgrade to the Workspace DO, which
  re-validates Origin, method, and session before accepting; identity is never taken from
  client-supplied headers.
- **Mechanism:** the Workspace DO accepts the socket with the hibernatable WebSocket API
  (`ctx.acceptWebSocket`) and tags it with its User and session id. There is no in-memory socket
  registry and no new env binding; ticket 10's sockets, ticket 11's Threads, ticket 12's
  edit/delete fanout, ticket 13's Attachments, ticket 14's Reactions, and ticket 16's Mentions need
  no persistence beyond migrations 7 (`thread_version`), 8 (`attachments` and `attachment_cleanup`),
  9 (`messages.reactions_version` and `message_reactions`), and 10 (`message_mentions`; the next
  migration number is **11**). Ticket 13 carries `attachments` on every Message event without
  adding an event type; ticket 14 adds `reaction.updated` (see below); ticket 16 carries
  `mentions` on every Message event without adding an event type.
  Sockets survive DO hibernation/eviction; fanout and revocation read identity from the tags, and
  client frames are ignored. Events are best-effort after commit and may arrive before or after the
  HTTP response; clients reconcile by Message ID, client idempotency key, and sequence.
- **Events:** JSON `{ "type", "payload" }` envelopes:
  - `message.created` — root Message or Reply created in a Channel or DM (including a DM's first
    Message through the DM route and Replies through the Thread replies route), carrying the
    canonical Message (including any resolved `mentions`), Conversation ID, sequence,
    `clientMessageId`, `rootMessageId`, and `rootThread`. A root event has `rootMessageId: null`,
    `rootThread: null`, and the root's own `thread` metadata on `message.thread`; a Reply event has
    `message.thread: null`, the root ID in both `rootMessageId` and `message.rootMessageId`, and
    `rootThread` as the root's updated `{ replyCount, lastReplyAt, lastReplyAuthor, version }`
    summary; each Reply carries its own `mentions`. Sent only to sockets of active Members
    with current Conversation access (Channel membership or DM participants), including the
    sender's tabs; non-members, non-participants, Admins without access, removed/deactivated
    Members, and revoked sessions receive nothing. Idempotent replays do not re-emit.
  - `message.updated` — an edited Message (`PATCH /api/messages/:messageId`) carrying the canonical
    edited Message (with `editedAt` and its reconciled `mentions`), Conversation ID, sequence,
    `rootMessageId`, and `rootThread`
    (`null` for an edited root, the root's current summary for an edited Reply). Rejected edits
    emit nothing; delivery uses the same socket re-authorization as
    `message.created`; edits never change reply counts or `lastActivityAt`. Because Reaction
    summaries are viewer-specific (`reactedByMe`), ticket 14 rebuilds the canonical Message per
    receiving User inside the fanout transaction.
  - `message.deleted` — a Tombstoned Message (`DELETE /api/messages/:messageId`) carrying the
    canonical content-free Tombstone (`body: ""`, `deletedAt` set), Conversation ID, sequence,
    `rootMessageId`, and `rootThread`. Deleting a Reply carries the root's updated summary (reply
    count and last-reply metadata can decrease; `version` increments); deleting a root has
    `rootThread: null` and keeps the current summary on `message.thread`. Current Conversation
    members receive it, including when an Admin moderates a public Channel without being a member
    (the non-member Admin's own socket receives nothing); rejected second deletes emit nothing.
    Tombstones are viewer-neutral and carry `attachments: []`, `mentions: []`, and `reactions: []`
    with their last `reactionsVersion`.
  - `reaction.updated` — a changed Reaction add or own-Reaction remove on a live Message, carrying
    `{ conversationId, messageId, sequence, rootMessageId, message }` where `message` is the
    canonical Message with the receiving Member's updated Reaction summary (rebuilt per receiving
    User; all tabs of one User share it). Sent only to sockets of active Members with current
    Conversation access; idempotent no-ops emit nothing; Tombstoned Messages never emit a stale
    Reaction update (the Message is re-read after commit); deleting a Message emits only
    `message.deleted`. A Reply Reaction event carries root context and `message.thread: null`.
    Within a live Message the viewer-specific `message` preserves the structured `mentions` and
    `attachments` alongside `reactions`/`reactionsVersion`.
  - `conversation.updated` — per-User `ConversationSummary` (or `conversation: null, removed: true`)
    for DM creation (both participants), Channel creation (the creator's tabs), and Channel
    join/leave/add/remove (the affected Member only). Unaffected Members receive nothing, idempotent
    no-op membership changes emit nothing, and Channel creation is not a global broadcast. No emails
    appear in events.
  - `session.revoked` — best-effort pre-close notice `{ "reason": "session_revoked" |
    "membership_deactivated" }` sent just before the server closes a socket for revoked access.
  `read-state.updated` is reserved for a later ticket; clients ignore unknown or malformed frames,
  and the strict parser rejects malformed known payloads (including malformed, non-emoji,
  email-bearing, or Tombstone Reaction summaries, malformed or email-bearing Mention lists,
  reserved/uppercase/duplicate Mention references, and Tombstones carrying Mentions).
- **Revocation and close codes:** logout closes the current session's sockets; password change
  closes the User's other sessions' sockets while retaining the changing session; password reset and
  Membership deactivation close all of the User's sockets; signing in while presenting an existing
  session cookie rotates it out and closes its sockets. Revoked sessions and deactivated Members
  cannot reconnect (`401`; deactivated Members also cannot sign in). Close frames carry
  `4001 session_revoked` or `4002 membership_deactivated`. Each affected socket first receives the
  `session.revoked` notice so the UI can re-check auth and return to sign-in immediately; workerd's
  hibernatable WebSocket runtime may complete server-initiated TCP close asynchronously, but fanout
  re-checks session and Membership state before every delivery, so revoked sockets never receive
  later events.
- **Client reconnect and resync:** `src/web/realtime.tsx` opens one WebSocket per tab when the
  authenticated shell mounts (deriving `ws:`/`wss:` from the page origin, so the same code works via
  Vite, workerd, and Caddy), closes it on sign-out/unmount, and retries dropped connections with
  bounded exponential backoff and ±25% jitter (500 ms base, 10 s cap, 10 s handshake timeout). A
  subtle `Reconnecting…` state shows in the header while retrying. On reconnect it re-fetches auth
  state via `GET /api/auth/me` (rolling the session cookie), the shell re-fetches
  `GET /api/conversations`, the active timeline re-fetches its newest root page, and an open Thread
  panel re-fetches its newest Thread page, so edits and Tombstones missed while offline are
  recovered with no event replay; a
  `session.revoked` notice or revocation close re-checks auth and signs out to `/signin`. Multiple
  tabs share the session, stay consistent through events, and return to sign-in together when one
  tab signs out or the Member is deactivated.
- **Ingress and logs:** Caddy's `reverse_proxy` proxies the `/ws` upgrade without extra
  configuration; rejected upgrades return the app's JSON `401`/`403`/`426` through Caddy, and
  authenticated upgrades are logged with status `101`. Caddy access/runtime logs keep their
  header-stripping filter, and application logs record only the safe `GET /ws` request event;
  event frames, Message bodies, `session.revoked` details, cookies, tokens, and emails are never
  logged. A Caddy config reload or container restart drops WebSockets; clients reconnect and
  re-fetch state automatically.

### Password resets in production

V1 has no SMTP, so a password reset is an Admin-generated link delivered out of band. An Admin
opens the Members screen, picks an active Member in the Member picker, and generates a link:

```text
https://chat.example.com/reset#rst_<raw token>
```

The raw token is returned only in that one-time `resetUrl` response, in the URL **fragment**; only
its SHA-256 hash is stored in the Workspace SQLite database. The Members screen displays and copies
the link once (after a reload only status metadata remains). Each link is bound to one Member, is
single-use, expires 7 days after creation, and is superseded when a new link is generated for the
same Member; deactivating the Member also revokes pending links. Deactivated Members cannot receive
links (`409 member_deactivated`). The Admin member list exposes only reset metadata and derived
status (`Pending`, `Used`, `Revoked`, `Expired`) and never raw tokens, hashes, or URLs.

- **Reset flow:** opening `APP_URL/reset#<token>` loads the public `/reset` SPA route. The page reads
  the raw token from the fragment, clears it from the address bar, and sends it only in the
  `POST /api/password-resets/inspect` request body. For a valid pending link it shows the bound
  email and Workspace name, then collects and validates the new password (12–256 characters).
  `POST /api/password-resets/accept` installs a new salted PBKDF2 hash, consumes the link, revokes
  every session for the User, and returns `200 { "passwordReset": true }` with no new session; the
  User is sent to `/signin` to sign in with the new password. Old credentials stop working and
  replaying the link fails generically. `/reset` is also allowed for an already signed-in visitor;
  completing their own reset clears their stale session cookie. Another signed-in visitor opening
  the link does not lose their own session.
- **Unavailable links:** unknown, malformed, used, revoked, expired, and deactivated-Member tokens
  all produce the same generic `404 password_reset_unavailable` for inspection and acceptance,
  revealing no email or Workspace. The `/reset` page shows one generic “Reset link unavailable”
  state. Expired/revoked status is derived from timestamps with pure helpers tested with injected
  time; there is no test-only production clock.
- **Privacy and routing:** `/reset`, `/admin/members`, and `/admin/workspace` are client-side SPA
  paths served by workerd's single-page-application fallback; Worker-first routing remains `/api`,
  `/api/*`, `/ws`, `/ws/*`, and `/assets/*`. Reset tokens are accepted only in POST JSON bodies,
  never in API paths or query strings, and travel in URL fragments that browsers never send to
  Caddy or workerd, so they do not appear in Caddy access-log URIs; request bodies are never
  logged. A token in a query string is ignored, and `GET` on the reset API routes returns `405`.
- **Protection and throttling:** inspection, acceptance, and Admin reset-link creation require an
  `Origin` exactly matching `APP_URL`. Inspection and acceptance are throttled per deployment
  (`PASSWORD_RESET_INSPECT_RATE_LIMIT_*` and `PASSWORD_RESET_ACCEPT_RATE_LIMIT_*`, default 10
  attempts per 900 seconds); reset-link creation shares the per-Admin member-mutation throttle.
  Exhausted windows return `429 rate_limited` with `Retry-After`; rejected origins and invalid
  payloads consume no attempts, and rate-limited attempts never invalidate the link. Successful
  inspection and acceptance clear the relevant window.

## TLS requirements

- **Automatic HTTPS for a public domain.** Set `TEAM_CHAT_DOMAIN=chat.example.com` and
  `APP_URL=https://chat.example.com`. Caddy automatically obtains and renews certificates via ACME.
  The domain must resolve to this host and ports 80/tcp and 443/tcp must be reachable; Caddy uses
  port 80 for HTTP-01 challenges and the automatic HTTP→HTTPS redirect and port 443 for HTTPS
  (including TLS-ALPN challenges). 443/udp enables HTTP/3.
- **HTTPS is the public ingress.** `APP_URL` must use `https://` in production so generated links
  and future `Secure` cookies match the public origin. Plain HTTP requests to port 80 are answered
  with a `308 Permanent Redirect` to the HTTPS origin.
- **ACME identity.** `TEAM_CHAT_ACME_EMAIL` is passed to Caddy's global `email` option. DNS,
  firewall, and NAT must allow inbound 80/443 and outbound ACME/OCSP traffic from the `edge` network.
- **Local CA or HTTP equivalent.** No public DNS is needed for verification:
  - With `TEAM_CHAT_DOMAIN=localhost` and `APP_URL=https://localhost`, Caddy automatically uses its
    internal CA, serves HTTPS on 443, and redirects HTTP to HTTPS. The root certificate lives in the
    `caddy-data` volume at `/data/caddy/pki/authorities/local/root.crt`; extract it with
    `docker cp` and pass it to `curl --cacert` or install it in a test trust store. Caddy's attempt
    to install its root into the container trust store is disabled (`skip_install_trust`) because the
    root filesystem is read-only; browsers will warn until the root is trusted locally.
  - With `TEAM_CHAT_DOMAIN=http://localhost` and `APP_URL=http://localhost`, Caddy serves plain HTTP
    on port 80 with no TLS. `TEAM_CHAT_ACME_EMAIL` is still required by the Caddyfile's global
    configuration but no certificate is obtained.
- **Certificates are reissuable and excluded from application backups.** `caddy-data` and
  `caddy-config` hold only Caddy's certificate/ACME state; `data` is the authoritative application
  state. Backing up only `data` is sufficient for data recovery.
- **Caddy configuration reloads are not part of v1.** The admin API is disabled (`admin off`), and
  a Caddy config change or upgrade restarts the container; existing WebSocket connections close and
  clients reconnect.

## Hardening

Production image (`docker/production.Dockerfile`):

- Multi-stage build: `node:26.12.1-trixie-slim` installs dependencies with pnpm 12.29.0 from the
  frozen lockfile, builds `dist/web` (SPA) and prebundles `dist/worker/index.js` with the repository's
  existing `scripts/build.mjs`.
- Runtime stage is `cloudflare/workerd:1.20261214.1` with `no_bundle: true` in the existing
  `wrangler.jsonc`; only `dist/worker/index.js`, `dist/web/`, and `wrangler.jsonc` are copied.
  There is no shell, Node, pnpm, esbuild, or source in the runtime image.
- Runs as UID/GID `65532` with a read-only root filesystem. Only the named `/data` volume is
  writable; configuration is a read-only bind mount at `/etc/team-chat/production.env`.
- `cap_drop: [ALL]`, `no-new-privileges:true`, no published host ports, and no in-container Docker
  healthcheck (the distroless image has no shell or HTTP client).
- `stop_grace_period: 30s` gives SIGTERM time to drain requests and close SQLite cleanly before
  SIGKILL.
- Only the internal `backend` network is attached, so workerd has no route to the internet or other
  services.

Caddy:

- Read-only root filesystem (`caddy-data` and `caddy-config` are named volumes), `cap_drop: [ALL]`
  with only `NET_BIND_SERVICE` added for binding 80/443, `no-new-privileges:true`, admin API
  disabled, and its local trust-store installation disabled.
- Publishes only 80/443 (TCP, plus UDP 443 for HTTP/3), bound to all interfaces in production, or to
  `127.0.0.1` for local verification via `TEAM_CHAT_HTTP_BIND` / `TEAM_CHAT_HTTPS_BIND`.

Container logs are captured by the host's Docker logging driver (or journald) and rotated there.
If you use the default `json-file` driver without host rotation, configure rotation for the Docker
daemon or the services.

## Ingress behavior

- Caddy `reverse_proxy` forwards all HTTP traffic and HTTP/1.1 WebSocket upgrades to
  `workerd:8787`. Caddy does not serve the SPA or static files.
- `encode zstd gzip` compresses responses (workerd does not compress static assets itself). Hashed
  `/assets/*` keep their immutable cache headers; `index.html` and SPA fallback revalidate.
- Worker-first routing keeps unknown `/api/*` and `/ws/*` paths as structured JSON, never SPA HTML.
- `request_body { max_size 30MB }` leaves headroom above the 25 MB per-Attachment limit while
  bounding request bodies at the edge.
- Caddy actively probes `GET /api/health` every 5 seconds with a 2 second timeout and expects
  `200`. When workerd is unavailable, Caddy marks the upstream down and returns `503` (fail closed)
  until the health check recovers.
- Caddy proxies `/ws` upgrades automatically. The app rejects non-GET (`405`), non-upgrade (`426`),
  foreign-Origin (`403`), and unauthenticated (`401`) requests as structured JSON through the
  proxy; authenticated same-origin upgrades return `101` and receive `message.created` and
  `conversation.updated` events. `pnpm smoke:production` completes first-run setup and verifies an
  authenticated WebSocket handshake plus a live `message.created` event end-to-end through Caddy
  (and inspects Caddy's `101`/`401`/`403` access-log entries).

## Health checks and monitoring

`GET /api/health` is public and lightweight: it checks the Worker, the Workspace Durable Object, and
its SQLite store, returning `{ "status": "ok", "checks": { "worker": "ok", "workspace": "ok",
"storage": "ok" } }` with `200`, or `503` when unhealthy. It exposes no configuration, paths, token,
or error details.

Caddy is the in-stack active prober. There is intentionally no in-container Docker healthcheck
(the workerd image is distroless). For external alerting, point an uptime probe at
`https://<TEAM_CHAT_DOMAIN>/api/health` and alert on non-200 or on Caddy's `503` responses. Caddy
runtime and access logs are JSON on the host's Docker logging output.

## Logging

All three streams are JSON except workerd's own runtime lines:

- **Application logs:** JSON lines on workerd **stdout**, written with `console.log` by
  `src/worker/logging.ts`.
  - Request completion: `{"ts":"...","level":"info|warn|error","event":"request","msg":"request completed","method":"GET","path":"/api/health","status":200,"durationMs":1.2}`.
    `status >= 500` logs `error`, `4xx` logs `warn`.
  - Unhandled request errors: `event":"error"`, fixed `msg":"request failed"`, sanitized `errorName`,
    and method/path; the response is a structured `500 internal_error` with no error details.
  - Health-check failures: `event":"error"`, fixed `msg":"health check failed"`, sanitized
    `errorName`, and a safe check label (`workspace`).
- **workerd runtime logs:** plain text on **stderr** (for example `Listening on http://localhost:8787`).
- **Caddy logs:** JSON access logs on stdout and JSON runtime/error logs on stderr.

Safe logging is enforced by construction, not only by convention:

- The application logger accepts only allowlisted metadata (method, pathname, status, duration,
  error class name, safe check label, fixed message). It never accepts request/response headers,
  cookies, query strings, request bodies, error messages, stacks, Attachment bytes, or Message
  content. Paths are reduced to a bounded pathname; query strings and fragments are dropped; error
  messages never reach the log. Passwords, session tokens, invite/reset token bodies, and Message
  bodies therefore cannot be logged by application request/error logging.
- The sole intentional secret exception is the first-run setup URL and token printed to startup
  logs while setup is still required; once setup completes it is never logged again.
- Sign-in, sign-out, profile, and password-change requests are logged only as safe request-completion
  events (method, pathname, status, duration). Email addresses, passwords, current passwords, and
  session tokens never appear in any log stream, including on failed sign-in attempts.
- Invite, invite-inspection, and invite-acceptance requests are logged only as safe request-completion
  events (method, pathname, status, duration). Raw invite tokens, token hashes, invite URLs, invitee
  emails, and passwords never appear in any log stream; the raw token is returned only once in the
  Admin creation response body, which is not logged.
- Password-reset, Admin member-management, and Workspace requests are logged only as safe
  request-completion events (method, pathname, status, duration). Reset paths contain only opaque
  User/Member IDs; raw reset tokens, token hashes, reset URLs, reset emails, passwords, and session
  cookies never appear in any log stream. The raw reset token is returned only once in the Admin
  creation response body, which is not logged.
- Channel API requests are logged only as safe request-completion events (method, pathname,
  status, duration); paths contain only opaque Conversation/User IDs, and Channel creation or
  member-add bodies (slugs, User IDs) are not logged.
- Message read/send requests are logged only as safe request-completion events (method, pathname,
  status, duration); paths contain only the opaque Conversation ID, and Message bodies, client
  idempotency keys, author emails, and query values are never logged. Overlong-body `422`
  responses carry field errors that never echo the submitted text.
- WebSocket traffic logs only the safe request-completion event: `GET /ws` with status `101` for
  authenticated upgrades and `401`/`403`/`426` for rejected upgrades. Pushed event frames, Message
  bodies, `session.revoked` reasons, session cookies, and tokens never appear in any log stream.
- Invite and password-reset tokens are carried in the URL **fragment** and sent only in POST bodies,
  never in query strings or paths, so they do not appear in Caddy access-log URIs. SPA paths such as
  `/invite`, `/reset`, `/channels`, `/channels/:slug`, `/admin/invites`, `/admin/members`, and
  `/admin/workspace` are served by the static-assets fallback without passing the fragment to any
  server.
- Caddy's log filters delete `request>headers` and `resp_headers` from both access and runtime
  logs, so session cookies, `Authorization`, and future `Set-Cookie` headers are not logged even
  when a request fails upstream.

`docker compose logs workerd caddy` merges both container streams; use `docker logs` directly when
you need to distinguish container stdout from stderr.

## Data, persistence, and operations

- `/data` contains `team-chat-Workspace/` (SQLite state for the single Workspace Durable Object)
  and `r2/` (local R2 Attachment bytes). The named volume is created from the image and is owned
  by `65532:65532`; with the default project name it is `team-chat_data`. Attachment metadata is
  in SQLite while the bytes are in `r2/`; the two are one state unit and must be backed up and
  restored together. The Workerd R2 binding name (`FILES`) is part of this directory's layout;
  changing it or the Worker name invalidates existing Attachment bytes.
- The Worker name is fixed as `team-chat` in `wrangler.jsonc`; Durable Object storage keys include
  it, so changing the Worker name or workerd's state layout invalidates existing data.
- workerd never migrates stored state. The application owns versioned SQLite migrations, executed
  when the Workspace DO starts; running an older app against newer data is refused. Migrations 5
  (`messages`), 6 (`dm_conversations`), 7 (`messages.thread_version`), 8 (`attachments` and
  `attachment_cleanup`), 9 (`messages.reactions_version` and `message_reactions`), and 10
  (`message_mentions`) run automatically on upgrade of an existing data directory and are
  idempotent; the next migration number is 11.
  Ticket 10's realtime sockets use
  the hibernatable WebSocket API owned by the existing Workspace DO and add no persistence,
  migration, or env binding. Ticket 11's Threads and Replies reuse migration 5's
  `messages.root_message_id`, index, and triggers and likewise add no persistence, migration, or
  env binding. Ticket 12 adds only migration 7's `messages.thread_version` column (existing rows
  default to 0); edit/delete/Tombstone state uses migration 5's existing `edited_at`/`deleted_at`
  columns and triggers, and realtime `message.updated`/`message.deleted` fanout adds no
  persistence. Ticket 13 adds migration 8's Attachment metadata and cleanup queue (plus local R2
  bytes under `r2/`); Attachment rows are metadata-only and never store file bytes in SQLite.
  Ticket 14 adds migration 9's `messages.reactions_version` column (existing rows default to 0)
  and `message_reactions` table with its composite primary key, references, indexes, and
  live-Message/Conversation-match/immutable-row triggers; existing data directories upgrade in
  place, and Reaction deletion inside the Tombstone transaction uses the same SQLite database with
  no additional persistence or env binding. Ticket 16 adds migration 10's `message_mentions` table
  with its composite primary key, references, indexes, and live-Message/Conversation-match/
  active-Member/immutable-row triggers; existing data directories upgrade in place with no
  additional persistence, backfill, or env binding, and Mention rows are inserted on send,
  replaced on edit, and deleted on Tombstone inside the existing Message transactions.
- There is no zero-downtime upgrade: a restart briefly stops workerd and Caddy returns `503` for
  health-checked requests until recovery. Take a quiesced backup first; the ticket 18 backup script,
  restore procedure, 7 nightly/4 weekly retention, and upgrade rollback steps build on this stack
  (`team-chat_data`, graceful SIGTERM with 30s grace, `caddy-data` as reissuable).
- The setup token rotates on restart until the first Admin completes setup; complete first-run
  setup before exposing a fresh deployment publicly.

## Verification

### Automated production-like smoke

```sh
pnpm smoke:production
```

The smoke (`scripts/smoke-production.mjs`) requires Docker and free loopback ports 80/443. It uses a
unique Compose project `team-chat-smoke-*`, builds the real production image, runs workerd and Caddy
with `TEAM_CHAT_DOMAIN=localhost` (Caddy internal CA) bound to `127.0.0.1`, and verifies:

1. Production image: pinned workerd version, non-root user `65532:65532`, runtime command/args, and
   that `/bin/sh`, Node, and pnpm are absent from the runtime image.
2. Compose configuration and container state: only `caddy` and `workerd`; workerd non-root,
   read-only rootfs, `cap_drop: ALL`, no host ports, read-only env file, named `/data` volume, 30s
   stop grace period, private internal `backend` network; Caddy `2.11.9` read-only with
   `NET_BIND_SERVICE` only and loopback-published 80/443; `/data` owned by `65532:65532`.
3. TLS and ingress: HTTPS health with Caddy's internal CA (TLS 1.3, Caddy issuer), HTTP→HTTPS 308,
   SPA and SPA fallback served by workerd through Caddy, hashed assets with immutable caching and
   gzip + zstd compression, Worker-first JSON 404s, and `/ws` rejection through Caddy
   (unauthenticated `401`, foreign Origin `403`, structured JSON).
4. Authenticated realtime through Caddy: reads the setup token from workerd logs, completes
   first-run setup through HTTPS, opens a WebSocket to `wss://localhost/ws` with the session cookie
   and `Origin`, posts a Message to `#general`, and asserts the pushed `message.created` event
   (conversation, sequence, client idempotency key, Message body/author, no email), then confirms
   Caddy's access logs record the closed `/ws` upgrade as `101`.
5. Attachments through Caddy: uploads a PNG and an HTML file as streamed `POST /api/attachments`
   requests, claims both on a Message, verifies inline PNG and `attachment`-disposition HTML
   downloads with `nosniff`, exact byte round-trips through local R2, unauthenticated download
   `401`, foreign-Origin upload `403`, and no Attachment filename/body canaries in logs.
6. Caddy JSON access/runtime logs: JSON-only, TLS metadata, statuses/duration, no request/response
   headers, and no canary cookies, `Authorization` headers, or bodies in any log, including
   Attachment upload/download entries.
7. Application logs: JSON request events on stdout with expected levels and fields (including
   `/ws` `401`/`403`/`101` and Attachment upload/download), plain-text workerd runtime line on
   stderr, no canary secrets or Attachment filenames/bytes, and periodic Caddy active health-check
   requests observed at the configured ~5s interval with no client traffic.
8. Failover and persistence: graceful `docker compose stop workerd` (SIGTERM, exit 0), Caddy
   returning `503` after its health check fails and recording it, workerd restart with health
   recovering to `200`, Workspace SQLite files and local R2 Attachment files persisting in `/data`
   across the restart, and the seeded Attachment still streaming successfully after the restart.

The smoke tears down its containers, volumes, networks, and temporary files before exiting and
verifies no labeled resources remain. Set `SMOKE_KEEP=1` to leave the stack running for debugging
and print its env file, CA path, and teardown command.

### Local HTTPS verification by hand

```sh
# env/production.env for a local internal-CA run:
#   APP_URL=https://localhost
#   ENVIRONMENT=production
#   TEAM_CHAT_DOMAIN=localhost
#   TEAM_CHAT_ACME_EMAIL=ops@localhost.test

TEAM_CHAT_HTTP_BIND=127.0.0.1 TEAM_CHAT_HTTPS_BIND=127.0.0.1 docker compose up -d --build

docker cp "$(docker compose ps -q caddy):/data/caddy/pki/authorities/local/root.crt" /tmp/caddy-root.crt
curl --cacert /tmp/caddy-root.crt -fsS https://localhost/api/health
curl --cacert /tmp/caddy-root.crt -I -H 'Accept-Encoding: gzip' https://localhost/assets/<hashed>.js
curl -I http://localhost/          # 308 to https://localhost/
```

For plain HTTP instead, set `TEAM_CHAT_DOMAIN=http://localhost` and `APP_URL=http://localhost` (keep
a syntactically valid `TEAM_CHAT_ACME_EMAIL`) and request `http://localhost/api/health`.

### Related checks

- `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` cover the app, built SPA, health endpoint, browser
  smoke, and application JSON logging (including stdout/stderr separation and secret-free request
  logs), plus ticket 06's Admin Members, roles/status, Workspace rename, Member picker, and
  password-reset coverage and ticket 07/08 Channel and Message coverage at the running-app and
  Chromium browser seams (send/list authorization, idempotent retries and key conflicts,
  ordering/concurrency, sequence-cursor pagination, the 10,000-code-point boundary, Message
  preservation and attribution, sidebar last activity, optimistic pending/failed/retry states, and
  reload persistence), plus ticket 09 DM coverage at the same seams (first-Message creation,
  unique pair under concurrent first sends, self/group/unknown/deactivated recipient rejections,
  existing-DM sends, participant-only reads/sends with byte-identical non-participant and Admin
  not-found responses, participant deactivation and reactivation, DM pagination/10,000-code-point
  rules/sidebar metadata/restart persistence, the New message picker and empty-compose no-op,
  second-context refresh visibility, and non-participant direct-route denial), plus ticket 11 Thread
  coverage at the same seams (Thread read/send authorization and root validation, Reply
  idempotency/conflicts/concurrency, non-contiguous sequence pagination, root reply counts and
  last-reply metadata, live Reply fanout and reconnect refetch, and the Thread panel UI including
  pagination, optimistic Reply retry, live updates, empty/error states, and DM Threads), plus
  ticket 12 edit/delete/Tombstone and moderation coverage at the same seams (author edits/deletes,
  non-author and Admin-edit denials, public-Channel Admin moderation versus private-Channel/DM
  author-only rules, edit validation/10,000-code-point bounds, Tombstone inertness and preserved
  Replies/Thread metadata, versioned reply-count/last-reply updates, `message.updated`/
  `message.deleted` fanout and reconnect persistence, no body logging, and Chromium edit/delete/
  Tombstone/Thread-panel flows), plus ticket 13 Attachment coverage at the same seams (streamed
  upload/download, 25 MB and 10-file boundaries, malformed/empty/over-length uploads, arbitrary
  types and MIME/disposition/nosniff behavior, pending ownership and short-TTL alarm expiry/cleanup,
  atomic claims, concurrency, replay/conflicts, Attachment-only roots/Replies/DMs, empty-edit
  rules, Tombstone and Admin-moderation deletion cleanup, Conversation/Admin/deactivation access
  matrix, realtime Attachment metadata and non-member isolation, log hygiene, and Chromium upload
  progress/retry/remove, inline preview, download card, size/count errors, Thread/DM Attachments,
  deletion, and access flows), plus ticket 14 Reaction coverage at the same seams (emoji
  validation for astral/multi-codepoint and rejected values, root and Reply Reactions in Channels
  and DMs, idempotency/multiplicity/own-only removal and no Admin removal, the full access matrix
  with byte-identical not-found responses, Tombstone rejection and clearing on delete, duplicate
  and deterministic summaries, `reaction.updated` per-viewer fanout/isolation/no-op suppression
  and reconnect refetch, viewer-specific `message.updated`, logging privacy, and Chromium picker/
  toggle/counts/who-reacted/Tombstone/non-member/Admin/retry/reconnect flows), plus ticket 16
  formatting and Mention coverage at the same seams (Markdown subset parsing and unsafe-scheme/
  raw-HTML/image/iframe/script rejection with sanitizer unit tests, Mention token boundaries,
  email/code/link/escape/overlong/reserved exclusions and composer helpers, Channel/DM/root/Reply
  Mention resolution for active Members with Conversation access versus unknown/inactive/non-member/
  reserved/email/boundary cases, duplicate/case-insensitive/self resolution, edit reconciliation
  against access changes, Tombstone cleanup and inertness, realtime Mention payloads on
  create/edit/reaction/delete with reconnect refetch, email-free and log privacy, strict realtime
  Mention validation and timeline reconciliation, and Chromium rendered-format, DOM-safety,
  mention-chip-versus-plain-Handle, inline/live-edit reconciliation, Tombstone, and Channel/DM/
  Thread Reply autocomplete insertion flows).
- `pnpm dev:check` and `compose.dev.yaml` remain the containerized development stack.

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `open /etc/caddy/Caddyfile: permission denied` | Host file mode is too restrictive for Caddy with all capabilities dropped. `chmod 644 docker/Caddyfile`. |
| workerd exits immediately with an env-file error | `env/production.env` missing, unreadable by UID `65532`, or `TEAM_CHAT_*` missing. Copy the template and `chmod 644 env/production.env`. |
| Caddy does not get a certificate | Domain does not resolve to the host, ports 80/443 are blocked, or `TEAM_CHAT_DOMAIN` does not match `APP_URL`. Check `docker compose logs caddy` and DNS. |
| Caddy returns `503` | Its active health check against `/api/health` is failing; workerd logs show application errors. During startup or a workerd restart a brief 503 window is expected. |
| Ports 80/443 already in use | Stop the conflicting service, or use `TEAM_CHAT_HTTP_BIND`/`TEAM_CHAT_HTTPS_BIND` for a loopback/local run. The smoke requires free loopback 80/443. |
| Caddy/browser warns about the certificate locally | Caddy's internal CA root is not trusted on the client. Extract `root.crt` from `caddy-data` or use the `--cacert`/`SSL_CERT_FILE` mechanism. |
| State looks reset | Ensure the `data` volume is still mounted at `/data` and the Worker name/config is unchanged; `docker compose down -v` deletes the volume. |
| An invite link shows “Invite unavailable” | The link is malformed, was already used, was revoked, or is older than 7 days. Create a new invite from `/admin/invites` and deliver it out of band. |
| A Member cannot see the Invites, Members, or Workspace screens | `/admin/invites`, `/admin/members`, and `/admin/workspace` (and their APIs) are Admin-only; the server rejects non-Admins with `403 forbidden` and the SPA redirects them to `/`. Promote the Membership from `/admin/members`. |
| An Admin invite link is not shown after reload | The raw token and one-time link are returned only by the creation response and are never stored or listed again; create a new invite if the link was lost. |
| “At least one active Admin must remain in the Workspace” | The last active Admin cannot be demoted or deactivated. Promote another Member to Admin from `/admin/members` first; deactivated Admins do not count as active. |
| A Member cannot sign in | Check `/admin/members`: a Deactivated Membership is blocked with the generic credential error. Reactivate the Member; their next sign-in starts a fresh session. |
| A reset link shows “Reset link unavailable” | The link is malformed, was already used, was superseded by a newer link for that Member, was revoked by deactivation, or is older than 7 days. Generate a new link from `/admin/members` and deliver it out of band. |
| A password-reset link is not shown after reload | The raw token and one-time link are returned only by the creation response and are never stored or listed again; generate a new link (which revokes the previous pending one) if the link was lost. |
| A private Channel is missing from a Member's sidebar or `/channels` | Private Channels are hidden from the public directory and from non-members. A Channel member must add the Member from the Channel's Members section; the added Member sees it in their sidebar on their next load. |
| “You cannot open this Channel” on `/channels/:slug` | The Channel does not exist, or it is a private Channel the signed-in Member does not belong to (including Admins). Browse public Channels at `/channels`, or ask a Channel member to add them. |
| “Membership of #general is automatic and cannot be changed.” | `#general` is shared by every active Member and cannot be joined, left, or edited through membership actions; this is expected. |
| A Channel slug is rejected as already in use | Slugs are globally unique case-insensitively across public and private Channels and are immutable once created. Choose another slug; a private Channel's slug is still reserved even though the Channel is not listed. |
| A removed Member's sidebar still shows the Channel, or a new DM is missing from the sidebar | Removal and DM creation are pushed live as `conversation.updated` events; if the event is missed (for example during a connection drop), reloading or the next Conversations refresh removes/adds it. Removal drops access immediately at the API regardless. |
| The header shows “Reconnecting…” | The WebSocket dropped (network change, workerd/Caddy restart) and the tab is retrying with bounded backoff. On reconnect the client re-fetches auth, Conversations, and active history; if the session was revoked or the Membership deactivated it returns to sign-in instead. Check `docker compose logs workerd caddy` if retries persist. |
| A tab returns to sign-in unexpectedly | Logout, a password change from another session, a password reset, Membership deactivation, or session rotation revokes the session and closes its WebSockets. Sign in again with the current credentials (or ask an Admin to reactivate a deactivated Membership). |
| A Member's open Channel view moves to the join affordance or “Channel unavailable” while reading | Another Member removed them from the Channel, or they left. `conversation.updated` removed the Channel from their sidebar and the view moved to its access-lost state. |
| “Direct message unavailable” on `/dm/:conversationId` | The DM does not exist, or the signed-in Member is not one of its two participants (Admins have no override). The same generic state appears for unknown and inaccessible IDs. Start a new DM from `New message`; an existing DM appears in the sidebar for its participants. |
| A DM send to a Member fails with “Deactivated Members cannot be messaged” | The recipient’s Membership is deactivated and the DM route requires an active recipient. Reactivate the Member from `/admin/members`; an active participant can still read and post in an already-existing DM through its Conversation view. |
| A Message shows “Failed to send” | The send request failed (for example a network drop or an expected server error). The Message is still local to the tab; click `Retry` to resend it with the same idempotency key. Retrying after a lost response returns the original Message instead of duplicating it. |
| A Message is rejected as empty or over 10,000 characters | Text-only Messages must be non-empty; empty/whitespace bodies are valid only when at least one Attachment is included. Message bodies are limited to 10,000 Unicode code points; shorten the text or attach a file. |
| A send returns `409 client_message_id_conflict` | The client reused an idempotency key for a different Conversation, body, root, or ordered Attachment list. The app generates a fresh key per send; retries reuse their original key and Attachment IDs/order. Reload and compose a new Message if a stale client caused the conflict. |
| An Attachment upload is rejected | Common causes: file larger than 25 MB (`413 attachment_too_large`), empty file (`400 empty_attachment`), missing/unknown length (`400 invalid_upload`, the upload must send `Content-Length`), or a missing/malformed `X-Team-Chat-Filename`/`Content-Type` (`400 invalid_filename`/`invalid_content_type`). The composer validates count (10), size, and empty files before uploading and shows the server message otherwise. |
| An Attachment shows “expired” or “unavailable” when sending | Pending uploads expire after 24 hours (`ATTACHMENT_PENDING_TTL_SECONDS`) or were already claimed by another Message; expired metadata is removed by the maintenance alarm (`ATTACHMENT_CLEANUP_SWEEP_SECONDS`). Remove the failed Attachment and upload the file again. |
| An Attachment download returns `404 attachment_not_found` | The Attachment is pending, expired, deleted with its Message, unknown, or belongs to a Conversation the signed-in Member cannot currently access (private Channels and DMs are outside Admin reach; leaving/removal/deactivation revokes access immediately). One generic not-found is returned for every case so existence never leaks. |
| Attachment bytes are missing after a restore or data move | Attachment metadata is in Workspace SQLite and bytes are in `<data-dir>/r2/`; restore the entire `/data` directory (both `team-chat-Workspace/` and `r2/`) with matching ownership and the same pinned workerd version, Worker name, and `FILES` binding. Restoring only SQLite or only R2 loses one half. |
| A Message shows a pending/failed Attachment preview or card | Pending Attachments are not downloadable before the Message is sent, so optimistic local Messages render non-clickable cards; after the send reconciles, safe raster images preview inline and other files become download cards. A preview failure falls back to a download card. |
| Edits or deletes return `403 not_message_author` | Only the Message author may edit, and only the author (except an Admin moderating a public Channel) may delete. Admins never get edit access to others' Messages and have no delete override in private Channels or DMs. Ask the author to edit/delete, or use Workspace-level administration for abuse. |
| Edit, delete, or a new Reply returns `409 message_deleted` | The target Message is already a Tombstone. Tombstones are inert: they cannot be edited, deleted again, or replied to, and the UI hides those actions. `View thread` on a Tombstoned root still lets you read existing Replies. |
| An edit or delete in a private Channel or DM returns `404 channel_not_found` | The caller is not a member/participant of that Conversation. Private Channels and DMs are outside Admin reach; a non-member Admin gets the same byte-identical not-found response as an unknown Conversation. |
| An edit or delete shows “Could not…” or a permission error inline | The request failed (removed from the Conversation, Message deleted elsewhere, validation, or network). The inline error shows the server message. Reload or wait for the live update if another Member changed the Message; `401` returns to sign-in. |
| A Tombstoned root shows “View thread” instead of a reply count | Its live Replies have all been deleted, but Tombstone placeholders remain in the Thread. `View thread` still opens the Thread read-only; no Reply composer is offered. |
| History stops at the newest page | Use `Load older messages` at the top of the timeline; history is paged 50 at a time by sequence cursor and has no retention limit. |
| Older Thread Replies are missing | Use `Load older replies` at the top of the Thread panel; Replies are paged 50 at a time by sequence cursor. A dropped WebSocket or the header's `Reconnecting…` state triggers an automatic newest-page re-fetch of the open Thread and main timeline. |
| A Reply shows “Failed to send” | The Reply request failed (network drop or server error). The Reply stays local to the tab; click `Retry` to resend it with the same idempotency key. A retry after a lost response returns the original Reply and current root Thread metadata. |
| A Thread root or Reply link returns `404 thread_not_found` | The ID is not a root Message in that Conversation (unknown, a Reply, or from another Conversation) or the Conversation is inaccessible. Replies are single-level: open the root and use the Thread panel instead of replying to a Reply. |
| A Reaction add or remove returns `409 message_deleted` | The Message was deleted (it is a Tombstone). Tombstones are inert: Reactions are cleared on deletion and rejected afterwards; the UI re-fetches so the Tombstone replaces the Message and controls disappear. |
| A Reaction is rejected with `422 validation_failed` | The value is not one valid Unicode emoji sequence (for example text, a shortcode, multiple adjacent emoji, surrounding whitespace, an invisible/control character, or an overlong chain). Choose a single Unicode emoji; any valid emoji is accepted, not only the built-in picker grid. Custom emoji and images do not exist. |
| A Member cannot remove someone else's Reaction, or an Admin cannot remove another Member's Reaction | Reactions are own-only by design: every Member toggles only their own `(Message, Member, emoji)` tuple, and Admins have no reaction-removal override in any Conversation. A Member can remove only the Reaction they added. |
| A `@handle` in a Message stays plain text instead of becoming a chip | Mentions resolve only for active Members who currently have access to the Conversation: Channel members for Channels, the two active participants for DMs. Unknown, deactivated, non-member, non-participant, and reserved `@channel`/`@here`/`@everyone` tokens stay plain text; email-like text, tokens inside code spans/fences/links/HTML tags, overlong runs, and `\@handle` are also not Mentions. Add the Member to the Channel (or check they are active) and edit the Message if needed; the author must save an edit to reconcile. |
| Raw HTML, scripts, iframes, or images appear as literal text in a Message | This is the intended safe behavior: Messages render a Markdown subset and never interpret raw HTML, embeds, images, or iframes. Bold, italic, strikethrough, inline/fenced code, blockquotes, and safe `http:`/`https:`/`mailto:` links render; unsafe schemes such as `javascript:` and `data:` show only their label text. |
| A link in a Message is not clickable | Only `http:`, `https:`, and `mailto:` destinations render as links; scheme-less, relative, protocol-relative, and unsafe-scheme URLs stay plain text. Use a full safe URL in `[label](url)` syntax. |
| Handle autocomplete does not list a Member | Suggestions include only active Members with access to the current Conversation (Channel members, DM participants, or recipient plus self for a new DM) and exclude reserved `@channel`/`@here`/`@everyone` words. Refresh or re-open the Channel after membership changes; the active-Member directory is loaded when the Conversation view opens. |
| Editing a Message removed or added a mention chip incorrectly | Edits reconcile Mentions from the saved body against current Conversation access. If a Member was removed from the Channel or deactivated, their Handle becomes plain text after the next edit; re-add or reactivate them and edit again to restore the Mention. |

## Deferred to later tickets

- Tickets 15 and 17: read state/unread counts and the Mentions view (including unread Mentions and
  mention-based Thread participation); a standalone Threads inbox/follow remains out of v1.
  Channel Messages and the timeline/composer are delivered in tickets 08–14 and 16, including
  Attachments (local R2 binding, streamed upload/download, pending expiry/cleanup alarms, atomic
  claim, Attachment-only Messages, previews/download cards, and deletion cleanup), Unicode emoji
  Reactions on non-Tombstone Messages and Replies (migration 9: `messages.reactions_version` and
  `message_reactions`; add/remove endpoints; viewer-aware deterministic summaries on every Message
  surface; `reaction.updated` per-viewer fanout; Reaction clearing in the Tombstone transaction;
  the built-in Unicode picker and Reaction bar in the main timeline and Thread panel), and safe
  Markdown formatting plus structured direct Mentions (migration 10: `message_mentions`; parser/
  sanitizer and renderer safety; active-Member/Conversation-access resolution on send/edit/Reply/
  DM; reconciliation and Tombstone cleanup; `mentions` on every Message DTO and realtime event;
  composer Handle autocomplete for Channel, DM, and Thread Reply; mention chips versus plain
  Handles); 1:1 DMs (creation with the first Message, participant-only access, sidebar entries,
  and the shared timeline/composer) were delivered in ticket 09, realtime WebSocket
  delivery/reconnect in ticket 10, Threads and Replies in Channels and DMs in ticket 11, and
  edits/deletes/Tombstones and public-Channel Admin moderation in ticket 12. The Conversations
  response fills `lastActivityAt` from the newest root Message row for Channels and DMs (Replies,
  edits, and deletes do not change it), while `unreadCount` and `unreadMentionCount` remain neutral
  for later tickets. Thread metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`)
  is derived from non-Tombstone Replies with a monotonic `messages.thread_version` (migration 7), so
  deleting a Reply updates counts/last-reply metadata and clients merge by version. Tombstones are
  inert for edits, second deletes, new Replies, Attachment claims, Reactions, and Mentions, and
  `src/worker/domain/message-relations.ts` is the single hook where tickets 13/14/16 remove
  Attachment, Reaction, and Mention rows inside the Tombstone transaction (ticket 14 clears
  Reactions; ticket 13 queues R2 cleanup via the pending-cleanup/alarm pattern; ticket 15 excludes
  Tombstones from Unread). Mention rows (`message_mentions`) and the `mentions` Message DTO are the
  seams for ticket 17's Mentions view, unread Mentions, and mention-based Thread participation:
  ticket 17 must re-check current Conversation access, exclude Tombstones, and derive read state
  from ticket 15's Conversation and Thread read positions. The realtime envelope is ready for
  `read-state.updated`; the next migration number is **11**. DMs have no group, self, hide, leave,
  or close behavior. The Member picker/autocomplete, Channels, DM Conversation access helper, and
  Message/Attachment/Mention schema and DTO are in place for these tickets.
- Ticket 18: host-side nightly backup script/timer, restore drill, retention pruning, and upgrade
  rollback procedure; it must copy the whole `/data` directory so SQLite state and local R2
  Attachment bytes stay together, and the restore drill must verify an Attachment download.
- Ticket 19: full cross-feature Playwright smoke and release verification.
