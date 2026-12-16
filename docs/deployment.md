# Production deployment and operations

Team Chat runs as a small self-hosted Docker Compose stack on one Linux host: pinned
`cloudflare/workerd` serves the built React/Vite SPA, the HTTP API, and the realtime endpoint, and
Caddy terminates TLS and proxies traffic to workerd over a private network. There is no Postgres,
MinIO, S3, SMTP, CDN, or managed service, and workerd stores all Workspace state (SQLite plus local
R2 Attachment bytes) under one `/data` volume.

This document covers the production image, Compose stack, configuration, TLS, hardening, logging,
health checks, and local verification, including the ticket 06 Admin Members, Workspace settings,
and password-reset workflows, ticket 07 Channels, ticket 08 Channel Messages, and ticket 09 1:1
DMs. Backups, restore, and upgrade drills are ticket 18; live WebSocket traffic through Caddy is
verified when ticket 10 lands.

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
  Channel ordering stays `#general` first then slugs A–Z. When another Member removes a user, that
  user's open page refreshes on reload, its next fetch, or a denied Message send; live sidebar
  updates arrive with the ticket 10 realtime events.
- **Routing and protection:** `/channels` and `/channels/:slug` are client-side SPA paths served by
  workerd's single-page-application fallback; `#general` remains at `/`. The DM routes `/dm/new` and
  `/dm/:conversationId` use the same fallback and Worker-first boundaries. Channel creation,
  join/leave, and member add/remove require an `Origin` exactly matching `APP_URL`; Message and DM
  sends require it too. Unauthenticated and deactivated callers receive `401`. Channel, Message,
  and DM endpoints are not throttled in v1 (the spec defines no Channel, Message, or DM rate
  limits).

### Messages and the Channel timeline in production

Every active Channel member can send root Messages and read retained history from the Channel view;
Threads, edits/deletes, Attachments, Reactions, Mentions, read state, and live push arrive in
later tickets. The same Message rules, DTO, pagination, idempotency, and shared timeline/composer
apply to DMs delivered in ticket 09 (see
[Direct messages in production](#direct-messages-in-production)). Migration 5 adds the `messages`
table and triggers when the Workspace DO starts; upgrades run it automatically and it is safe on an
existing data directory.

- **Sending and idempotency:** `POST /api/conversations/:conversationId/messages` requires an active
  session, a same-origin `Origin`, and Channel membership, and accepts `{ "body", "clientMessageId" }`
  only. Bodies must be non-empty text of at most 10,000 Unicode code points; `clientMessageId` is a
  1–128 character client-generated key (`[A-Za-z0-9._:-]`). The Workspace DO transaction re-checks
  access, assigns the next per-Conversation `sequence`, and inserts the Message atomically,
  returning `201 { "message": Message }`. Retrying the same key and compatible payload returns the
  original Message with `200` and consumes no new sequence; reusing a key for a different
  Conversation or body returns `409 client_message_id_conflict`. Concurrent sends serialize in the
  DO, so identical retries create one Message and conflicting payloads have one winner. Bodies and
  client keys are never logged or echoed in errors. The endpoint accepts up to 128 KiB of JSON so a
  fully escaped 10,000-code-point body parses; larger bodies are `413 payload_too_large`.
- **History and access:** `GET /api/conversations/:conversationId/messages` returns root Messages
  newest-first as `{ "messages": [Message], "nextCursor": "<sequence>" | null }`; `limit` defaults
  to 50 and caps at 100, and `before=<nextCursor>` pages older Messages by stable sequence with no
  gaps or duplicates. Message authors use the email-free `{ id, handle, displayName, avatar }`
  shape, and each Message includes `rootMessageId`, `editedAt`, and `deletedAt` (all null here) for
  later Thread/edit/Tombstone compatibility. Public non-members receive
  `403 channel_member_required`; unknown Conversations and private Channels to non-members return
  byte-identical `404 channel_not_found`; DMs to non-participants return that same response and
  Admins have no override. Leaving or being removed drops
  access immediately while Messages remain for remaining Members and for a rejoin; deactivating an
  author blocks their session and sends (`401`) while their Messages stay readable with attribution.
  `#general` is readable and writable by every active Member.
- **Timeline and composer:** joined Channel views show chronological history with author Avatar,
  display name, `@handle`, timestamp, plain-text body, and state, plus `Load older messages` for
  cursor pagination and loading/empty/error/`Try again` states. The composer validates non-empty
  text and the 10,000-code-point limit inline, appends an optimistic `Sending…` Message with a
  generated idempotency key while disabling the composer, reconciles to the canonical Message and
  `Sent` on success, and marks failures `Failed to send` with a `Retry` that reuses the same key and
  never duplicates. Sends refresh Conversation summaries so sidebar last-activity times update;
  `401` returns to sign-in and `403`/`404` refreshes Conversations toward the join affordance or
  generic unavailable state. There is no WebSocket push, Thread panel, edit/delete, Attachment,
  Reaction, Mention, formatting, or read/unread UI yet.

### Direct messages in production

Every active Member can start a 1:1 DM with any other active Member. A DM is fixed to exactly two
participants, has no self-DM, group DM, leave, hide, or close, and is created only when its first
Message is sent. Migration 6 adds the `dm_conversations` table and triggers when the Workspace DO
starts; upgrades run it automatically and it is safe on an existing data directory. The next
migration number is 7.

- **Creation and sending:** `POST /api/dm/:recipientUserId/messages` requires an active session, a
  same-origin `Origin`, and an active recipient. The body is `{ "body", "clientMessageId" }` with
  the same validation and idempotency rules as Channel Messages; replies, Attachments, a body
  `recipientUserId`, and group-DM fields are rejected with `422`. In one Workspace DO transaction it either creates the
  fixed participant pair and DM Conversation with the sequence-1 first Message, or sends into the
  existing DM through the shared Conversation rules. A matching retry returns the original Message
  and Conversation (`200`); reusing the key for another target or content is `409
  client_message_id_conflict`. Concurrent first Messages between the same two Members resolve to
  one unique pair/DM. Self-DMs are `422`; unknown recipients are `404 member_not_found`;
  deactivated recipients are `409 member_not_active`. The response is
  `{ "conversation": ConversationSummary, "message": Message }`; no emails are included.
- **Participant-only access:** DM history and sends use the shared Conversation access boundary.
  Only the two fixed participants may read or post; non-participants, including Admins, receive the
  byte-identical `404 channel_not_found` response as an unknown Conversation. DMs never appear in a
  non-participant's sidebar or directory, and `/dm/:conversationId` shows one generic "Direct
  message unavailable" state for non-participants, Admins, and unknown IDs.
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
  access-loss handling) with no Members panel or leave control. The other participant sees the new
  DM after their next Conversations refresh or reload; live push and DM Conversation events arrive
  in ticket 10.
- **Logging and privacy:** DM request logs carry only method, opaque path, status, and duration;
  Message bodies, client keys, and emails never appear in logs or errors. No new environment
  bindings are required.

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
- Live WebSocket traffic through Caddy is verified when the realtime endpoint lands in ticket 10;
  until then `/ws` returns the Worker's structured `501 not_implemented` JSON through the proxy.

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
  and `r2/` (local R2 Attachment bytes once Attachments land). The named volume is created from the
  image and is owned by `65532:65532`; with the default project name it is `team-chat_data`.
- The Worker name is fixed as `team-chat` in `wrangler.jsonc`; Durable Object storage keys include
  it, so changing the Worker name or workerd's state layout invalidates existing data.
- workerd never migrates stored state. The application owns versioned SQLite migrations, executed
  when the Workspace DO starts; running an older app against newer data is refused. Migrations 5
  (`messages`) and 6 (`dm_conversations`) run automatically on upgrade of an existing data
  directory and are idempotent; the next migration number is 7.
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
   gzip + zstd compression, Worker-first JSON 404s, and `/ws` upgrade proxying (501 until ticket 10).
4. Caddy JSON access/runtime logs: JSON-only, TLS metadata, statuses/duration, no request/response
   headers, and no canary cookies, `Authorization` headers, or bodies in any log.
5. Application logs: JSON request events on stdout with expected levels and fields, plain-text
   workerd runtime line on stderr, no canary secrets, and periodic Caddy active health-check
   requests observed at the configured ~5s interval with no client traffic.
6. Failover and persistence: graceful `docker compose stop workerd` (SIGTERM, exit 0), Caddy
   returning `503` after its health check fails and recording it, workerd restart with health
   recovering to `200`, and Workspace SQLite files persisting in `/data` across the restart.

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
  second-context refresh visibility, and non-participant direct-route denial).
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
| A removed Member's sidebar still shows the Channel until reload | Live Conversation updates arrive with ticket 10. Removal already drops access immediately at the API; reloading, navigating, or a denied Message send fetches fresh Conversations and removes the Channel. |
| A new DM does not appear in the other participant's sidebar until reload | Live DM and Conversation updates arrive with ticket 10. The DM exists immediately at the API; the other participant sees it on their next Conversations refresh or reload. |
| “Direct message unavailable” on `/dm/:conversationId` | The DM does not exist, or the signed-in Member is not one of its two participants (Admins have no override). The same generic state appears for unknown and inaccessible IDs. Start a new DM from `New message`; an existing DM appears in the sidebar for its participants. |
| A DM send to a Member fails with “Deactivated Members cannot be messaged” | The recipient’s Membership is deactivated and the DM route requires an active recipient. Reactivate the Member from `/admin/members`; an active participant can still read and post in an already-existing DM through its Conversation view. |
| A Message shows “Failed to send” | The send request failed (for example a network drop or an expected server error). The Message is still local to the tab; click `Retry` to resend it with the same idempotency key. Retrying after a lost response returns the original Message instead of duplicating it. |
| A Message is rejected as empty or over 10,000 characters | Text-only Messages must be non-empty; Attachments do not exist until ticket 13. Message bodies are limited to 10,000 Unicode code points; shorten the text. |
| A send returns `409 client_message_id_conflict` | The client reused an idempotency key for a different Conversation or body. The app generates a fresh key per send; retries reuse their original key. Reload and compose a new Message if a stale client caused the conflict. |
| History stops at the newest page | Use `Load older messages` at the top of the timeline; history is paged 50 at a time by sequence cursor and has no retention limit. |

## Deferred to later tickets

- Ticket 10+: Threads and Replies, edits/deletes and Tombstones, Attachments, Reactions, Mentions,
  read state and unread counts, and realtime features. Channel Messages and the timeline/composer
  are delivered in ticket 08 and 1:1 DMs (creation with the first Message, participant-only
  access, sidebar entries, and the shared timeline/composer) in ticket 09; the Conversations
  response fills `lastActivityAt` from the newest root Message for Channels and DMs, while
  `unreadCount` and `unreadMentionCount` remain neutral for later tickets. Live push for new DMs
  and Messages is ticket 10, so the other DM participant sees a new DM after their next
  Conversations refresh or reload. DMs have no group, self, hide, leave, or close behavior. The
  Member picker, Channels, DM Conversation access helper, and Message schema/DTO are in place for
  these tickets.
- Ticket 10: live WebSocket upgrade, DM/Conversation event delivery, and verification through
  Caddy.
- Ticket 13: end-to-end 25 MB Attachment upload/download through Caddy (body limit and streaming
  configured here).
- Ticket 18: host-side nightly backup script/timer, restore drill, retention pruning, and upgrade
  rollback procedure.
- Ticket 19: full cross-feature Playwright smoke and release verification.
