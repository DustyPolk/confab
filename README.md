# Team Chat

A self-hosted, single-Workspace, Slack-style team chat for a small team, built on open-source
[workerd](https://github.com/cloudflare/workerd) with a SQLite-backed Workspace Durable Object and a
React + Vite single-page app. There is no Postgres, MinIO, S3, SMTP, or external CDN; the whole
application is one Worker, one Durable Object, and static assets served by workerd.

> **Current state: Team Chat V1 (tickets 01–19).** The containerized development stack, pinned workerd runtime with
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
> Member session, and deployment-configurable invite throttling with Origin checks. Ticket 06 adds
> Workspace administration: Admin Member listing with emails, roles, status, timestamps, Avatars,
> and reset-link metadata; promote/demote with last-active-Admin protection and immediate
> authorization changes; deactivate/reactivate with immediate session and reset-link revocation and
> preserved identity; single-use 7-day password-reset links, a public `/reset` page, and reset
> inspection/acceptance with all-session revocation; Admin Workspace rename; an active-only
> email-free Member picker reused for reset-link creation; and the `/admin/members` and
> `/admin/workspace` Admin screens. Ticket 07 adds public and private Channels: a public Channel
> directory with joined state, Channel creation with immutable unique lowercase slugs and visibility,
> self-service join/leave for public Channels, Channel member listing and add/remove management
> through the reusable MemberPicker, private Channel hiding and not-found responses for non-members
> (including Admins), fixed `#general` membership, `GET /api/conversations` sidebar summaries, the
> `/channels` directory and `/channels/:slug` Channel views, and sidebar navigation that updates
> after create, join, leave, and removal. Ticket 08 adds Channel messaging: migration 5 (`messages`
> with per-Conversation sequences, idempotency keys, and future-proof Thread/edit/delete columns),
> `GET`/`POST /api/conversations/:conversationId/messages` with newest-first sequence-cursor
> pagination, idempotent retries, conflict detection, 10,000-code-point validation, and the full
> Channel access boundary, `lastActivityAt` in Conversation summaries, and the Channel timeline and
> composer with optimistic pending/sent/failed states, same-key Retry, older-Message pagination,
> and sidebar last-activity updates. Ticket 09 adds 1:1 DMs: migration 6 (`dm_conversations`, a
> fixed two-participant pair with a unique unordered pair and immutable/no-delete triggers),
> `POST /api/dm/:recipientUserId/messages` creating the DM Conversation and its sequence-1 first
> Message atomically with idempotent retries and concurrent-pair resolution, participant-only DM
> access through the shared Conversation access helper, DM entries in `GET /api/conversations` with
> email-free counterpart display data and `lastActivityAt`, the sidebar Direct messages section and
> New message picker, the `/dm/new` and `/dm/:conversationId` views over a shared
> `ConversationTimeline`, and unit, running-app, and Chromium coverage. Ticket 10 adds realtime
> delivery: an authenticated same-origin `/ws` WebSocket hosted by the Workspace DO with
> hibernatable, tagged sockets; access-checked `message.created` fanout to current Channel members
> and DM participants; per-User `conversation.updated` events for DM creation and Channel
> membership changes; socket closure on logout, password change/reset, sign-in rotation, and
> Membership deactivation (and, after the review follow-up, invite-acceptance rotation); one
> WebSocket per tab with bounded exponential-backoff and jitter
> reconnect, auth/session/Conversations/active-history re-fetch, prompt sign-out on revocation, and
> live sidebar/timeline updates that reconcile with optimistic sends; plus unit, running-app, and
> Chromium coverage and an authenticated WebSocket check through Caddy. Ticket 11 adds single-level
> Threads and Replies in Channels and DMs: `GET /api/conversations/:conversationId/threads/:rootMessageId`
> and `POST …/threads/:rootMessageId/replies` over the existing `messages.root_message_id` schema,
> derived root Thread metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`) on main-timeline
> roots and Thread roots, reply/page metadata and Conversation `latestSequence` for gap detection,
> `rootThread` metadata on live `message.created` Reply events, an inline Thread panel with root +
> chronological Replies, older-Reply pagination, optimistic Replies with same-key Retry, loading/
> empty/error states, live updates in both the main timeline and panel, reconnect re-fetch, and
> unit, running-app, and Chromium coverage. Ticket 12 adds author-only Message edits and deletes,
> content-free Tombstones, public-Channel Admin moderation with no private-Channel or DM override,
> migration 7 (`messages.thread_version`) with Thread metadata derived from non-Tombstone Replies
> and versioned client reconciliation, `message.updated`/`message.deleted` realtime events, inline
> edit/delete/Tombstone UI in the main timeline and Thread panel, and unit, running-app, and
> Chromium coverage. Ticket 13 adds Attachments: the local R2 `FILES` binding under the data
> directory, migration 8 (`attachments` metadata plus the `attachment_cleanup` queue), streamed
> 25 MB uploads and 24-hour pending expiry with Workspace DO alarm sweeps and retried R2 cleanup,
> Conversation-access streaming downloads with inline safe-raster previews and attachment
> dispositions, atomic claim on Message creation (including Attachment-only roots, Replies, and
> DMs), Attachment removal on edit/delete/Tombstone, composer upload progress/retry/remove UI,
> timeline previews/download cards, and unit, running-app, Chromium, and production-smoke
> coverage. Ticket 14 adds Message Reactions: migration 9 (`message_reactions` keyed by
> `(message_id, user_id, emoji)` with uniqueness, Conversation/Message/User references, indexes,
> live-Message and immutable-row triggers, plus `messages.reactions_version`), a shared Unicode
> emoji validation rule (single emoji sequences, multi-codepoint ZWJ/flag/keycap/tag sequences
> allowed; custom emoji, images, text, whitespace, control/invisible characters, and overlong
> values rejected), `POST /api/messages/:messageId/reactions` and `DELETE
> /api/messages/:messageId/reactions/:emoji` for Conversation members on non-Tombstone roots and
> Replies in Channels and DMs (idempotent add/remove, multiple distinct emoji, own-only removal,
> no Admin removal, `409 message_deleted` for Tombstones), viewer-aware deterministic Reaction
> summaries (`reactions`, `reactionsVersion`) on every Message surface and rendering path, the
> viewer-specific `reaction.updated` event with access-checked per-User fanout, Reaction clearing
> in the Tombstone transaction, the built-in Unicode picker (fixed grid plus a validated free-entry
> field for any valid Unicode emoji) and permission-aware Reaction controls in the main timeline and
> Thread panel (counts, who reacted, own toggle, pending/error/Retry states), and unit,
> running-app, and Chromium coverage. Ticket 15 adds server-side read state and
> derived unread counts: migration 10 (`conversation_read_positions`, `thread_participants`, indexes,
> monotonic/capped/root-bound triggers, and backfill for existing Channel memberships, DM
> participants, and Thread authors), pure read/unread arithmetic helpers, `POST
> /api/conversations/:conversationId/read` and `POST
> /api/conversations/:conversationId/threads/:rootMessageId/read` (monotonic, capped, older
> submissions as safe no-ops, non-participant Thread reads as no-ops), real `unreadCount` in
> `GET /api/conversations`, viewer-specific `threadParticipant`/`unreadReplyCount` on root Messages
> plus `threadState` on Thread responses without changing the shared versioned `ThreadSummary`, the
> read-state events and per-User `read-state.updated` fanout to all tabs of the affected Member
> (Conversation unread changes on root creation/Tombstone; Thread unread changes on Reply
> creation/Tombstone; explicit read responses; never to other Users), live sidebar unread badges
> with a mention-indicator slot, unread Reply indicators on Thread roots for participants only, and
> visibility-gated, coalesced, monotonic auto-read marking for the open Conversation and Thread
> panel, including multi-tab sync and reconnect/re-fetch. Ticket 16 adds safe Markdown formatting and
> structured direct Mentions: migration 11 (`message_mentions` keyed by `(message_id,
> mentioned_user_id)` with Conversation/Message/User references, indexes, live-Message,
> Conversation-match, active-Member, and immutable-row triggers), a dependency-free safe Markdown
> subset parser and React renderer (bold, italic, strikethrough, inline code, fenced code blocks,
> blockquotes, and safe `http:`/`https:`/`mailto:` links; raw HTML, scripts, embeds, images,
> iframes, and unsafe schemes are never rendered), structured direct `@handle` Mentions resolved
> inside the Message transaction only for active Members with Conversation access (unknown,
> inactive, non-member, reserved `@channel`/`@here`/`@everyone`, code/link, and email-like text
> stay plain), Mention reconciliation on edit and cleanup on Tombstone, `mentions` on every Message
> DTO and realtime event, accessible composer Handle autocomplete for Channel, DM, and Thread
> Reply composers, and unit, running-app, and Chromium coverage. Ticket 17 completes Mentions:
> migration 12 (`message_mentions_user_created_idx` ordering index plus a backfill of
> mention-created Thread participants from existing Mention rows), derived unread Mention counts
> on `ConversationSummary`, `ConversationReadState`, and `ThreadReadState`, mention-based Thread
> participation for root and Reply Mentions in Channels and DMs (initialized immediately before
> the mentioning Message, reconciled atomically on sends/edits/deletes/Tombstones, with
> root/Reply authors and advanced positions preserved), `GET /api/mentions` (the acting Member's
> direct Mentions newest-first with a stable cursor, default-50/cap-100 paging, Conversation and
> Thread context, viewer-specific canonical Messages, derived read/unread state, and current
> Conversation-access filtering), targeted per-User `read-state.updated` fanout for live Mention
> counts, Thread participation, and combined Thread+Conversation read updates, the `/mentions`
> web view (loading/empty/error/retry, cursor paging, Markdown/mention rendering, read/unread
> styling, Conversation links and `?thread=` Reply deep links) with sidebar mention-count badges
> and a Mentions navigation indicator, and unit, running-app, and Chromium coverage. Ticket 18 adds host-side quiesced backups with 7 nightly + 4
> weekly retention, a tested restore procedure with rollback, the pinned-version upgrade runbook, and
> an operational backup/restore test (`pnpm test:backup-restore`). Ticket 19 completes the V1
> release pass: a cross-feature Chromium journey (`test/browser/release-smoke.spec.ts`), a
> cross-feature production-smoke check through Caddy, backup/restore evidence for migrations 9–12
> data (read state, Reactions, Mentions, and mention-created Thread participation), a Thread
> deep-link URL-sync fix (closing a Thread clears `?thread=`; opening records it; Back/Forward
> restores it), and [docs/release-notes.md](docs/release-notes.md) with the verified commands,
> results, pinned versions, audit, and known deferred/out-of-scope items. Review follow-up fixes
> after ticket 19 close the rotated-out session's socket on invite acceptance, report the R2 `files`
> binding in `/api/health`, allow any valid Unicode emoji through the Reactions picker, and reconcile
> the session-cookie, storage-containment, and test-seam documentation with the implemented and
> tested behavior. A post-release dev-stack fix anchors Vite's `/api` and `/ws` proxy keys so Vite
> modules such as `src/web/api.ts` (`/api.ts`) are not forwarded to workerd; the dev-stack check now
> guards this path, and a dev `workerd` healthcheck keeps the Workspace DO warm so idle eviction
> cannot rotate the first-run setup token between reading it and submitting it.

## Pinned toolchain

| Piece | Version |
| --- | --- |
| workerd | `1.20261214.1` (npm binary for tests, `cloudflare/workerd` image in production) |
| Caddy | `2.11.9` (production ingress image; certificate/ACME state is reissuable and excluded from backups) |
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
- **Setup token stability:** the dev `workerd` service has a Docker healthcheck that probes
  `/api/health` every 5 seconds, keeping the Workspace DO instance warm while the stack is
  running. Without that probe, workerd can evict an idle DO before setup, which reruns the DO
  startup hook and rotates the first-run setup token; production Caddy's active health checks
  provide the same keepalive. Using the token from the latest `first-run setup required` log line
  after the stack is healthy avoids a stale token.
- **Stop** the stack with `docker compose -f compose.dev.yaml down` (SIGTERM, graceful workerd exit).
- The development image is not the hardened production image; see
  [Production deployment](#production-deployment-self-hosted) for the multi-stage production image,
  Caddy ingress, and production Compose.
- Host scripts `pnpm dev:worker` and `pnpm dev:web` exist for running both processes directly on a
  host with Node 26+ and `pnpm install` done, but Docker is the normal workflow. With `pnpm dev:worker`,
  the setup log line appears on stdout.

`scripts/check-dev-stack.mjs` verifies the running stack end-to-end through the Vite port: health
(reaching the Workspace DO and R2 binding), the Vite SPA shell with its HMR client, Vite serving its
own source modules such as `src/web/api.ts` at `/api.ts` (the `/api` proxy is anchored to `/api` and
`/api/*`, so module URLs are not mistaken for API calls), Worker-first JSON routing for unknown
`/api` paths, and that `/ws` traffic is proxied to workerd (plain GET asks for an upgrade, an
unauthenticated upgrade returns `401`, and a foreign `Origin` returns `403`, all as JSON).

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
tokens) are a single generic `404` (`invite_unavailable`) that leaks no email or Workspace;
unavailable password-reset links (unknown, malformed, used, revoked, expired, or belonging to a
deactivated Member) are a single generic `404` (`password_reset_unavailable`) that leaks no email or
Workspace; non-Admin access to Admin endpoints is `403` (`forbidden`); closed setup, taken invite
emails/Handles, non-pending invite revocation, last-active-Admin protection (`last_admin`), and
reset links for deactivated Members (`member_deactivated`) are `409`; unknown Member targets are
`404` (`member_not_found`); throttling is `429` (`rate_limited`) with `Retry-After`; oversized JSON
bodies are `413`. Channel operations add `404 channel_not_found` (unknown Channel, or a private
Channel to a non-member), `403 channel_member_required` (a public Channel the caller has not
joined), `403 general_channel_fixed` (`#general` membership is automatic), `409 slug_taken`
(duplicate Channel slug), and `409 member_not_active` (adding a deactivated Member to a Channel);
unknown Member targets remain `404 member_not_found`. Message operations reuse the same
Conversation access outcomes (`403 channel_member_required` for a public Channel non-member;
byte-identical `404 channel_not_found` for unknown Conversations, private Channels to non-members,
and DMs to non-participants including Admins) and add `409 client_message_id_conflict` (reusing an
idempotency key for a different target or content); Message bodies over 10,000 code points and
empty text are `422 validation_failed`. Thread reads and Reply sends reuse the same Conversation
access outcomes and add `404 thread_not_found`, returned identically when the root ID is unknown, is
a Reply rather than a root, or belongs to another Conversation (the root is addressed by the route,
so supplying `rootMessageId` in a Reply body is a `422 validation_failed` field error); Reply
validation and `client_message_id_conflict` reuse the root Message rules. Conversation and Thread
read routes reuse the same Conversation access outcomes and Thread-root validation (`404
thread_not_found` for an unknown root, a Reply ID, or a root from another Conversation); their body
is `{}` or `{ "sequence": <non-negative safe integer> }` (every other field is a `422
validation_failed` field error), and non-POST methods are `405 method_not_allowed` with `Allow:
POST`. Edit and delete routes add
`403 not_message_author` (non-author edit, or non-author delete where the caller is not a
public-Channel Admin), `404 message_not_found` (unknown Message ID), and `409 message_deleted`
(Tombstoned edit, second delete, or new Reply to a Tombstoned root); a Tombstoned root remains
readable through the Thread route. DM sends additionally reject a self-DM, a body
`recipientUserId`, and group-DM request fields with `422 validation_failed`
(`fields.recipientUserId` or the offending group field), an unknown recipient with
`404 member_not_found`, and a deactivated recipient with `409 member_not_active`. No CORS headers
are ever sent.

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
| `POST /api/invites/accept` | Public | Requires a same-origin `Origin` and is throttled; accepts `token`, `handle`, `displayName`, and `password` in the body (never an email); creates the User with the invite's bound email, an active Member Membership, `#general` membership, and a fresh session (rotating out and closing the WebSockets of any session cookie presented on the request); consumes the invite; returns `201` with the session state and `Set-Cookie`. |
| `GET /api/admin/invites` | Admin | Lists invite metadata and derived status (`pending`, `used`, `revoked`, `expired`) newest-first; never returns raw tokens, token hashes, or invite URLs. |
| `POST /api/admin/invites` | Admin | Requires a same-origin `Origin` and is throttled per Admin; accepts `email`, rejects emails already belonging to a User (`409 email_taken`), and returns `201` with invite metadata plus the one-time `inviteUrl` whose raw token is in the URL fragment. |
| `DELETE /api/admin/invites/:inviteId` | Admin | Requires a same-origin `Origin` and is throttled per Admin; revokes a pending invite (`409 invite_not_pending` for used, revoked, or expired invites; `404 invite_not_found` for unknown ids) and returns the updated metadata. |
| `GET /api/workspace` | Active session | Returns `{ "workspace": { "id", "name", "createdAt" } }`; unauthenticated and deactivated callers receive `401`. |
| `PATCH /api/workspace` | Admin | Requires a same-origin `Origin` and is throttled per Admin; accepts `name` (1–80 characters, trimmed) and returns the updated Workspace summary. Persists across restart and is reflected in every later session/Workspace read. |
| `GET /api/members` | Active session | Returns active Members only for pickers: `{ "members": [{ "id", "handle", "displayName", "avatar" }] }`, sorted by display name then Handle. Never includes emails, roles, status, or timestamps. |
| `GET /api/admin/members` | Admin | Lists every Member (active and deactivated) oldest-first with `id`, `email`, `handle`, `displayName`, `avatar`, `role`, `status`, `createdAt`, `joinedAt`, `updatedAt`, and latest `passwordReset` metadata (or `null`). Never returns raw tokens, token hashes, or reset URLs. |
| `PATCH /api/admin/members/:userId` | Admin | Requires a same-origin `Origin` and is throttled per Admin; changes `role` (`admin`/`member`) and/or `status` (`active`/`deactivated`). Enforces at least one active Admin (`409 last_admin`), revokes all sessions and pending reset links on deactivation in the same transaction, ensures `#general` membership on reactivation, and returns the updated Member summary. Identity fields and passwords are rejected with per-field `422` errors. |
| `POST /api/admin/members/:userId/password-resets` | Admin | Requires a same-origin `Origin` and shares the per-Admin member-mutation throttle; creates a single-use 7-day reset link for an active Member, revoking any older pending link, and returns `201` with reset metadata plus the one-time `resetUrl` whose raw token (`rst_…`) is in the URL fragment. Rejects deactivated Members with `409 member_deactivated`. |
| `GET /api/channels` | Active session | Lists public Channels including `#general` with `{ "id", "slug", "visibility", "isGeneral", "joined" }`, ordered `#general` first then slug. Private Channels are never listed. |
| `POST /api/channels` | Active session | Requires a same-origin `Origin`; accepts `slug` (1–50 lowercase letters, digits, or hyphens, trimmed and lowercased) and `visibility` (`public`/`private`), rejects reserved `general`, duplicates (`409 slug_taken`), and unsupported fields; atomically creates the Channel and the creator's membership and returns `201 { "channel": { … } }`. |
| `POST /api/channels/:channelId/join` | Active session | Joins a public Channel idempotently; refuses `#general` (`403 general_channel_fixed`); non-members of a private Channel get `404 channel_not_found`; returns the Channel summary with `joined: true`. |
| `POST /api/channels/:channelId/leave` | Active session | Leaves a Channel idempotently and drops access immediately; refuses `#general`; non-members of a private Channel get `404 channel_not_found`; returns the Channel summary with `joined: false`. |
| `GET /api/channels/:channelId/members` | Channel member | Lists the Channel's active Members as `{ "members": [{ "id", "handle", "displayName", "avatar" }] }` (never emails). Non-members of a public Channel get `403 channel_member_required`; non-members of a private Channel get `404 channel_not_found`. |
| `POST /api/channels/:channelId/members` | Channel member | Requires a same-origin `Origin`; accepts `{ "userId" }` for an active Member, is idempotent, refuses `#general`, and returns `{ "member": { … } }`. Deactivated targets are `409 member_not_active`; unknown targets are `404 member_not_found`. |
| `DELETE /api/channels/:channelId/members/:userId` | Channel member | Requires a same-origin `Origin`; removes a Member (including self) immediately and idempotently, refuses `#general`, and returns `{ "removed": boolean }`. Unknown target Users are `404 member_not_found`. |
| `GET /api/conversations/:conversationId/messages` | Conversation member (Channel member or DM participant) | Returns main-timeline root Messages only, newest-first by sequence cursor: `{ "messages": [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`. `limit` defaults to 50 and is capped at 100; `before=<nextCursor>` pages older roots. Each root Message includes author (`id`, `handle`, `displayName`, derived `avatar`), `body` (`""` on a Tombstone or Attachment-only Message), `attachments` (ordered `{ id, filename, contentType, byteSize }` metadata; `[]` on a Tombstone), `sequence`, `clientMessageId`, `rootMessageId: null`, derived `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, and monotonic `version`; `replyCount`/last-reply derive from non-Tombstone Replies and are empty when there are none), `editedAt`, `deletedAt` (non-null on a Tombstone), and viewer-specific Thread fields
`threadParticipant` (true only when the requesting Member participates in the root's Thread) and
`unreadReplyCount` (non-Tombstone Replies by others after the Member's Thread read position; `0` for
non-participants, with both fields always `false`/`0` on Replies). Tombstoned roots stay in position in timeline order. Replies never appear and never affect root ordering. `latestSequence` is the Conversation sequence counter at snapshot time (Replies share it) for client gap detection. Never includes emails; no Admin override. DMs are readable only by their two fixed participants; non-participants (including Admins) receive the byte-identical `404 channel_not_found` response as an unknown Conversation. |
| `POST /api/conversations/:conversationId/messages` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; accepts `{ "body", "clientMessageId", "attachmentIds" }`, where `attachmentIds` is an optional ordered list of 0–10 unique pending Attachment IDs owned by the sender. The body is text of at most 10,000 Unicode code points and may be empty or whitespace-only only when at least one Attachment is referenced (Attachment-only Messages store `body: ""`); supplying `rootMessageId` is rejected (`422`) because Replies use the Thread replies route. One Workspace DO transaction validates and claims every referenced pending Attachment (ownership, pending/expired state, 10-per-Message cap), assigns the next per-Conversation sequence, inserts the Message, and links the Attachments in display order atomically; claim failures return `422 validation_failed` with `fields.attachmentIds` (too many, unavailable/invalid/foreign, already-claimed, or expired) and commit nothing. Returns `201 { "message": Message }` (root carrying current, initially empty `thread` metadata and its `attachments`). A matching retry (same Conversation, canonical body, root, and ordered Attachment list) returns the original Message with `200` and its current Thread metadata without consuming a sequence or re-claiming; reusing a key for a different Conversation/body/root/Attachment list returns `409 client_message_id_conflict`. For DMs, only the two participants may post; non-participants receive the same byte-identical `404 channel_not_found` as an unknown Conversation. |
| `GET /api/conversations/:conversationId/threads/:rootMessageId` | Conversation member (Channel member or DM participant) | Returns the Thread root and one newest-first page of its Replies by Conversation sequence: `{ "root": Message, "replies": [Message], "nextCursor": "<sequence>" | null, "replyCount": number, "latestSequence": number, "threadState": ThreadReadState }`. `root` is a root Message with current `thread` metadata (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`), its `attachments`, and viewer-specific `threadParticipant`/`unreadReplyCount`; `threadState` carries the requesting Member's Thread participation, read position, Thread sequence frontier, and derived unread Reply/mention counts (`participant: false`, `readSequence: null`, `unreadReplyCount: 0` for non-participants); each Reply is a normal Message with `rootMessageId` set, `thread: null`, and its own `attachments`, and a Tombstoned Reply stays in `replies` as a content-free placeholder. `replyCount` counts only non-Tombstone Replies. `limit` defaults to 50 and is capped at 100; `before=<nextCursor>` pages older Replies (Tombstoned ones included) with no gaps or duplicates even though Reply sequences are non-contiguous. The root must be a root Message in this Conversation; an unknown root, a Reply ID, or a root from another Conversation all return the same `404 thread_not_found`. A Tombstoned root is still readable with its Replies. Conversation access follows Message rules (`403 channel_member_required`, byte-identical `404 channel_not_found`, no Admin override); never includes emails. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/replies` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; accepts `{ "body", "clientMessageId", "attachmentIds" }` with the same body, ordered 0–10 pending Attachment ID, and 1–128 character key rules as root Messages (including Attachment-only Replies); a body `rootMessageId` is rejected (`422`). The root must be a root Message in this Conversation (`404 thread_not_found` for an unknown root, a Reply, or a root from another Conversation). A Tombstoned root keeps its Thread readable but rejects new Replies with `409 message_deleted`; an idempotent replay of a Reply that already exists still returns that Reply. Attachment claim failures return the same `422 validation_failed` `fields.attachmentIds` errors as root sends and commit nothing. Validates/claims Attachments atomically with the Reply, assigns the next shared per-Conversation sequence, advances the root's `thread.version`, and returns `201 { "message": Reply, "thread": ThreadSummary }`, where `message` is the canonical Reply (`rootMessageId` set, `thread: null`) and `thread` is the root's current metadata. A compatible retry returns the original Reply plus current root metadata with `200`; reusing a key for another Conversation, body, root, or ordered Attachment list (including a root key reused for a Reply or vice versa) returns `409 client_message_id_conflict`. Conversation access outcomes match Message sends; bodies and client keys are never logged or echoed in errors. |
| `POST /api/conversations/:conversationId/read` | Conversation member (Channel member or DM participant) | Requires a same-origin `Origin`; advances the acting Member's Conversation read position monotonically, capped at the newest Message (`conversations.last_sequence`). The body is `{}` (advance to the newest Message) or `{ "sequence": <non-negative safe integer> }`; older or already-read submissions are safe no-ops, and every other field is rejected with `422 validation_failed`. Conversation access follows Message rules (`403 channel_member_required`, byte-identical `404 channel_not_found`, no Admin override). Returns `200 { "readState": { "conversationId", "readSequence", "latestSequence", "unreadCount", "unreadMentionCount" } }` where `unreadMentionCount` counts root Mentions after the read position plus Reply Mentions after their Thread participant read positions. Reading the Conversation clears root Mentions only (Reply Mentions and Thread unread Replies remain until the Thread is read). Only the requesting Member's position changes, no emails or Message bodies appear, and the Member's other tabs receive `read-state.updated`. |
| `POST /api/conversations/:conversationId/threads/:rootMessageId/read` | Conversation member; Thread participants advance, non-participants no-op | Requires a same-origin `Origin`; advances the acting Member's Thread read position monotonically, capped at the Thread's newest Message (newest Reply, or the root when there are no Replies). The body rules match Conversation reads. Conversation access and Thread-root validation follow Thread reads (`404 thread_not_found` for an unknown root, a Reply ID, or a root from another Conversation; `403 channel_member_required`; byte-identical `404 channel_not_found`). Participants receive `200 { "threadState": { "conversationId", "rootMessageId", "participant", "readSequence", "latestSequence", "unreadReplyCount", "unreadMentionCount" } }` where `unreadMentionCount` counts Reply Mentions after the Thread read position (root Mentions belong to the Conversation); their other tabs receive `read-state.updated`, and when the Thread read also clears Reply Mention unread from the Conversation count that event carries both `conversationReadState` and `threadReadState`. A Conversation member who is not a Thread participant gets `participant: false`, `readSequence: null`, `unreadReplyCount: 0`, `unreadMentionCount: 0`, and no state change (or event). Reading a Thread clears Reply Mentions only; root Mentions stay unread until the Conversation is read. No other Member's state changes. |
| `GET /api/mentions` | Active session | Returns the acting Member's direct Mentions newest-first: `{ "mentions": [{ "messageId", "mentionedAt", "unread", "conversation": { "id", "kind", "channel": ChannelSummary | null, "dm": { "counterpart" } | null }, "thread": { "rootMessageId", "rootAuthor", "rootExcerpt", "rootDeleted" } | null, "message": Message }], "nextCursor": string | null }`. `?limit=` defaults to 50 and caps at 100; `?before=<nextCursor>` pages older Mentions with a stable `(mentionedAt, messageId)` cursor and no gaps or duplicates. Items are ordered by Mention creation time (Message send or the edit that added the Mention) descending; `mentionedAt` is that instant. Each `message` is the canonical viewer-specific Message DTO (Mentions, Attachments, Reactions with `reactedByMe`, Thread metadata, Tombstone state as applicable); `conversation` carries the joined Channel summary or email-free DM counterpart; `thread` is present only for Reply Mentions (root ID, email-free author, single-line body excerpt, Tombstone state) and `null` for root Mentions. `unread` is derived from read positions: root Mentions are unread while the Message is after the Conversation read position; Reply Mentions while the Message is after the Thread participant read position. Only live Mentions in Conversations the acting Member can currently access appear: left or removed Channels, inaccessible private Channels, DMs the Member does not participate in (Admins get no override), Tombstoned Messages, and deleted Mentions are filtered before paging and never leak existence, bodies, counts, or emails. Malformed cursors or limits return `422 validation_failed`; responses are `no-store`. |
| `PATCH /api/messages/:messageId` | Message author with current Conversation access | Requires a same-origin `Origin`; accepts exactly `{ "body" }` (text of at most 10,000 Unicode code points; every other field, including `attachmentIds`, is rejected with per-field `422` errors). A body may be empty or whitespace-only (canonicalized to `""`) only when the Message already has at least one Attachment; text-only Messages reject it with `422 validation_failed` `fields.body` ("Enter a message."). Overwrites the body, sets `editedAt`, keeps no revision history, and preserves id, sequence, author, Conversation, Thread relation, Attachments, `createdAt`, and `clientMessageId`. Non-authors — including Admins — get `403 not_message_author`; Tombstones get `409 message_deleted`; an author who lost Conversation access gets `403 channel_member_required` (public Channel) or `404 channel_not_found` (private Channel/DM); an unknown Message is `404 message_not_found`; inaccessible private Channels/DMs are `404 channel_not_found` and Admins have no override. Returns `200 { "message": Message, "rootThread": ThreadSummary | null }`: `message` is the canonical edited Message and `rootThread` is the root's current Thread summary for an edited Reply (`null` for a root). Message bodies are never logged or echoed. |
| `DELETE /api/messages/:messageId` | Message author with current Conversation access, or Admin for a public-Channel Message | Requires a same-origin `Origin`; creates a content-free Tombstone in place (`body: ""`, `attachments: []`, `deletedAt` set; id, sequence, author, Conversation, Thread relation, `createdAt`, Thread position, and existing Replies preserved). In the same transaction it removes the Message's Attachment metadata and queues the R2 object keys for deletion; the DO attempts the object deletes immediately and retries failures through its maintenance alarm, so deleted Attachments can no longer be downloaded. Authors may delete their own Messages where they still have Conversation access. An active Admin may delete any Message in a public Channel, whether or not they joined it; private Channels and DMs are author-only even for Admin members/participants, and non-member Admins get `404 channel_not_found` with no override. Deleting a Tombstone is rejected with `409 message_deleted` and changes nothing (no second event). Returns `200 { "message": Tombstone, "rootThread": ThreadSummary | null }`; deleting a Reply advances `rootThread` (reply count and last-reply metadata can decrease; `version` increases), while deleting a root keeps its Thread and carries the current summary on `message.thread`. Message bodies are never logged or echoed. |
| `POST /api/dm/:recipientUserId/messages` | Active session | Requires a same-origin `Origin`; sends to the 1:1 DM with an active recipient using the same `{ "body", "clientMessageId", "attachmentIds" }` body, Attachment-claim, limits, and idempotency rules as a root Message send, including Attachment-only first Messages (`rootMessageId` and group-DM fields are rejected with `422`; Replies use the Conversation Thread route). Attachment ownership/state/expiry are validated before the DM Conversation is created, so a rejected claim never leaves an empty DM; claim failures return the same `422 validation_failed` `fields.attachmentIds` errors. If no DM exists for the pair, atomically creates the fixed two-participant DM Conversation and its sequence-1 first Message; otherwise sends through the same Conversation rules. Returns `201 { "conversation", "message" }` for a new Message or a first Message that creates the DM and `200` for a matching idempotent retry; reusing a key for a different target/content/ordered Attachment list returns `409 client_message_id_conflict`. Self-DMs are `422 validation_failed` (`fields.recipientUserId`); unknown recipients are `404 member_not_found`; deactivated recipients are `409 member_not_active`. |
| `GET /api/conversations` | Active session | Returns sidebar summaries for joined Channels (including `#general` and joined private Channels) followed by existing DMs newest-activity-first: `{ "conversations": [{ "id", "kind", "channel", "dm", "lastActivityAt", "unreadCount", "unreadMentionCount" }] }`. Channel entries keep `#general` first then slugs A–Z and carry `dm: null`; DM entries carry `channel: null` and `dm: { "counterpart": { "id", "handle", "displayName", "avatar" } }` (email-free, from the acting Member's perspective). DMs appear only after their first Message. `lastActivityAt` is the newest root Message row's timestamp (or `null`); Replies do not change it, and edits or deletions neither change it nor reorder DMs (a root Tombstone stays in place). `unreadCount` is derived from the acting Member's Conversation read position, Message authorship, and Tombstone state: root Messages after the position that the Member did not author and that are not Tombstones (Replies never contribute); joining or being added to a Channel, Channel creation auto-join, `#general` auto-join/invite acceptance, and a newly created DM's creator initialize the position at the newest sequence (a newly created DM leaves the recipient unread). `unreadMentionCount` is the acting Member's derived unread direct-Mention count for that Conversation: root Mentions after the Conversation read position plus Reply Mentions after their Thread participant read position, excluding Tombstones (mentions never inflate `unreadCount`). Both counts are recomputed on every read; inaccessible Conversations never appear and no Member's counts leak to another. |
| `POST /api/password-resets/inspect` | Public | Requires a same-origin `Origin` and is throttled per deployment; accepts `token` only in the JSON body and returns `{ "valid": true, "email", "workspaceName", "expiresAt" }` for a valid pending link, or the generic `404 password_reset_unavailable` for every other state. |
| `POST /api/password-resets/accept` | Public | Requires a same-origin `Origin` and is throttled per deployment; accepts `token` and `password` in the body (rejecting `email`, `handle`, or `displayName`), validates the password policy, installs a new salted hash, consumes the link, revokes every session for the User, and returns `{ "passwordReset": true }`. Starts no session; a stale cookie belonging to the reset User is cleared. |
| `POST /api/attachments` | Active session | Requires a same-origin `Origin`. Accepts one raw file stream as the request body with a required `Content-Length` (bounded at 25 MB before reading and counted while streamed to local R2 through a known-length stream, never buffered whole), a required UTF-8 percent-encoded `X-Team-Chat-Filename` header, and a `Content-Type` (any valid media type; missing/blank defaults to `application/octet-stream`). Rejects unauthenticated (`401`), cross-origin (`403`), missing/invalid length (`400 invalid_upload`), empty (`400 empty_attachment`), over 25 MB (`413 attachment_too_large`), missing/malformed/path-like filename (`400 invalid_filename`), malformed Content-Type (`400 invalid_content_type`), incomplete/malformed streams (`400 invalid_upload`), and non-POST methods (`405`). Stores uploader-owned pending Attachment metadata with the configured pending expiry (default 24 hours) and an opaque random R2 object key (never the filename) and returns `201 { "attachment": { "id", "filename", "contentType", "byteSize" }, "expiresAt" }`. Pending Attachments are invisible to other Members and not downloadable; failed uploads are discarded and queued for R2 cleanup. Filenames, bodies, and file bytes are never logged. |
| `GET /api/attachments/:attachmentId` | Active Member with current access to the Attachment's Conversation | Streams one attached Attachment's bytes from local R2 with its stored `Content-Type`, original filename (`Content-Disposition` ASCII fallback plus RFC 5987 `filename*`), `Content-Length`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and a sandboxing CSP. PNG/JPEG/GIF/WebP (safe raster images only) use `inline` disposition; every other type, including SVG and HTML, uses `attachment` disposition. Requires an active session (`401` on missing/revoked/deactivated) and current Channel membership or DM participation; non-members, non-participant Admins, removed/left Members, pending/expired/deleted/unknown Attachments, and malformed IDs receive one byte-identical `404 attachment_not_found`, so nothing about existence or storage leaks. There are no public or presigned URLs. Non-GET methods are `405`. |
| `GET /api/health` | Public | Lightweight liveness check of the Worker, Workspace DO, SQLite storage, and the local R2 `FILES` binding (a non-mutating `head` probe of a sentinel key that never creates an object); returns `200 { "status": "ok", "checks": { "worker": "ok", "workspace": "ok", "storage": "ok", "files": "ok" } }` only when all four checks pass, or structured `503` with `status: "error"` and the failing check marked `error`. No sensitive details. |
| `GET /ws` | Active session, allowed `Origin` | Upgrades to the server-push realtime WebSocket. Non-GET is `405 method_not_allowed`; a non-upgrade request is `426 upgrade_required`; a missing or disallowed `Origin` is `403 origin_not_allowed` (checked before authentication); missing, invalid, revoked, or deactivated sessions are `401 unauthenticated`. All rejections are structured JSON before any upgrade. See [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect). |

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
- `generalChannel` remains in the session response for the fixed `#general` Channel. The shell now
  renders the sidebar's joined Channels from `GET /api/conversations` and uses `generalChannel` as
  the immediate `#general` link while those summaries load.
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
  public before sign-in (but setup still comes first on an unconfigured deployment), `/reset` is
  public and is also available to signed-in visitors so they can complete a reset, and
  `/admin/invites`, `/admin/members`, and `/admin/workspace` are reachable only for Admins with the
  matching capability. Signed-in Members can also open `/channels` (the public Channel directory)
  and `/channels/:slug` (one Channel, with `#general` also served at `/`); unauthenticated visitors
  to Channel routes are sent to `/signin`.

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
  clears the acceptance throttle window. Any WebSocket authenticated by the rotated-out session is
  closed with `session.revoked` and `4001 session_revoked`; a presented cookie matching no active
  session revokes and closes nothing. It returns `201` with the session response (role `member`,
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

### Member administration, roles, and Workspace settings

Admins manage Memberships and the Workspace from the Administration section of the shell
(`Members`, `Invites`, and `Workspace` links for Admins; hidden from Members). The API is the
authority: every Admin endpoint re-checks authority in the Worker and again inside the Workspace DO
transaction.

- **Listing Members:** `GET /api/admin/members` is Admin-only and returns every Member (active and
  deactivated), oldest Membership first, with `id`, `email`, `handle`, `displayName`, derived
  `avatar`, `role`, `status`, `createdAt` (User), `joinedAt`/`updatedAt` (Membership), and the
  latest `passwordReset` metadata (`id`, `userId`, derived `status`, `createdAt`, `expiresAt`,
  `usedAt`, `revokedAt`) or `null`. It never returns raw reset tokens, token hashes, reset URLs, or
  password material. This is the only email-bearing member surface: Members receive `403 forbidden`
  with no member data or emails, and unauthenticated callers `401`.
- **Promote and demote:** `PATCH /api/admin/members/:userId` with `{ "role": "admin" | "member" }`.
  Role changes take effect immediately for authorization: every request re-reads the Membership, so
  a promoted Member's existing session can use Admin endpoints on its next request and a demoted
  Admin's next Admin request receives `403 forbidden` (their session remains a valid Member
  session). The Admin UI refreshes the session for self-changes and returns a demoted Admin to the
  Member shell.
- **Last active Admin protection:** the final active Admin cannot be demoted or deactivated
  (`409 last_admin`, “At least one active Admin must remain in the Workspace.”), including
  combined role+status updates. The count is re-checked inside the DO transaction, so concurrent
  updates serialize. A deactivated Admin does not count as active and may be demoted while another
  active Admin remains. The Members screen keeps the action buttons enabled and shows the server's
  clear error plus a hint on the last active Admin's row.
- **Deactivation and reactivation:** `PATCH /api/admin/members/:userId` with
  `{ "status": "deactivated" }` revokes every session for the User and every pending password-reset
  link in the same DO transaction (reusing `revokeSessionsForUser`), so access ends immediately and
  the User cannot sign in (`401 invalid_credentials`, identical to wrong credentials). The User,
  Membership row, authored Messages, and attribution are preserved; handle and email stay reserved
  and are never reused. The Member disappears from picker results and the Members screen marks the
  Membership Deactivated. Reactivation (`{ "status": "active" }`) restores sign-in and access,
  ensures `#general` membership, and keeps old revoked sessions revoked; the User signs in fresh.
  The Members screen shows Deactivate/Reactivate controls and reflects the new status immediately.
- **Workspace rename:** `GET /api/workspace` returns the Workspace for any active Member.
  `PATCH /api/workspace` with `{ "name": "…" }` is Admin-only, validates the 1–80 character name
  (trimmed, no control characters), and persists the change; the fixed `id` and `createdAt` are
  unchanged. The response is the updated Workspace summary, the Admin UI updates the shell header
  and current session immediately, and every later session/Workspace read (including other
  Members') returns the new name across restarts. Channels and history are unaffected.
- **Member picker data:** `GET /api/members` is available to any active Member and returns active
  Members only, sorted case-insensitively by display name then Handle, with exactly `id`, `handle`,
  `displayName`, and derived `avatar` — never emails, roles, status, or timestamps. Deactivated
  Members are excluded; reactivation restores them. The response includes the requesting Member;
  callers may filter themselves out (for example for DM start). The reusable accessible
  `MemberPicker` component (`src/web/MemberPicker.tsx`, combobox + listbox with keyboard support,
  Avatar, display-name/Handle search, no emails) is used by the Admin Members reset-link flow,
  Channel member adds, and the New message recipient picker; composer Mention autocomplete reuses
  the same active-Member and Conversation-access rules with its own inline suggestion listbox
  (see [Formatting and structured mentions](#formatting-and-structured-mentions)).
- **Admin UI:** `/admin/members` lists active and deactivated Members with Avatar, display name,
  Handle, email, role, status, timestamps, reset-link status, and action buttons; includes the
  MemberPicker reset-link generator (one-time link display and clipboard copy), last-Admin hints and
  errors, and a pending-invitations summary linking to `/admin/invites`. `/admin/workspace` renames
  the Workspace. Both routes (and `/admin/invites`) are allowlisted in `App.tsx` and `AppShell.tsx`
  only when the matching capability is present; non-Admins are redirected to `/` and the API rejects
  them.

### Channels and Channel membership

Channels are named Conversations with an immutable lowercase slug and immutable visibility; there
is no rename, archive, delete, topic, description, owner, or Channel-role control. `#general` is
fixed, public, automatically shared by every active Member, and cannot be joined or left through
membership actions. Migration 2 already provided `conversations`, `channels` (unique `general`
singleton, immutable and no-delete triggers), and `channel_members` (with a trigger blocking deletion
of `#general` membership), so ticket 07 adds **no schema migration**; ticket 08 supplies migration
5 for Channel Messages (see [Channel Messages](#channel-messages)) and ticket 09 supplies migration
6 for DMs (see [Direct messages](#direct-messages)); ticket 15 supplies migration 10 for
Conversation read positions and Thread participation (see [Read state and unread counts](#read-state-and-unread-counts)).

- **Public directory:** `GET /api/channels` is available to any active Member and returns
  `{ "channels": [{ "id", "slug", "visibility", "isGeneral", "joined" }] }`, ordered `#general`
  first and then slugs A–Z, with `joined` computed for the caller. Only `public` Channels appear:
  private Channels are never listed, even for their members (joined private Channels appear in the
  caller's Conversations instead). Unauthenticated and deactivated callers receive `401`.
- **Creation:** `POST /api/channels` is available to any active Member (Admins create like anyone
  else) and requires a same-origin `Origin`. The body has `slug` and `visibility` only. Slugs are
  trimmed and lowercased, must be 1–50 lowercase letters, digits, or hyphens, and `general` is
  reserved; slugs are globally unique case-insensitively across public and private Channels.
  Invalid or reserved input returns `422 validation_failed` with `fields.slug`/`fields.visibility`;
  a duplicate slug returns `409 slug_taken` with `fields.slug`; both change nothing. Attempts to
  supply `name`, `isGeneral`, `topic`, `description`, `owner`/`ownerId`, or `archived` are rejected
  explicitly with per-field `422` errors. The Workspace DO transaction creates the Conversation,
  the Channel, the creator's `channel_members` row, and the creator's Conversation read position
  (at the newest sequence, `0` for a new Channel) atomically, and returns
  `201 { "channel": { … } }` with `joined: true`. There are no item `PATCH`/`DELETE`, archive, or
  rename routes; unknown item paths return `404 not_found`.
- **Joining and leaving public Channels:** `POST /api/channels/:channelId/join` joins a public
  Channel and is idempotent; repeating it returns the same `200 { "channel": { … "joined": true } }`
  without duplicating membership. Existing members of a private Channel get the same idempotent
  no-op, while non-members get the byte-identical `404 channel_not_found` response as an unknown
  Channel id, so private Channels are never revealed. `POST /api/channels/:channelId/leave` removes
  the caller's membership and returns the summary with `joined: false`; leaving is idempotent for
  public Channels (a caller who never joined or already left receives the same 200 response with no
  write), while non-members of a private Channel receive `404 channel_not_found`. Leaving removes
  access immediately and never deletes Messages, which remain readable by the Members who stay and
  by the Member if they rejoin. `#general` join and leave always return
  `403 general_channel_fixed`. Admins join public Channels like any Member and
  receive no private-Channel override. A newly created membership initializes the Member's
  Conversation read position at the newest Message sequence, so retained history is visible but not
  Unread; an idempotent join of an existing membership never resets an advanced position. Leaving
  keeps the read-position row, and rejoining re-initializes it at the newest sequence (monotonic,
  because the Conversation frontier never decreases); Thread read positions are not reset by
  rejoining.
- **Channel members:** `GET /api/channels/:channelId/members` is readable only by Channel members
  and returns the Channel's **active** Members sorted case-insensitively by display name then
  Handle, using the same email-free entry shape as the picker: `{ "id", "handle", "displayName",
  "avatar" }`. Deactivated Members are excluded from the list. Non-members of a public Channel get
  `403 channel_member_required`; non-members of a private Channel get `404 channel_not_found`
  (byte-identical to an unknown Channel). `POST /api/channels/:channelId/members` with
  `{ "userId" }` adds any active Member; any Channel member may add (including an Admin as an
  ordinary target), adding is idempotent, and the response is `{ "member": { … } }`. Unknown target
  Users are `404 member_not_found`; deactivated targets are `409 member_not_active`; a supplied
  `role` field is rejected with `422` (`Channels have no per-Channel roles`).
  Adding a Member who is not already in the Channel initializes their Conversation read position at
  the newest sequence (prior history is visible but not Unread); adding an existing Member is
  idempotent and never resets their position. `DELETE /api/channels/:channelId/members/:userId`
  removes a Member, including the acting Member themselves, for any Channel member; it returns
  `{ "removed": boolean }` (`false` when the existing User was already not a member), rejects
  unknown Users with `404 member_not_found`, and takes effect immediately. Removal leaves the User,
  Membership, and authored Messages intact. Both
  mutations require a same-origin `Origin`. `#general` membership changes always return
  `403 general_channel_fixed`; its member list is read-only and managed automatically.
- **Privacy and Admin boundary:** Channel membership is the access boundary. Private Channel
  metadata, membership, member lists, and Messages are invisible and inaccessible to non-members,
  including Admins; non-members receive `404 channel_not_found` for member, join, leave, and Message
  endpoints, matching an unknown Channel id byte-for-byte. Admins have no membership override: an
  Admin must be added to a private Channel or join a public Channel like any other Member, and
  loses access immediately when removed. A deactivated Member's existing session receives `401` on
  all Channel endpoints; their `channel_members` rows are retained, so reactivation restores
  Channel access while deactivated Members remain absent from member lists.
  Public-Channel moderation is the one deliberate exception: an active Admin may delete any Message
  in a public Channel without joining it, but that grants no read access before joining and no
  edit or delete authority in private Channels or DMs they do not belong to (and no Admin override
  of author-only rules there).
- **Sidebar Conversations:** `GET /api/conversations` returns `{ "conversations": [{ "id", "kind":
  "channel", "channel": { … }, "dm": null, "lastActivityAt", "unreadCount", "unreadMentionCount" }] }`
  for the acting Member's joined Channels, including `#general` and private Channels they belong
  to, in `#general`-first then slug order, followed by existing DMs newest-activity-first (see
  [Direct messages](#direct-messages)). Channels the Member is not in are absent and no emails
  appear. `lastActivityAt` is the newest root Message row's `createdAt`, or `null` while a Channel
  has no Messages; Channel ordering stays `#general` first then slugs A–Z (activity does not
  reorder Channels), and editing or deleting a root does not change it (a Tombstone row keeps its
  place and timestamp). `unreadCount` is derived from the acting Member's Conversation read
  position: root Messages after that position that the Member did not author and that are not
  Tombstones; Replies never contribute and the count is never stored as a mutable counter.
  `unreadMentionCount` uses the same Conversation read position for root Mentions plus the
  Member's Thread participant read position for Reply Mentions, excluding Tombstones; Mentions
  never inflate `unreadCount`.
- **Client flow:** the sidebar shows the Member's joined Channels from `GET /api/conversations`
  (`#general` first) with each active Channel's last-activity time, a `Browse channels` link, and
  the Direct messages section described under [Direct messages](#direct-messages), plus the
  separate Administration navigation; `#general` opens at `/` and other Channels at
  `/channels/:slug`. `/channels` is the public directory: it lists public Channels with joined
  state, `Open` links for joined Channels and `Join #slug` buttons for others, and a create form
  (Channel name/slug plus Public/Private visibility) with inline validation, reserved/duplicate
  errors, and a clear conflict message on `409`. Joined Channel views show the Channel name,
  visibility badge, a `Leave Channel` control (except `#general`), the Message timeline and
  composer, and a Members section. `#general` lists active Members read-only with no add or remove
  controls; other Channels let any member add an active Member through the reusable `MemberPicker`
  (which excludes current members) and remove Members, including themselves through the same row
  control. Public Channels the Member has not joined show a join affordance instead of Members or
  content; unknown and inaccessible private Channel routes show one generic “Channel unavailable”
  state without echoing the slug, member names, or contents. The sidebar updates immediately after
  create, join, leave, self-removal, and successful Message sends (which refresh Conversation
  summaries); when another Member removes a user, that user's sidebar and open Channel/join or
  denied view update live from the `conversation.updated` removal event (with the next fetch or
  reload still authoritative if the event is missed). Channel views use only active-Member
  ID/Handle/display name/Avatar data and never show emails. No rename, archive, delete, topic,
  description, owner, or Channel-role UI exists, and private Channels are never discoverable from
  the directory.

### Channel Messages

Channel Messages are root Messages in a Channel Conversation. Ticket 08 covers text-only root
Messages; the same Message rules, DTO, idempotency, pagination, edits, deletes/Tombstones, and
shared timeline/composer apply to DMs delivered in ticket 09 (see
[Direct messages](#direct-messages)) and to Threads and Replies delivered in ticket 11 (see
[Threads and Replies](#threads-and-replies)); ticket 13 adds Attachment metadata, atomic claim,
and lifecycle handling to all of them (see [Attachments](#attachments)), ticket 14 adds
Unicode Reactions (see [Reactions](#reactions)), ticket 15 adds read state and unread counts (see
[Read state and unread counts](#read-state-and-unread-counts)), and ticket 16 adds safe Markdown
rendering and structured direct Mentions (see
[Formatting and structured mentions](#formatting-and-structured-mentions)); ticket 17 adds the
Mentions view, unread Mention counts, and mention-based Thread participation (see
[Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)); live delivery for all
of them is described in
[Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect). Migration 5 appends
`messages` (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)):
`id`, `conversation_id`, `author_id`, `sequence`, `body`, `client_message_id`,
`root_message_id` (null for roots), `created_at`, `edited_at`, and `deleted_at`, with
`UNIQUE (conversation_id, sequence)` and `UNIQUE (author_id, client_message_id)`. Nullable
`root_message_id`/`edited_at`/`deleted_at` columns, indexes, and triggers reserve the Thread,
edit, and Tombstone shapes without rewriting this migration; triggers keep Message identity and
ordering fields immutable, forbid hard deletion, enforce that a root reference is a root in the same
Conversation, and keep `conversations.last_sequence` monotonic. Ticket 09 supplies migration 6 for
DM participants; ticket 10 adds realtime sockets and ticket 11 adds Threads/Replies using the
existing `root_message_id` column, indexes, and triggers, so neither adds a migration. Ticket 12
adds migration **7** (`messages.thread_version`, the monotonic Thread metadata revision used for
versioned client reconciliation), ticket 13 adds migration **8** (`attachments` and
`attachment_cleanup`; see [Attachments](#attachments)), ticket 14 adds migration **9**
(`messages.reactions_version` and the `message_reactions` table; see [Reactions](#reactions)),
ticket 15 adds migration **10** (`conversation_read_positions` and `thread_participants`; see
[Read state and unread counts](#read-state-and-unread-counts)), and ticket 16 adds migration **11**
(`message_mentions`; see [Formatting and structured mentions](#formatting-and-structured-mentions)),
ticket 17 adds migration **12** (`message_mentions_user_created_idx` and the mention-created
Thread-participant backfill; see
[Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)),
so the next migration number is **13**.

- **Sending (`POST /api/conversations/:conversationId/messages`):** requires an active session, a
  same-origin `Origin`, and Conversation membership (Channel membership; `#general` for active
  Members; DM participants for DM Conversations, though a DM is first created through its own send
  route). The JSON body is exactly `{ "body", "clientMessageId", "attachmentIds" }` (the last is
  optional). `body` must be text of at most 10,000 Unicode code points, counted with `Array.from`
  to match SQLite `length()`; leading/trailing whitespace and newlines are preserved as canonical
  source text. A body may be empty or whitespace-only only when `attachmentIds` contains at least
  one pending Attachment (Attachment-only sends store `body: ""`); text-only sends still require
  non-empty text. `clientMessageId` is an opaque client-generated key of 1–128 characters from
  `[A-Za-z0-9._:-]`. `attachmentIds` is an ordered list of 0–10 unique pending Attachment IDs owned
  by the sender. Supplying `rootMessageId` is rejected explicitly (`422`) rather than silently
  creating a root; Replies are sent through the Thread replies route below. The Workspace DO
  transaction re-checks active Membership and Conversation access, validates and claims every
  referenced pending Attachment (returning `422 validation_failed` `fields.attachmentIds` and
  committing nothing on failure), assigns the next `conversations.last_sequence`, inserts the
  Message with its author, links the Attachments in display order, and resolves and stores
  structured Mentions from the body for active Members with Conversation access (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)). It returns `201 {
  "message": Message }` with empty derived `thread` metadata, the claimed `attachments`, and the
  resolved `mentions`. Message bodies,
  Attachment filenames/bytes, and client keys are never logged or echoed in errors. The JSON body
  limit for this endpoint is 128 KiB so even a fully `\uXXXX`-escaped 10,000-code-point body parses;
  larger payloads are `413 payload_too_large`.
- **Idempotency:** `(author_id, client_message_id)` is unique across Conversations for an author.
  Retrying the same key with the same Conversation, canonical body, root (null here), and ordered
  Attachment list returns the original canonical Message with `200` and consumes no new sequence or
  re-claims nothing; a retry after other Messages or Replies have been sent still returns the
  original Message, carrying its current derived `thread` metadata and Attachments. Reusing a key
  for a different body, target Conversation, thread root, or Attachment set/order returns
  `409 client_message_id_conflict` with no content echoed and no sequence
  consumed. Another Member may independently use the same key; keys are per author. Concurrent
  sends serialize in one DO transaction, so racing identical retries create exactly one Message
  (one `201`, the rest `200`), and racing conflicting payloads yield one `201` and one `409`.
  `msg_…` IDs are 96-bit random values generated by the Worker and are not derived from client keys.
- **Listing (`GET /api/conversations/:conversationId/messages`):** only Conversation members may
  read; public non-members get `403 channel_member_required`, while unknown Conversations and private
  Channels or DMs to non-participants (including Admins) return the byte-identical
  `404 channel_not_found` response; Admins have no override. Responses return root Messages
  **newest-first** by `sequence` as `{ "messages":
  [Message], "nextCursor": "<sequence>" | null, "latestSequence": number }`; the UI reverses them
  for chronological display. Because Replies consume the shared Conversation sequence, root
  sequences are not contiguous; `latestSequence` is the Conversation sequence counter at snapshot
  time and lets clients detect missed events without assuming `newestRoot + 1`.
  `limit` defaults to 50 and values above 100 are capped at 100; `before=<cursor>` returns root
  Messages with `sequence` strictly less than the cursor, so stable sequence pagination never skips
  or duplicates even if new Messages arrive between pages. The cursor is the oldest returned
  Message's sequence and is `null` when no older Messages exist; malformed/non-positive `before` or
  `limit` values return `422 validation_failed`. Each Message carries `id`, `conversationId`,
  `sequence`, `author` (`id`, `handle`, `displayName`, and derived `avatar`; never email), `body`
  (`""` on a Tombstone or Attachment-only Message), `attachments` (ordered `{ id, filename,
  contentType, byteSize }` metadata; `[]` on a Tombstone), `mentions` (structured direct Mentions
  ordered by Handle ascending with email-free `{ id, handle, displayName, avatar }` references;
  `[]` on a Tombstone), `clientMessageId`, `rootMessageId: null`,
  `thread` (`replyCount`,
  `lastReplyAt`, `lastReplyAuthor`, and `version`; counts/last-reply derive from non-Tombstone
  Replies and are zero/null when there are none), `createdAt`, `editedAt`, and `deletedAt` (non-null
  on a Tombstone). A root Tombstone keeps its row and position. Replies never appear in this list
  and never affect root ordering. Ticket 13 extends this DTO with `attachments` (ordered `{ id,
  filename, contentType, byteSize }` metadata; see [Attachments](#attachments)); ticket 14 extends
  it with `reactions` (the requesting Member's Reaction summary groups) and `reactionsVersion` (see
  [Reactions](#reactions)); ticket 15 extends it with viewer-specific `threadParticipant` and
  `unreadReplyCount` for root Messages (always `false`/`0` on Replies; see
  [Read state and unread counts](#read-state-and-unread-counts)); ticket 16 extends it with
  `mentions` (see [Formatting and structured mentions](#formatting-and-structured-mentions)).
  Timestamps are informative; ordering is always by sequence.
- **Editing (`PATCH /api/messages/:messageId`):** only a Message's author may edit it, and only
  while they still have Conversation access; Admins cannot edit other Members' Messages even in
  public Channels. The JSON body is exactly `{ "body" }` of at most 10,000 Unicode code points
  (`422 validation_failed` with field errors; every other field, including `attachmentIds`, is
  rejected explicitly rather than ignored). Empty or whitespace-only edits are canonicalized to
  `""` and allowed only when the Message already has at least one Attachment; text-only Messages
  reject them with `422 validation_failed` `fields.body` ("Enter a message."). One Workspace DO
  transaction re-checks access, author, and Tombstone state, overwrites `body`, and sets
  `edited_at` to now; no revision history is stored, and id, sequence, author, Conversation, Thread
  relation, Attachments, `created_at`, and `client_message_id` stay unchanged. There is no edit time limit. A successful edit returns
  `200 { "message": Message, "rootThread": ThreadSummary | null }` and fans out `message.updated`;
  non-authors (including Admins) get `403 not_message_author`, Tombstones get `409 message_deleted`,
  unknown Messages get `404 message_not_found`, an author who lost access gets
  `403 channel_member_required`/`404 channel_not_found`, and private Channels/DMs to non-members
  remain byte-identical `404 channel_not_found` with no Admin override. Message bodies are never
  logged or echoed in errors. `src/worker/domain/message-relations.ts` reconciles structured
  Mentions from the edited body inside the same transaction (adding, removing, replacing, or
  clearing Mention rows against current Conversation access; see
  [Formatting and structured mentions](#formatting-and-structured-mentions)).
- **Deleting and Tombstones (`DELETE /api/messages/:messageId`):** authors may delete their own
  Messages in Channels/DMs they can access; an active Admin may delete any Message in a public
  Channel (whether or not they joined it), but Admins get no override in private Channels or DMs —
  there, only the author may delete, even when the Admin is a member/participant. Non-author
  Members get `403 not_message_author`; non-member Admins in private Channels/DMs get the
  byte-identical `404 channel_not_found`; already-deleted Messages get `409 message_deleted` with
  no state change or second event (a delete retry is rejected, not silently idempotent). One
  Workspace DO transaction clears `body` to `""`, sets `deleted_at`, leaves id, sequence, author,
  Conversation, Thread relation, `created_at`, and existing Replies untouched (any prior
  `edited_at` metadata stays on the row but is never rendered on a Tombstone), and runs the
  relation-cleanup hook (`removeMessageRelations` in `src/worker/domain/message-relations.ts`):
  ticket 13 removes Attachment metadata and queues R2 object keys for deletion in the same
  transaction, the DO attempts the object deletes immediately after commit and retries failures
  through its maintenance alarm (so deleted Attachments cannot be downloaded), ticket 14 clears
  the Message's Reaction rows (leaving `reactionsVersion` at its last value), and ticket 16 deletes
  the Message's structured Mention rows. The response is `200 { "message": Tombstone, "rootThread":
  ThreadSummary | null }`.
  A root Tombstone stays in the main timeline/Thread and keeps its Thread readable with existing
  Replies, but accepts no new Replies (`409 message_deleted` on the replies route), edits, or
  second deletes; deleting a Reply affects only that Reply, keeps it as a placeholder in Thread
  page order, and updates the root's live reply count and last-reply metadata (deleting a Reply
  can decrease the count and move last-reply back to an earlier Reply). Sidebar `lastActivityAt`
  and DM ordering are unchanged by edits and deletes. Tombstones reject Attachment claims and
  Reactions with `409 message_deleted`, expose `attachments: []`, `reactions: []`, and
  `mentions: []`, and are excluded from Unread (see
  [Read state and unread counts](#read-state-and-unread-counts)). Tombstone bodies are never stored
  or returned, and bodies are never logged.
- **Preservation and attribution:** leaving or being removed from a Channel drops access immediately
  (public non-member `403 channel_member_required`; private non-member `404 channel_not_found`) but
  never deletes Messages: remaining Members keep the full history with the author's ID, Handle,
  display name, and Avatar, and a Member who rejoins sees the retained history. Removing an Admin
  from a private Channel has the same effect; Admins gain no private-Channel access. Deactivating a
  Membership revokes sessions and blocks posting (`401`), while that author's Messages remain
  readable with attribution and are never hard-deleted; reactivation restores access and posting.
  `#general` Messages are readable and writable by every active Member.
- **Conversation summaries:** `GET /api/conversations` fills `lastActivityAt` from the newest root
  Message's `createdAt` for each joined Channel (null while empty) and each DM, keeps the
  established Channel summary shape and `#general`-first then slug ordering, reports the derived
  `unreadCount` (root Messages after the Member's read position, excluding own Messages and
  Tombstones) and derived `unreadMentionCount` (root Mentions after the read position plus Reply
  Mentions after their Thread participant read position; see [Read state and unread counts](#read-state-and-unread-counts)),
  and the sidebar renders a per-Conversation mention count badge when it is non-zero. Successful sends refresh the sidebar so the new
  activity appears; live `message.created` events advance the sidebar's last-activity time and
  `read-state.updated` events update the unread counts (see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect)). **Replies do
  not change `lastActivityAt` and never reorder DMs or Channels**: sidebar activity stays
  root-Message activity, while Thread activity is surfaced on roots through their Thread metadata
  and, for participants, the unread Reply indicator.
- **Timeline and composer UI:** `src/web/ConversationTimeline.tsx` provides the shared Channel and
  DM timeline and composer; `src/web/ChannelTimeline.tsx` adapts a Channel to it. Initial history
  loads in chronological order; `Load older messages` pages older
  Messages by `nextCursor` with a visible loading state, and initial/older load failures show an
  error with `Try again`. Each Message shows the author's Avatar, display name, `@handle`, a
  timestamp, body rendered through the safe Markdown subset and structured mention chips (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)), and a state label
  (`Sending…`, `Sent`, or `Failed to send`). The composer validates non-empty text and the
  10,000-code-point limit inline and creates optimistic pending Messages with a generated
  idempotency key while disabling the composer during the request. Success reconciles the pending
  item to the canonical Message by idempotency key and Message ID (never duplicating it) and
  refreshes Conversation summaries; failure keeps the failed item with `Retry`, which resends the
  same key and body. `401` triggers the existing sign-out flow; `403`/`404` refresh Conversations and
  move the view to its join affordance or generic unavailable state. Enter sends and Shift+Enter
  inserts a newline. Empty Channels keep the `No messages yet` state. Each root shows a `Reply`
  affordance; when Replies exist it also shows a `1 reply`/`N replies` button and `Last reply by
  <name> (@handle)` metadata, both of which open the Thread panel. Live `message.created`,
  `message.updated`, and `message.deleted` events reconcile roots into the timeline by Message ID
  and client idempotency key: edits update body and `editedAt` in place, and Tombstones replace
  content in place while keeping sequence/position. Reply events update the matching root's Thread
  metadata by `version` (so a deleted Reply lowers the count) and never enter the main timeline.
  Gap detection compares an event's Conversation sequence with the observed frontier
  (`latestSequence` from the newest page plus every observed event, roots and Replies alike), so
  non-contiguous root sequences never look like gaps; a real gap, a stale partial page, or a
  reconnect re-fetches the newest page (replacing a stale loaded window on a detected gap), and a
  `conversation.updated` removal moves the view to its access-lost state; see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
  Author-only `Edit` and `Delete` controls appear on live Messages; Admins additionally get
  `Delete` on any public-Channel Message, never `Edit`. `Edit` opens an inline textarea with
  Save/Cancel, client-side validation, and an inline error; a saved edit shows an `Edited` marker
  with a timestamp and tooltip. `Delete` asks for inline confirmation and then renders a
  content-free `This message was deleted.` Tombstone (`data-tombstone="true"`) with no
  Edit/Delete/Reply actions. A Tombstoned root with live Replies keeps its reply-count/last-reply
  controls, and with no live Replies offers `View thread`, so existing Replies stay reachable.
  Attachment selection, upload progress/retry/remove, inline safe-raster previews, download cards,
  and Attachment-only sending are part of ticket 13 (see [Attachments](#attachments)); live
  Messages also show the Reaction bar (chips with counts and who reacted, own toggle, built-in
  Unicode picker) described under [Reactions](#reactions). Ticket 15 adds sidebar unread badges
  and root `1 unread reply`/`N unread replies` indicators for
  Thread participants, and while a Conversation is open and visible the timeline advances the
  Member's Conversation read position to the newest loaded root Message; see
  [Read state and unread counts](#read-state-and-unread-counts). The composer offers Handle
  autocomplete against active Members with Conversation access (see
  [Formatting and structured mentions](#formatting-and-structured-mentions)); the edit form stays
  a plain-text source editor. The Mentions view is described under
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation).
  There is no edit history UI, and the composer is
  not a rich-text editor.
  DMs use the same timeline
  states, edits, Tombstones, same-key Retry, pagination, empty/error handling, and Thread panel;
  see [Direct messages](#direct-messages) and [Threads and Replies](#threads-and-replies).

### Threads and Replies

Any root Message in a Channel or DM can root a single-level Thread. Replies are normal Messages
with `rootMessageId` set to that root; Replies cannot themselves be replied to, and a Reply ID or a
root from another Conversation is rejected identically to an unknown root. Threads reuse migration
5's `messages.root_message_id`, `messages_timeline_idx`, same-Conversation root-reference trigger,
and immutable identity/ordering triggers; ticket 11 adds no migration, ticket 12 adds migration
**7** (`messages.thread_version`) for versioned Thread metadata, ticket 13 adds migration **8**
(`attachments` and `attachment_cleanup`) for Attachments, ticket 14 adds migration **9**
(`messages.reactions_version` and `message_reactions`) for Reactions, ticket 15 adds migration
**10** (`conversation_read_positions` and `thread_participants`) for read state, and ticket 16 adds
migration **11** (`message_mentions`) for structured Mentions, and ticket 17 adds migration **12**
(`message_mentions_user_created_idx` and mention-created Thread-participant backfill), so the next
migration number is **13**. Replies claim 0–10 pending Attachments atomically with the Reply insert and may be
Attachment-only, with the same ownership, limit, idempotency, and Tombstone rules as root Messages
(see [Attachments](#attachments)). Each Reply resolves and carries its own structured `mentions` with
the same active-Member/Conversation-access rules as roots (see
[Formatting and structured mentions](#formatting-and-structured-mentions)); Reply participation
and read positions follow the read-state rules, and a Reply Mention creates Thread participation
for the mentioned Member immediately before the mentioning Reply. Root and Reply sequences are shared per Conversation, so root
and Reply sequences are
not contiguous; ordering is always by Conversation sequence and timestamps are informative.

- **Reading a Thread (`GET /api/conversations/:conversationId/threads/:rootMessageId`):** requires an
  active Conversation member (Channel membership or DM participant). Access outcomes match Message
  reads: public Channel non-members get `403 channel_member_required`; unknown Conversations,
  private Channels to non-members, and DMs to non-participants (including non-member Admins) get the
  byte-identical `404 channel_not_found`; Admin has no override. The root must exist in the addressed
  Conversation and be a root (`root_message_id IS NULL`); an unknown ID, a Reply ID, and a root from
  another Conversation all return the same `404 thread_not_found` with no content echoed. The
  response is `{ "root": Message, "replies": [Message], "nextCursor": "<sequence>" | null,
  "replyCount": number, "latestSequence": number, "threadState": ThreadReadState }`: `root` carries
  current `thread` metadata and viewer-specific `threadParticipant`/`unreadReplyCount`,
  `replies` is a newest-first page (the UI reverses pages for chronological display), each Reply has
  `rootMessageId` set and `thread: null`, `limit` defaults to 50 and caps at 100, and
  `before=<nextCursor>` pages older Replies (Tombstoned ones included) by stable sequence with no
  gaps or duplicates even when Reply sequences skip (roots and other Replies consume sequences).
  `replyCount` is the number of non-Tombstone Replies; `latestSequence` is the Conversation
  sequence frontier at snapshot time. `threadState` is the requesting Member's Thread read state
  (`participant`, `readSequence` or `null`, `latestSequence` = newest Reply or the root,
  `unreadReplyCount`, and `unreadMentionCount` = unread Reply Mentions in this Thread for a
  participant; root Mentions belong to the Conversation and non-participants get `0`). A Tombstoned root is still
  readable with its existing Replies, and Tombstoned Replies remain readable content-free
  placeholders. Root and Replies each carry their own `mentions`, and Tombstoned Replies expose
  `mentions: []`. Responses never include emails.
- **Sending a Reply (`POST /api/conversations/:conversationId/threads/:rootMessageId/replies`):**
  requires a same-origin `Origin` and Conversation membership. The JSON body is exactly `{ "body",
  "clientMessageId", "attachmentIds" }` with root-Message rules: text of at most 10,000 Unicode
  code points (empty/whitespace-only allowed only with at least one Attachment; raw source
  preserved), a 1–128 character key from `[A-Za-z0-9._:-]`, and an ordered list of 0–10 pending
  Attachment IDs owned by the sender; a body `rootMessageId` is rejected per-field (`422`). The
  root must be a root Message in this Conversation, otherwise `404 thread_not_found`.
  A Tombstoned root keeps its Thread readable but rejects new Replies with `409 message_deleted`;
  an idempotent replay of a Reply that already exists still returns that Reply. Attachment claim
  failures return the same `422 validation_failed` `fields.attachmentIds` errors as root sends and
  commit nothing. One Workspace DO transaction re-checks access and root validity, validates and
  claims all referenced pending Attachments, assigns the next shared per-Conversation sequence,
  inserts the Reply, and increments the root's `thread.version`; a new Reply returns
  `201 { "message": Reply, "thread": ThreadSummary }` where `thread` is the root's updated summary
  (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`). A matching retry (same author, key,
  Conversation, canonical body, root, and ordered Attachment list) returns the original Reply with
  `200` and the root's current Thread summary without consuming a sequence; reusing a key for
  another Conversation, body, root, or Attachment set/order — including a key first used for a root
  or a Reply to another root — returns `409 client_message_id_conflict`.
  Concurrent Replies serialize in the DO with distinct monotonic sequences, racing identical
  retries create exactly one Reply, and racing conflicting payloads yield one `201` and one `409`.
  Reply bodies and client keys are never logged or echoed in errors. A Reply author becomes a
  Thread participant initialized at their own Reply sequence (see below).
- **Root Thread metadata:** root Messages everywhere (main timeline, Thread root, root send
  responses, DM responses, edit/delete responses, and realtime events) carry a derived `thread`
  object: `replyCount`, `lastReplyAt`, `lastReplyAuthor` (`{ id, handle, displayName, avatar }`,
  never email), and `version`. **Tombstoned Replies are excluded from `replyCount` and from
  last-reply metadata**: the "last" Reply is the highest-sequence non-Tombstone Reply, so when
  there are no live Replies the summary is `{ "replyCount": 0, "lastReplyAt": null,
  "lastReplyAuthor": null, "version": n }` (version remains non-zero after deletions). Replies
  carry `thread: null`. A Tombstoned root keeps its Thread and Replies and keeps reporting the live
  summary of its non-Tombstone Replies. `version` is the root's monotonic Thread revision, stored in
  `messages.thread_version` (migration 7) and incremented by every Reply creation and deletion in
  the same DO transaction. Because deleting a Reply can lower `replyCount` and move last-reply
  metadata backwards, `mergeThreadSummaries` orders summaries by the higher `version` (ties prefer
  the incoming summary) instead of assuming counts only increase, so stale fetches, late HTTP
  responses, and duplicate or out-of-order events can never regress live metadata. `ThreadSummary`
  stays viewer-neutral and version-ordered: ticket 15 puts viewer-specific Thread participation and
  unread Reply counts in separate top-level Message fields and `ThreadResponse.threadState`, never
  inside the shared summary. Later tickets that change Thread metadata itself must advance the same
  version.
- **Thread participation and unread:** migration 10 adds `thread_participants`
  (`root_message_id`, `conversation_id`, `user_id`, `source` in `root_author`/`reply_author`/
  `mention`, `read_sequence`, `joined_at`, `updated_at`; primary key `(root_message_id, user_id)`)
  with root-target, identity-immutable, monotonic-read-position, and Thread-capped triggers, plus
  indexes by User and Conversation. Participants are root authors, Reply authors, and Members
  mentioned in the Thread (root or Reply), with mention-created rows using `source: "mention"`.
  A root author starts at the root sequence; a Reply
  author starts at their own Reply sequence, so Replies before their first Reply are not newly
  Unread and later Replies are; an existing participant (for example a root author who later
  Replies) keeps their current position, never moves backward, and is never reset to the newer
  Reply. Reply authors with multiple Replies keep their first Reply position. A mention-created
  participant starts at `mentioningSequence - 1` (`mentionParticipantReadSequence`, 0 for a root
  mention) so the mentioning Message and later Replies count as Unread while earlier Replies are
  not newly Unread; an existing participant who is mentioned keeps their advanced position. A
  mention in a root creates participation at `rootSequence - 1`; a mention in a Reply creates
  participation at `replySequence - 1`; both work in Channels and DMs. Thread unread counts non-Tombstone Replies of that root after the participant's
  `read_sequence` that the participant did not author; it never counts the root or other Threads and
  never adds to Conversation unread. Non-participants can read a Thread (`threadState.participant:
  false`, `readSequence: null`, `unreadReplyCount: 0`, root `threadParticipant: false`,
  `unreadReplyCount: 0`) but have no Thread unread indicator, and marking their Thread read is a
  no-op. `POST /api/conversations/:conversationId/threads/:rootMessageId/read` advances a
  participant's position monotonically, capped at the Thread's newest Reply (or the root when there
  are none); older inputs are safe no-ops and non-participants get a `200` no-op state without a
  write or event. Thread reads do not clear Conversation unread and Conversation reads do not clear
  unrelated Thread unread. Reading a Thread clears Reply Mentions (and its `unreadMentionCount`),
  while root Mentions stay unread until the Conversation is read; the resulting
  `read-state.updated` event carries the Thread state and, when the Conversation's
  `unreadMentionCount` changed, the updated Conversation read state too. Migration 10 backfills existing Threads at migration time (root authors
  at the root, Reply authors at their earliest own Reply) so pre-existing Replies are not newly
  Unread; migration 12 backfills mention-created participants from existing T16 Mention rows at the
  earliest mentioning Message without moving existing participants. Tests execute the real
  migration SQL against synthetic schema-9/schema-11 datasets in memory, and running-app tests
  cover new Threads and mention participation.
- **Live delivery and resync:** `message.created`, `message.updated`, and `message.deleted` carry
  `rootThread` alongside `rootMessageId` for Replies; a Reply creation, edit, or deletion updates
  every Conversation member's main timeline and open Thread panel by `version`, even if an event or
  HTTP response arrives out of order. Editing a Reply does not change Thread metadata; deleting a
  Reply lowers the count and moves last-reply metadata as needed, and deleting a root keeps its
  Thread (the root's Tombstone carries the current summary on `message.thread`). Idempotent replay
  sends no second event; rejected edits/deletes emit nothing; non-members, non-participants,
  Admins without access, removed or deactivated Members, and revoked sessions receive nothing.
  Reconnect re-fetches the active Thread's newest page (root + newest Replies) and the main
  timeline's newest root page; a detected Conversation sequence gap triggers a resync newest-page
  fetch, and Thread panels never assume Reply sequences are contiguous. See
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
- **Thread panel UI:** clicking a root's `Reply` action or reply-count button opens an inline
  `Thread` region beside the Conversation in both Channel and DM views. The panel shows the root
  (author Avatar/display name/Handle/timestamp/body or Tombstone placeholder), the live reply
  count, Replies in chronological order (Avatar/display name/Handle/timestamp/body or Tombstone
  placeholder/state), `Load older replies` with cursor pagination and loading/error/retry
  handling, empty (`No replies yet`) and initial loading/error states, and a Reply composer
  labeled `Reply text` with `Send reply`. Replies are optimistic (`Sending…` → `Sent`, or
  `Failed to send` with same-key `Retry`), reconcile by Message ID and client idempotency key
  without duplicating, and validate non-empty/10,000-character rules inline. Authors can edit or
  delete their own Replies from the panel, and public-Channel Admins can delete any Reply; a
  deleted Reply becomes a content-free placeholder in place and the root's count/last-reply
  metadata updates from the versioned summary. Deleting the root from the panel keeps existing
  Replies readable, shows the root as a Tombstone, and replaces the Reply composer with a
  closed-Replies note (`thread-tombstone-note`); a Tombstoned root's remaining Replies stay
  readable and countable. Panel roots and Replies have no `Reply` action, so Replies cannot be
  replied to; `Close thread` returns to the Conversation. The panel reports authoritative root
  metadata, root content changes, and authoritative Thread read state back to the main timeline;
  `401` returns to sign-in and `403`/`404` refresh Conversations toward the join/denied or
  unavailable state. Opening a Thread while the page is visible advances the participant's Thread
  read position to the newest loaded Reply (or root), clears the root's unread Reply indicator, and
  reports the state to the main timeline; new Replies while the panel is visible are marked read as
  they arrive, and other tabs sync from `read-state.updated`. There is no Threads inbox or follow;
  mention-based participation is covered under
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation).
  Panel roots and Replies share the same Reaction bar as the main timeline (counts, who reacted,
  own toggle, built-in Unicode picker with grid plus any-emoji entry); see [Reactions](#reactions). They also render the safe
  Markdown subset and structured mention chips, and the Reply composer offers the same accessible
  Handle autocomplete as the main composer; see
  [Formatting and structured mentions](#formatting-and-structured-mentions).

### Read state and unread counts

Ticket 15 adds server-side read positions and derived unread state for Channels, DMs, and Threads;
ticket 17 adds derived unread Mention counts, the Mentions view, and mention-based Thread
participation. Unread is always computed from sequences, read positions, authorship, Tombstone
state, and Mention rows; no mutable unread counter is stored, so counts cannot drift. There is no
mark-unread, per-Message read receipt, typing indicator, presence, or standalone Threads inbox.
Migration 10 adds `conversation_read_positions` and `thread_participants`, and migration 12 adds
the Mention ordering index plus the mention-participant backfill (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)). The pure arithmetic lives
in `src/shared/read-state.ts` (`countUnreadConversationMessages`, `countUnreadThreadReplies`,
`resolveReadAdvance`, `initialRootParticipantReadSequence`, `initialReplyParticipantReadSequence`,
`mentionParticipantReadSequence`, `isMentionUnread`,
`countUnreadConversationMentionsForViewer`, `countUnreadThreadMentionsForViewer`,
`isNewerReadState`, and unread-count label formatters) and is shared by the Worker, web client, and
unit tests.

- **Storage (migration 10):** `conversation_read_positions` is keyed by
  `(conversation_id, user_id)` and stores the highest read Conversation sequence plus `updated_at`;
  triggers reject backward movement and any value above `conversations.last_sequence`, and an index
  covers `user_id`. A missing row means position `0`. `thread_participants` is keyed by
  `(root_message_id, user_id)` and stores `conversation_id`, `source` (`root_author`,
  `reply_author`, or `mention`), `read_sequence`, `joined_at`, and `updated_at`; triggers require a
  root Message in the same Conversation, keep participation identity immutable, reject backward
  read positions, and cap positions at the Thread's newest Message (Tombstoned Replies still count
  for ordering/capping); indexes cover `user_id` and `(conversation_id, root_message_id)`.
  `source: "mention"` marks mention-created participants; they start at
  `mentionParticipantReadSequence(mentioningSequence)` (immediately before the mentioning Message)
  so that Message and later Replies are Unread and earlier Replies are not newly Unread.
- **Migration backfill:** existing Channel memberships initialize at the Conversation's newest
  sequence (`conversations.last_sequence`, including Replies), so prior Channel history is visible
  but not Unread. Existing DM participants (both sides) likewise start at newest so pre-feature DM
  history is not Unread; DMs created after the migration follow the new-DM rule below. Existing
  Threads are backfilled with root authors at the root sequence and Reply authors at their earliest
  own Reply sequence (existing participants such as a root author who also replied keep the earlier
  position), so pre-existing Replies are not newly Unread and later Replies are. The real migration
  SQL is exercised in memory against a synthetic schema-9 dataset by
  `test/unit/read-state-migration.test.ts`. Migration 12 backfills mention-created Thread
  participants for existing T16 Mention rows: one participant per (Thread root, Member) at the
  earliest mentioning Message's sequence minus one, skipping Tombstoned Messages and leaving any
  existing participant row (root/Reply author or advanced position) untouched; the same migration
  adds `message_mentions_user_created_idx` for newest-first Mentions paging. It is exercised
  against a synthetic schema-11 dataset by `test/unit/mention-participation-migration.test.ts`.
- **Conversation unread:** `unreadCount` for a Member and Conversation is the number of root
  Messages whose sequence is after the Member's Conversation read position, authored by someone
  else, and not Tombstoned. Replies never contribute to Conversation unread, and the count is
  recomputed for every `GET /api/conversations` and read response. `unreadMentionCount` counts the
  Member's unread direct Mentions in that Conversation: root Mentions whose Message is after the
  Conversation read position plus Reply Mentions whose Message is after the participant's Thread
  read position, excluding Tombstones. Authorship is not excluded from Mention unread derivation
  (a self-Mention follows the same position rules), and Mentions never inflate `unreadCount` or
  Thread `unreadReplyCount`; Replies never inflate Conversation unread.
- **Initialization rules:** `#general` auto-join (setup, invite acceptance), Channel creation
  auto-join, joining a public Channel, being added to a Channel, and re-joining a Channel a Member
  previously left all initialize the Member's Conversation read position at the newest sequence so
  prior history is visible but not Unread. An idempotent join/add of an existing membership never
  resets an advanced position, and a newly created Channel starts the creator at `0`. Leaving or
  being removed keeps the read-position row; rejoining re-initializes at the newest sequence
  (monotonic, because the Conversation frontier never decreases); Thread positions are not reset by
  rejoining. A newly created DM initializes its creator at the first Message (sequence 1) and
  leaves the recipient with no position, so that first Message is the recipient's `unreadCount: 1`;
  later sends never auto-advance either participant (opening the DM does). Deactivation preserves
  read positions; reactivation ensures `#general` membership without reinitializing an existing
  position, so Messages that arrived while deactivated remain Unread on return (a missing position
  or a restored membership starts at newest). Membership reactivation is the only case where the
  `#general` read position is "ensured" rather than set to newest.
- **Thread participation and unread:** participants are root authors, Reply authors, and Members
  mentioned in the Thread (root or Reply) with access to the Conversation. A root author starts at the root sequence; a Reply
  author starts at their own Reply sequence (earlier Replies are not newly Unread; later Replies
  are); an existing participant keeps their current position (never moves backward) and is not
  reset when they Reply again. A mention-created participant starts immediately before the
  mentioning Message (`mentioningSequence - 1`, 0 for a root mention); a mention in a root creates
  participation at `rootSequence - 1`, and a mention in a Reply at `replySequence - 1`. Existing
  participants keep advanced positions. `ThreadReadState.unreadMentionCount` counts unread Reply
  Mentions after the participant's Thread read position (root Mentions belong to the Conversation;
  non-participants get 0). Edits reconcile Mention rows and mention-only participation atomically:
  removing a Mention releases a mention-only participant only when they authored no Message in the
  Thread and have no other remaining Mention there; root/Reply authors and Members with another
  Mention keep their participation and advanced positions; re-mentioning later initializes again
  at the new mentioning Message. Tombstoning a Message removes its Mentions and releases
  mention-only participation; a Tombstone carries no Mentions; deleting a root keeps its Replies
  and surviving participants. Thread unread counts non-Tombstone Replies of that root after the
  participant's read position that the participant did not author; the root itself and other
  Threads never count, and Thread unread never adds to Conversation unread. Non-participants can
  read Threads but have no participant row, no read position, no unread Reply count, and no root
  indicator; marking their Thread read is a no-op. Conversation reads do not clear Thread unread,
  and a Thread read clears only that Thread; root Mentions are cleared by reading the Conversation
  only, and Reply Mentions by reading the Thread only. A Tombstoned root keeps its Thread, participants, and
  Replies readable, and its Replies still contribute to participant Thread unread; deleting a Reply
  removes it from Thread unread and lowers the root's versioned reply count.
- **Read endpoints and DTOs:** `POST /api/conversations/:conversationId/read` and
  `POST /api/conversations/:conversationId/threads/:rootMessageId/read` accept `{}` (advance to the
  newest Message) or `{ "sequence": <non-negative safe integer> }`, require a same-origin `Origin`,
  and use the same Conversation/Thread access outcomes as other Message and Thread operations
  (`403 channel_member_required`, byte-identical `404 channel_not_found`, `404 thread_not_found`,
  no Admin override). Advances are monotonic and capped at the newest Message; older or equal
  submissions are safe `200` no-ops; each request changes only the requesting Member's position.
  Conversation reads return `200 { "readState": { "conversationId", "readSequence",
  "latestSequence", "unreadCount", "unreadMentionCount" } }`; Thread reads return
  `200 { "threadState": { "conversationId", "rootMessageId", "participant", "readSequence",
  "latestSequence", "unreadReplyCount", "unreadMentionCount" } }` (`participant: false`,
  `readSequence: null`, `unreadReplyCount: 0` for non-participants, with no write or event).
  `GET /api/conversations` reports the derived `unreadCount`; `GET .../threads/:rootMessageId` adds
  `threadState`; every Message DTO carries its structured `mentions`; root Messages on every read/send/edit/delete/realtime surface carry viewer-specific
  `threadParticipant` and `unreadReplyCount` (always `false`/`0` on Replies) while `thread` remains
  the shared versioned `ThreadSummary`. The web client also keeps root indicators in a small
  read-state overlay ordered by `(latestSequence, readSequence)`, so an older fetch or event can
  never regress a newer indicator, and replaces it from the fresh page on reconnect/resync.
- **Live updates and web UI:** creating a root Message or root Tombstone fans `read-state.updated`
  out to each other current Conversation member's sockets (all tabs); creating or deleting a Reply
  fans it out to each other current Thread participant's sockets (all tabs); Reply Mentions also
  deliver targeted Conversation read-state updates to the mentioned Members' tabs; edit/delete
  Mention changes deliver targeted Conversation and Thread updates only to the Members whose
  Mentions were added or removed (including a non-participant Thread state so a released
  mention-created participant clears their indicator live); explicit reads notify the requesting
  Member's own tabs, and a Thread read that clears Reply Mention unread carries both the Thread and
  updated Conversation read state in one event. Authors are excluded unless a self-Mention changes
  their own state, and non-participants, non-members, and other Users' sockets never receive
  another Member's mention counts. The sidebar
  shows per-Conversation unread and mention-count badges for Channels and DMs plus a total Mentions
  navigation indicator, updating live and clearing on read; root Messages show a `1 unread reply`/`N
  unread replies` indicator in the main timeline for participants only, updating and clearing live.
  While a Conversation or Thread panel is open and the page is visible, the client advances the
  relevant read position to the newest loaded Message/Reply through a debounced, monotonic marker
  that submits explicit sequences, marks on load/live Messages/focus/visibility return, never marks
  while hidden or on another view, and treats failures as retryable on the next trigger. Marking
  read in one tab syncs the other tabs through `read-state.updated`; reconnect re-fetches
  Conversation summaries (`unreadCount`) and the active timeline/Thread state, and read positions
  survive restarts.
- **Explicit non-goals:** no mark-unread, per-Message read receipts, typing indicators, presence,
  Thread following/unfollowing, standalone Threads inbox, group/`@channel`/`@here` mentions, or
  mention notifications outside the Mentions view and derived indicators are added.

### Mentions view, unread mentions, and mention-based Thread participation

Ticket 17 turns the structured Mention rows from ticket 16 into a Mentions view, per-Conversation
unread Mention counts, and mention-based Thread participation, building on ticket 15's read
positions without adding mutable counters. Migration **12** (`mention_thread_participation`) is
additive after migration 11: it adds `message_mentions_user_created_idx` on
`(mentioned_user_id, created_at DESC, message_id DESC)` for newest-first Mentions paging and
backfills `thread_participants` rows (`source: "mention"`) for existing T16 Mention rows at the
earliest mentioning Message's sequence minus one, skipping Tombstoned Messages and never moving
existing root/Reply-author or advanced positions. The next migration number is **13**.

- **Unread Mention counts:** `ConversationSummary.unreadMentionCount`,
  `ConversationReadState.unreadMentionCount`, and the sidebar mention badge derive the acting
  Member's unread direct Mentions in that Conversation: root Mentions whose Message sequence is
  after the Conversation read position, plus Reply Mentions whose Message sequence is after that
  Thread participant's read position, excluding Tombstones. `ThreadReadState.unreadMentionCount`
  counts unread Reply Mentions after the participant's Thread read position (root Mentions belong
  to the Conversation; non-participants get `0`). Reading the Conversation clears root Mentions
  only; reading the Thread clears Reply Mentions only; Mention unread never inflates Conversation
  `unreadCount` or Thread `unreadReplyCount`, and own-authored Mentions follow the same position
  rules as any other Mention. Pure helpers `isMentionUnread`,
  `countUnreadConversationMentionsForViewer`, and `countUnreadThreadMentionsForViewer` in
  `src/shared/read-state.ts` are the executable specification, and the Worker applies the same
  rules in SQL over `message_mentions`, `messages`, `conversation_read_positions`, and
  `thread_participants`.
- **Mention-based Thread participation:** a Member mentioned in a Thread root or Reply (direct
  structured Mention, in a Channel or DM) becomes a Thread participant. New mention-created
  participants start immediately before the mentioning Message
  (`mentionParticipantReadSequence`, 0 for a root mention), so the mentioning Message and later
  Replies are unread while earlier Replies are not newly unread; existing participants keep their
  advanced positions (root/Reply authors stay at their initial positions). Participation is
  registered in the same DO transaction as root/Reply/DM sends and reconciled on edits and
  Tombstones through the `message-relations.ts` seam and
  `src/worker/domain/mention-participation.ts`: adding a Mention creates participation; removing
  it releases only a mention-only participant who authored no Message in that Thread and has no
  other remaining Mention there; root/Reply authors and Members with another Mention keep
  participating; re-mentioning later initializes again at the new mentioning Message. Deleting the
  mentioning Message removes its Mentions and associated unread indicators/participants; a
  Tombstone carries no Mentions; deleting a root keeps its Replies, surviving participants, and
  Thread readability.
- **Mentions API (`GET /api/mentions`):** requires an active session and returns the acting
  Member's direct Mentions newest-first with `{ "mentions": MentionItem[], "nextCursor": string |
  null }`; `?limit=` defaults to 50 and caps at 100 and `?before=<nextCursor>` pages older Mentions
  with a stable `(mentionedAt, messageId)` cursor and no gaps or duplicates. Each `MentionItem`
  carries the canonical viewer-specific `message` (Mentions, Attachments, Reactions with
  `reactedByMe`, Thread metadata), `mentionedAt` (when the Mention row was created by the send or
  the edit that added it), `unread`, Conversation context (`channel: ChannelSummary` with
  `joined: true` for Channels or `dm: { counterpart }` for DMs, always email-free), and Thread
  context for Reply Mentions (`rootMessageId`, email-free `rootAuthor`, single-line
  `rootExcerpt`, `rootDeleted`; `null` for root Mentions). Only live Messages in Conversations the
  Member can currently access appear: left/removed Channels, private Channels the Member is not
  in, DMs the Member does not participate in (Admins get no override), Tombstoned Messages, and
  deleted Mentions are filtered inside the query before `LIMIT`, so they never consume page slots,
  reveal existence, or leak bodies/emails. Edits reconcile rows (unchanged Mention rows keep their
  creation timestamp and order); newly added older Mentions derive their read state from current
  read positions. The route lives in `src/worker/routes/mentions.ts`, the domain query in
  `src/worker/domain/mention-view.ts`, and the Workspace DO method is `listMentions`.
- **Live delivery:** Mention counts, participation, and read status update across each affected
  User's tabs through `read-state.updated`; events never carry another Member's mention counts.
  Root creation/Tombstone fanout includes derived `unreadMentionCount` for current members; Reply
  Mentions additionally send targeted Conversation read-state updates to the mentioned Members;
  Root/Reply edit and deletion Mention changes send targeted Conversation and Thread read-state
  updates only to the Members whose Mentions were added or removed (a non-participant Thread state
  clears a released mention-created participant's indicator); a Thread read that clears Reply
  Mention unread includes both the updated Conversation and Thread read state in one event;
  non-mention T15 event behavior is unchanged. Reconnect re-fetches Conversations and Mentions;
  `read-state.updated` events apply to loaded Mentions monotonically (unread → read only).
- **Web UI:** `/mentions` (routed through `App.tsx`/`AppShell.tsx`/`router.ts`, allowlisted for
  authenticated Members) renders the acting Member's Mentions newest-first with loading, empty,
  error/retry, and `Load older mentions` cursor-pagination states. Each item shows the author's
  Avatar/display name/Handle, Conversation context (`#slug` or `Direct message with <name>`),
  Thread context (`Replying in Thread · <root author>: <excerpt>` or the deleted-root note) for
  Replies, the Message body through the same safe Markdown/mention renderer as the timelines,
  Message/mention timestamps, an explicit `Unread`/`Read` state, and unread styling. Root Mentions
  link to their Conversation (`/`, `/channels/:slug`, or `/dm/:conversationId`); Reply Mentions
  deep-link to the Conversation with `?thread=<rootMessageId>`, which opens the Thread panel from
  client navigation or a fresh direct load and advances both read markers to clear the Mention.
  The sidebar renders per-Conversation mention-count badges (`@ N`) for Channels and DMs and a
  total Mentions navigation indicator, updating and clearing live across tabs. Mentions arriving,
  being edited/removed, or being Tombstoned reload the newest page on open Mentions views; live
  Message/Reaction changes for loaded Mentions or their root Thread context also refresh; opening
  a Mention marks the relevant Conversation/Thread read through the normal visibility-gated read
  markers; reconnect re-fetches; and the view stays usable at mobile widths.
- **Tests:** `test/unit/mention-view.test.ts` covers cursor/page-query/excerpt helpers, Mention
  unread derivation/counts, and unread-mention labels; `test/unit/mention-list-state.test.ts`
  covers live read-state application to loaded Mentions;
  `test/unit/mention-participation-migration.test.ts` executes migration 12 against synthetic
  schema-11 data; `test/integration/mention-participation.test.ts` covers root/Reply/Channel/DM
  participation initialization, preserved positions, edit add/remove/re-add, deletion/Tombstone
  cleanup, root deletion behavior, unread mention counts, and Conversation-vs-Thread read clearing;
  `test/integration/mentions-view.test.ts` covers `GET /api/mentions` listing, context, read/unread
  derivation, access filtering, cursor paging, default/cap limits, edit reconciliation, and
  auth/validation; `test/integration/mentions-realtime.test.ts` covers targeted multi-tab
  `read-state.updated` fanout and persistence/reconnect; `test/browser/mentions.spec.ts` covers
  the Mentions view states/links/pagination/badges/live edits/deletes/DM mentions/deep links/
  multi-tab sync/reconnect in Chromium.

### Reactions

Ticket 14 adds Unicode emoji Reactions on non-Tombstone Messages, including Replies, in Channels and
DMs. Any active Member with access to the Message's Conversation may add or remove their own
Reaction; multiple distinct emoji per Member are allowed, the same emoji again is idempotent, and
Members can remove only their own `(Message, Member, emoji)` tuple. Reactions produce no
notifications, support no custom emoji or Admin removal of others' Reactions, and are cleared when
their Message is deleted. Migration 9 appends `messages.reactions_version` and the
`message_reactions` table (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)).

- **Storage (migration 9):** `message_reactions` is keyed by the composite primary key
  `(message_id, user_id, emoji)` — one Reaction per `(Message, Member, emoji)` tuple, so uniqueness
  and ownership are structural — and also stores `conversation_id` and `created_at`.
  `message_id`, `conversation_id`, and `user_id` reference `messages`, `conversations`, and
  `users`; indexes cover `(conversation_id, message_id)` and `user_id` (the primary key covers
  Message lookups). Triggers require the Message to be live (`deleted_at IS NULL`) and the
  denormalized `conversation_id` to match the Message's own Conversation, and reject any update to
  a Reaction row (Reactions are only inserted or deleted; removing and re-adding creates a new
  row). `messages.reactions_version` is a monotonic revision embedded in every Message DTO:
  every changed Reaction add or remove increments it in the same Workspace DO transaction as the
  write (rows start at 0), while idempotent no-ops leave it unchanged and a Tombstone keeps its
  last value. `DELETE /api/messages/:messageId` clears the Message's Reaction rows inside the
  same Tombstone transaction via `removeMessageRelations`, so a Tombstone can never expose stale
  Reactions. No env bindings are added.
- **Emoji validation rule:** a Reaction emoji must be exactly one Unicode emoji sequence — a
  pictographic base with optional emoji presentation selector (U+FE0F) and optional skin-tone
  modifier, a regional-indicator flag pair, a keycap sequence (`0-9`, `#`, or `*` plus U+20E3), or
  a tag-sequence flag — optionally joined into one ZWJ (U+200D) sequence, and at most 16 Unicode
  code points. The value is not trimmed or normalized: empty/whitespace-only values, surrounding
  whitespace, control characters, invisible characters other than the allowed joiners/selectors,
  ASCII/arbitrary text, shortcodes, multiple adjacent emoji, malformed sequences, and overlong
  chains are rejected. Real multi-codepoint sequences such as `❤️`, `👍🏽`, `👩‍💻`, `👨‍👩‍👧‍👦`,
  `🏳️‍🌈`, `🇺🇸`, `1️⃣`, and `🤷🏽‍♀️` are accepted. The exact code-point sequence is the storage key, so
  `❤` and `❤️` are distinct Reactions; clients submit the exact emoji returned in summaries. The
  rule lives in `src/shared/reactions.ts` and is shared by the Worker and the web client; no custom
  emoji, images, external services, or third-party emoji libraries are used. The picker's
  free-entry field trims surrounding whitespace for entry convenience before applying this exact
  rule (`validateReactionEmojiEntry`); the API itself never trims or normalizes.
- **Adding (`POST /api/messages/:messageId/reactions`):** requires an active session, a same-origin
  `Origin`, and Conversation membership (Channel member or DM participant) for the Message's
  Conversation. The JSON body is exactly `{ "emoji": "…" }`; invalid emoji, missing `emoji`, or any
  extra field is `422 validation_failed` with per-field messages that never echo the submitted
  value. One Workspace DO transaction re-checks access, rejects Tombstones with
  `409 message_deleted`, inserts a new `(Message, Member, emoji)` row (bumping
  `reactionsVersion`) or treats an existing tuple as an idempotent no-op, and returns
  `200 { "message": Message }` whose `reactions` field is the acting Member's updated summary. An
  idempotent add emits no realtime event and does not change `reactionsVersion`. Access outcomes
  match Message reads/edits: inaccessible private Channels and DMs (including for Admins) return the
  byte-identical `404 channel_not_found`, public-Channel non-members get
  `403 channel_member_required`, unknown Message IDs get `404 message_not_found`, and deactivated or
  unauthenticated callers get `401`. Admins have no override: a non-member Admin cannot react to a
  public-Channel Message and cannot read or react to private Channels or DMs they are not part of.
  Reaction requests log only safe method/path/status metadata; bodies and Message content are never
  logged or echoed in errors.
- **Removing (`DELETE /api/messages/:messageId/reactions/:emoji`):** the emoji is a URL-encoded
  path segment (`encodeURIComponent(emoji)`); malformed/empty/multi-segment paths are plain
  `404 not_found`, and an invalid decoded emoji is `422 validation_failed` with an `emoji` field
  error. Removal deletes only the acting Member's own `(Message, Member, emoji)` tuple: other
  Members' Reactions for the same emoji stay, Members cannot remove others' Reactions, and Admins
  get no removal override. Removing an absent own Reaction is an idempotent `200` no-op with no
  event and no `reactionsVersion` change. Tombstoned Messages reject removal with
  `409 message_deleted`; access and Origin/session rules match the add endpoint. Responses are
  `200 { "message": Message }` with the acting Member's updated summary. There is no GET endpoint
  for a standalone summary (Reactions are always delivered on Messages); unsupported methods get
  `405 method_not_allowed` with `Allow: POST` on the collection and `Allow: DELETE` on the item.
- **Message DTO and summaries:** every Message surface — main timeline pages, Thread root and
  Replies, send/Reply/DM responses, edit and delete responses, realtime events, reconnect fetches,
  and Tombstones — carries `reactions` and `reactionsVersion`. `reactions` is an array of
  `{ emoji, count, reactors, reactedByMe }` groups for the requesting Member: `count` equals
  `reactors.length`; `reactors` are email-free `{ id, handle, displayName, avatar }` references in
  reaction-creation order (ties broken by User ID); groups are ordered by `count` descending and
  then emoji in Unicode code-point order; `reactedByMe` marks whether the requesting Member is one
  of the reactors. Tombstones always carry `reactions: []` and their last `reactionsVersion`.
  Summaries are deterministic across reads and events. Because `reactedByMe` is viewer-specific,
  the same underlying Reaction state renders differently per Member; `message.updated` and
  `reaction.updated` fanout recomputes the canonical Message per receiving User so no Member sees
  another Member's perspective. The web client merges Reaction summaries by `reactionsVersion`
  (higher revision wins; incoming wins ties) independently of content/Thread versioning, so stale
  fetches and late events never regress a newer summary, while a Tombstone is terminal and always
  clears Reactions.
- **Realtime `reaction.updated`:** a changed add or remove emits one `reaction.updated` event after
  commit with payload `{ conversationId, messageId, sequence, rootMessageId, message }`, where
  `message` is the canonical Message with the receiving Member's Reaction summary. Fanout uses the
  existing per-socket session/Membership/Conversation re-authorization: current members of the
  Conversation (Channel members or DM participants), including all of the acting Member's tabs,
  receive it; non-members, DM non-participants, Admins without access, removed/deactivated Members,
  and revoked sessions receive nothing. No-op adds/removes emit nothing; there is no replay log, and
  reconnecting clients re-fetch history to recover missed changes. Deleting a Message emits only
  `message.deleted` (with `reactions: []`), never a stale `reaction.updated`; a `reaction.updated`
  message is always a live, non-Tombstone Message. See
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).
- **Reaction UI:** live non-Tombstone Messages in the main timeline, Thread panel, Channels, and
  DMs render a Reaction bar with emoji-grouped chips (emoji plus count), pressed styling and
  `aria-pressed` for the acting Member's own Reactions, and accessible who-reacted text: each
  chip's accessible name lists reactors as `Display Name (@handle)` and says whether the acting
  Member reacted, and its `title` tooltip shows the email-free reactor list. Clicking a chip toggles
  the acting Member's own tuple: it adds their Reaction when absent (including on someone else's
  Reaction, never removing theirs) and removes only their own when present; there is no
  Admin-specific removal control. An `Add reaction` button opens a built-in Unicode emoji picker
  (`src/web/EmojiPicker.tsx`) containing a bundled fixed grid of common Unicode emoji
  (`REACTION_PICKER_EMOJIS`, including multi-codepoint sequences such as `❤️`) rendered as native
  text, plus a small labelled free-entry field (`Enter any emoji` with an `Add` button or Enter) so
  any valid Unicode emoji outside the grid is reachable in the browser. Free entry is validated
  with the shared Unicode rule, trims surrounding whitespace from the typed/pasted value, shows a
  clear inline error for invalid input (for example text, multiple emoji, or shortcodes), and then
  calls the same selection path as a grid button; the API still accepts any emoji passing the
  validation rule. There are no custom emoji, images, shortcodes, skin-tone variants, search, or
  external CDN requests. Choosing an emoji from the grid or free entry adds it, or toggles the
  acting Member's existing Reaction with that emoji off. The picker opens as a labelled dialog,
  focuses its first emoji, closes on Escape (returning focus to the trigger) or an outside click,
  and stays within mobile viewports without horizontal overflow, with the free-entry field usable
  at mobile widths. While a Reaction request is
  pending, chips and the picker trigger are disabled and a `Saving…` status is shown; a failed
  request shows an inline alert and a `Retry` button that repeats the same operation. Tombstones and
  optimistic local entries render no Reaction controls; a Message that becomes a Tombstone while a
  request is in flight unmounts its controls, and a `409 message_deleted` response re-fetches so the
  Tombstone replaces the stale Message. Live `reaction.updated` events update the matching root or
  Reply in place across tabs and contexts (the Thread panel reports changed roots back to the main
  timeline), and reconnect re-fetches recover missed Reactions. Reactions are absent from
  non-members' views entirely because the unchanged Conversation access boundary hides the
  Conversation and its Messages.

### Formatting and structured mentions

Ticket 16 adds a safe Markdown subset and structured direct `@handle` Mentions to Messages in
Channels and DMs, on roots and Replies. Migration 11 stores Mentions (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)); formatting is rendered
client-side from canonical source text and adds no persisted markup, rich-text editing, or
third-party dependencies. No env bindings are added; ticket 15 owns read state, and ticket 17
builds the Mentions view, unread Mention counts, and mention-based Thread participation on these
stored records.

- **Safe Markdown subset:** Message bodies store canonical source text of at most 10,000 Unicode
  code points; the client renders a lightweight subset through a dependency-free parser
  (`src/shared/markdown.ts`) and React renderer (`src/web/MarkdownBody.tsx`) with no
  `dangerouslySetInnerHTML` and no third-party Markdown/HTML libraries. Supported syntax: bold
  (`**text**`, `__text__`), italic (`*text*`, `_text_`), strikethrough (`~~text~~`), inline code
  (`` `code` ``), fenced code blocks (triple backticks or tildes, with an optional safe language
  label), blockquotes (`> `, including nested quotes), and links (`[label](url)` with inline
  formatting in the label). Inline formatting nests, backslash escapes ASCII punctuation (including
  `\@`, which suppresses a Mention), and malformed or unclosed markers stay literal; headings,
  lists, tables, and images are not part of the subset and remain readable plain text. Links are
  restricted to `http:`, `https:`, and `mailto:`; destinations are trimmed, validated (no
  whitespace, control characters, or backslashes), and canonicalized for http(s). Unsafe or
  unsupported schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, `about:`,
  protocol-relative, relative, or scheme-less URLs) never produce an anchor: the readable label is
  rendered as plain text and the destination is dropped. Rendered links open in a new tab with
  `target="_blank"` and `rel="noopener noreferrer nofollow"`. Raw HTML-looking tags, comments, and
  declarations are emitted as inert literal text tokens and never interpreted; Markdown image
  syntax (`![alt](url)`) stays literal text and never becomes an `<img>` or link. All text and code
  is escaped by React, and the browser renders no injected `script`, `img`, `iframe`, `embed`, or
  `object` elements. There are no link previews, embeds, custom emoji, or rich-text editing; plain
  text stays readable without any formatting, and malformed markup never throws.
- **Direct Mention rules:** only direct `@handle` tokens resolve, and only to active Members with
  current access to the Conversation — Channel members for Channels and the two active
  participants for DMs. Self-mentions resolve when the author is an active Member with access.
  Unknown Handles, deactivated Members, active non-members of a Channel, non-DM participants, and
  reserved channel-wide words never become Mentions and remain plain text. `@channel`, `@here`,
  and `@everyone` are reserved: they are never structured, never notified, and never rendered as
  chips, even when an active Member owns that Handle. Handles match case-insensitively and
  normalize to their canonical lowercase form; each Member is recorded at most once per Message
  even when the Handle appears repeatedly. Token boundaries: `@` must start the text or follow a
  character other than a Unicode letter, digit, `_`, `-`, `.`, `+`, `@`, or `\`; the maximal
  `[A-Za-z0-9_-]` run after `@` must be 2–32 characters; and the token must end before a character
  other than a Unicode letter, digit, `_`, `-`, or `@`. Emails such as `a@b`,
  `user@handle.example`, and `@handle@example.test`, `@@handle`, and overlong runs therefore never
  match. Mention-like text inside inline code spans, fenced code blocks, link labels and
  destinations, raw HTML tags, and backslash-escaped `@` never produces a Mention. The same
  parser and rules drive composer autocomplete and server resolution.
- **Storage (migration 11):** `message_mentions` stores `message_id`, `conversation_id` (the
  denormalized Conversation for access checks and Mentions-view queries),
  `mentioned_user_id`, and `created_at`, with composite `PRIMARY KEY (message_id,
  mentioned_user_id)` — one row per Message/Member pair, so duplicates and ownership are
  structural — and `REFERENCES` to `messages`, `conversations`, and `users`. Indexes cover
  `(mentioned_user_id, message_id)`, `(conversation_id, message_id)` for Conversation-scoped reads,
  and (migration 12) `(mentioned_user_id, created_at DESC, message_id DESC)` for the newest-first
  Mentions view. Triggers require the Message to
  be live (`deleted_at IS NULL`), require the denormalized `conversation_id` to match the Message's
  Conversation, require the mentioned User to have an active Membership, and reject updates (rows
  are inserted, replaced, or deleted). Resolution and insertion happen inside the same Workspace
  DO transaction as Message creation; edits replace all rows for the Message atomically through
  `reconcileMessageRelations`; Tombstoning deletes them in the same transaction through
  `removeMessageRelations`, so a Tombstone exposes no Mentions. Resolution happens only at write
  time; rows remain if a Member later loses access or is deactivated, and read views (tickets
  15/17) re-check current access. Attachment-only and empty bodies create no rows. No env bindings
  are added and no derived unread/mention counters are stored.
- **Message DTO and realtime data:** every Message surface carries `mentions`, an array of
  email-free `{ id, handle, displayName, avatar }` references ordered by Handle ascending:
  main-timeline pages, Thread root and Replies, send/Reply/DM responses, edit and delete
  responses, `reaction.updated` payloads, realtime events, and reconnect fetches. Tombstones always
  carry `mentions: []`, and an empty body carries no Mentions. Because Reaction summaries are
  viewer-specific, fanout rebuilds the canonical Message per receiving User, preserving `mentions`,
  `attachments`, and `reactions`/`reactionsVersion` together. No new event type is needed:
  `message.created` carries the resolved Mentions; `message.updated` carries the reconciled
  Mentions of an edited body (and clears them when all Handles were removed); `message.deleted`
  carries a Tombstone with `mentions: []`. The strict realtime parser validates the mention list
  shape, rejects email-bearing/extra fields, uppercase or reserved Handles, duplicate references,
  and Tombstones carrying Mentions.
- **Editing reconciliation:** editing a Message re-resolves Mentions from the edited body against
  current Conversation access inside the same transaction: adding a Handle records a Mention,
  removing it deletes the row, replacing it swaps rows, access/deactivation changes are reflected,
  and removing all Handles clears the list. Rejected edits and edits of Tombstones change nothing.
  Deleting a Message removes its Mention rows and returns a Tombstone with `mentions: []`; existing
  Replies keep their own Mentions.
- **Web rendering and composer autocomplete:** `MessageItem` renders live and optimistic bodies
  through `MarkdownBody` in the main timeline and Thread panel for Channels and DMs. Mention tokens
  render as chips (`data-testid="mention-chip"`, `data-mention-handle`, `data-mention-user-id`, and
  a display-name tooltip) only when the token matches a structured Mention on the Message; unknown,
  non-member, inactive, and reserved Handles stay plain text. Optimistic local Messages render
  Markdown formatting immediately with plain mention tokens until the canonical response arrives.
  The Channel/DM and Thread Reply composers offer accessible Handle autocomplete: typing `@` (or
  `@prefix`) opens a labelled `Mention suggestions` listbox of active Members with access to the
  Conversation — Channel members for Channels, and the two active participants (recipient and self)
  for a new or existing DM — sorted by Handle and filtered by Handle or display name, excluding
  non-members, deactivated Members, and reserved words. ArrowUp/ArrowDown move the active option,
  Enter or Tab selects it, Escape closes the menu without changing the draft, and a mouse click
  selects it. Selecting replaces the typed token with `@handle ` as plain text, preserving
  surrounding text and caret position; Enter still sends when no suggestions are open, and
  pending/retry/Attachment/Tombstone behavior is unchanged. The edit form remains a plain-text
  source editor (hints note that Markdown and `@mentions` render on save). Ticket 17 adds the
  Mentions view, unread Mention counts, and mention-based Thread participation (see
  [Mentions view, unread mentions, and mention-based Thread participation](#mentions-view-unread-mentions-and-mention-based-thread-participation)).
- **Tests:** `test/unit/markdown.test.ts` covers the subset, malformed markup, raw HTML/script/
  image/iframe inertness, and safe/unsafe link schemes; `test/unit/mentions.test.ts` covers token
  boundaries, emails, reserved words, code/link/escape exclusions, query detection, candidate
  filtering, and insertion; `test/unit/realtime.test.ts` and `test/unit/timeline-state.test.ts`
  cover strict Mention event validation and reconciliation; `test/integration/mentions.test.ts`
  covers Channel/DM/root/Reply resolution, unknown/inactive/non-member/reserved/email/boundary
  cases, duplicates, self and case-insensitive resolution, code/link/escape exclusions,
  Markdown/raw-HTML/unsafe-link source preservation (no server-side interpretation),
  attachment-only bodies, edits, access changes, deletion, realtime create/edit/reaction/delete
  events, reconnect fetches, email-free responses, and no body/email logging;
  `test/browser/formatting-and-mentions.spec.ts` covers rendered formatting and DOM safety in
  Chromium, chips versus plain Handles across Channels, DMs, roots, and Replies, live and inline
  edit chip reconciliation, content-free Tombstones, and autocomplete insertion in Channel, DM,
  and Thread Reply composers.

### Direct messages

A DM is a direct, unnamed Conversation between exactly two Users, created only when its first
Message is sent. DMs have no self-DM, group DM, leave, hide, or close in v1; the participant pair is
fixed and retained. DMs support single-level Threads and Replies, Unicode Reactions, read
state/unread counts, safe Markdown formatting, and structured direct Mentions with the
same routes, metadata, idempotency, pagination, edits, deletes/Tombstones, Reaction summaries,
and live delivery rules as Channels (see [Threads and Replies](#threads-and-replies),
[Reactions](#reactions), [Read state and unread counts](#read-state-and-unread-counts), and
[Formatting and structured mentions](#formatting-and-structured-mentions)) and Attachments on
roots and Replies, including Attachment-only first
Messages (see [Attachments](#attachments)); only the two fixed participants can open a DM
Thread or reply in it, and only an author may edit or delete a DM Message — Admins who are
participants gain no moderation control over the other participant's Messages, and non-participant
Admins have no access at all. Migration 6 adds `dm_conversations` (see **Migrations** under
[Runtime configuration and routing](#runtime-configuration-and-routing)): one row per DM
Conversation with `conversation_id` primary key, `user_low_id`/`user_high_id` (with
`CHECK (user_low_id < user_high_id)` and `UNIQUE (user_low_id, user_high_id)`, so the unordered
pair is unique and exactly two distinct participants exist), indexes for each participant column,
insert triggers requiring a `kind = 'dm'` Conversation and both existing Users, immutable/no-delete
triggers, and a `messages` insert trigger requiring the participant pair to exist before any
Message is stored in the DM. `conversations.kind = 'dm'` remains the shared Conversation identity
and sequence owner.

- **Creation and send (`POST /api/dm/:recipientUserId/messages`):** requires an active session, a
  same-origin `Origin`, and an active recipient. The JSON body is exactly `{ "body",
  "clientMessageId", "attachmentIds" }` with ticket 08's body, Attachment-ID, and key rules (text of
  at most 10,000 code points and empty/whitespace only with at least one Attachment; 1–128
  character key; ordered 0–10 pending Attachment IDs); a body `recipientUserId` and group-DM fields
  (`recipientUserIds`, `participantIds`, `participantUserIds`, `participants`, `isGroup`, `group`,
  `groupDm`) are rejected with per-field `422` errors, as is a body `rootMessageId`. Self-DMs are
  `422 validation_failed` with `fields.recipientUserId`; unknown recipients are `404
  member_not_found`; deactivated recipients are `409 member_not_active`. Attachment ownership,
  pending state, and expiry are validated before a new DM Conversation is created, so a rejected
  claim never leaves an empty DM; claim failures return `422 validation_failed`
  `fields.attachmentIds`. If no DM exists for the pair, one Workspace DO transaction creates the DM
  Conversation, the fixed participant pair, and the sequence-1 first Message (claiming its
  Attachments atomically with the Message) and initializes the creator's Conversation read
  position at that sequence-1 first Message, leaving the recipient unread (`unreadCount: 1`); if a
  DM already exists, the Message joins it through the shared Conversation rules and never
  auto-advances either participant's read position. The response is
  `201 { "conversation": ConversationSummary, "message": Message }` for a new Message (including
  the first Message that creates the DM) and `200` for a matching idempotent retry; reusing a key
  for a different Conversation, body, target, or ordered Attachment list is `409
  client_message_id_conflict` and creates nothing. Concurrent first Messages between the same two Members serialize in the DO and resolve
  to one unique pair/Conversation; a concurrent identical retry replays the original Message and
  consumes no sequence. The response's Conversation summary uses the acting Member's perspective
  (`dm.counterpart`), contains no emails, and never includes Message bodies beyond the canonical
  `message`.
- **Sending into an existing DM:** `POST /api/conversations/:conversationId/messages` sends root
  Messages for DM participants with the same validation, sequences, idempotency, and pagination
  rules as Channels; a Message sent by either route replays identically through the other. The DM
  route always requires the recipient to be active; the active participant can continue posting in
  an existing DM through the Conversation route when the other participant is deactivated.
- **Participant-only access:** `checkConversationAccess` in
  `src/worker/domain/conversation-access.ts` is the single Conversation access boundary for
  Channels and DMs. DMs allow only their two fixed participants while both are active;
  non-participants, including Admins, receive the byte-identical `404 channel_not_found` response
  as an unknown Conversation for reads, sends, edits, and deletes. Even an Admin who is a DM
  participant cannot edit or delete the other participant's Messages (`403 not_message_author`);
  DMs have no Admin moderation override. No emails appear in Message authors, DM
  summaries, or responses; Message bodies and client keys are never logged or echoed in errors.
  Non-participants cannot see the DM in `GET /api/conversations`, and `/dm/:conversationId` shows
  the same generic unavailable state for non-participants, Admins, and unknown IDs.
- **Deactivation:** a deactivated participant can no longer sign in or use an existing session
  (`401`), and cannot be messaged through the DM send route (`409 member_not_active`). The active
  participant keeps full readability, retained history, and the sidebar entry (with the
  deactivated counterpart's email-free display data), and may keep posting through the
  Conversation route. Reactivation restores the same DM pair and history; DMs and Messages are
  never deleted.
- **Sidebar and summaries:** `GET /api/conversations` returns joined Channels first (unchanged
  `#general`-first then slug order), then the acting Member's existing DMs newest-activity-first
  (ties broken by counterpart Handle, then Conversation ID). Each DM entry has `kind: "dm"`,
  `channel: null`, `dm: { "counterpart": { "id", "handle", "displayName", "avatar" } }`,
  `lastActivityAt` from the newest root Message, derived `unreadCount` (root Messages after the
  Member's read position excluding own Messages and Tombstones), and derived `unreadMentionCount`
  (root Mentions after the read position plus Reply Mentions after their Thread participant read
  position). A newly created DM starts with the creator at the first Message and the recipient
  unread. A DM appears only after its first Message; opening `/dm/new` or selecting a recipient
  creates nothing. Replies in a DM Thread and edits or deletes of DM Messages do not
  change `lastActivityAt` or DM order; the root's Thread metadata updates live instead, and a
  deleted DM Message leaves a Tombstone in place.
- **Client flow:** the sidebar adds a `Direct messages` section listing existing DMs with the
  counterpart's Avatar, display name, Handle, last-activity time, unread badge, and mention-count
  badge, plus a `New message` link to `/dm/new`. `/dm/new` renders the reusable `MemberPicker` (`To`, active Members only, excluding
  the acting Member), and selecting a recipient opens an empty compose view; the first send creates
  the DM, refreshes Conversations, and navigates to `/dm/:conversationId`. `/dm/:conversationId`
  shows the counterpart Avatar/display name/Handle header and the shared `ConversationTimeline`
  (optimistic pending/sent/failed states, same-key Retry, older-Message pagination, author-only
  inline edit/delete controls and Tombstones, empty/error states, access-loss handling, sidebar
  refresh, the read-state auto-marking described under
  [Read state and unread counts](#read-state-and-unread-counts), and the inline Thread panel opened
  from a root); DMs have no Members panel, leave control, or Admin moderation controls. In a DM,
  only the two active participants can be mentioned — a non-participant Handle stays plain text —
  and composer Handle autocomplete offers only the participants (recipient and self for a new DM).
  The other participant's sidebar gains the DM live from `conversation.updated` and
  `message.created` events (their open `/dm/:conversationId` route also resolves once the event
  arrives), with the next Conversations refresh or reload authoritative if an event is missed; see
  [Realtime WebSocket events and reconnect](#realtime-websocket-events-and-reconnect).

### Attachments

A Member can attach up to 10 files per Message, each up to 25 MB, in Channels and DMs, on root
Messages and Replies. Attachment bytes live in workerd's local R2 bucket through the `FILES`
binding under `<data-dir>/r2/`; metadata lives in the Workspace DO's SQLite database. No file bytes
are stored in SQLite, and there are no public or presigned URLs. Ticket 13 adds migration **8**
(`attachments` and `attachment_cleanup`), ticket 14 adds migration **9** (`message_reactions`),
ticket 15 adds migration **10** (`conversation_read_positions` and `thread_participants`),
ticket 16 adds migration **11** (`message_mentions`), and ticket 17 adds migration **12**
(`message_mentions_user_created_idx` and mention-participant backfill), all listed under
**Migrations** in [Runtime configuration and routing](#runtime-configuration-and-routing); the
next migration number is **13**.

- **Upload (`POST /api/attachments`):** requires an active session, a same-origin `Origin`, a
  `Content-Length` header, `X-Team-Chat-Filename` (UTF-8 percent-encoded original filename via
  `encodeURIComponent`), and `Content-Type` (the file media type; omitted/blank defaults to
  `application/octet-stream`, malformed values are rejected). The request body is the raw file
  stream: the Worker checks the declared length against 25 MB before reading, then pipes the
  stream through a counting `TransformStream` into a `FixedLengthStream` into `R2.put` while
  creating pending metadata first. The whole file is never buffered in memory; a short stream
  fails the fixed-length write; an interrupted or failed upload discards the pending metadata and
  queues the object key for cleanup. Over-25-MB declared uploads return `413 attachment_too_large`;
  empty (`Content-Length: 0`) returns `400 empty_attachment`; missing/invalid length or incomplete
  streams return `400 invalid_upload`; missing, malformed, control-character, path-separator, or
  overlong filenames return `400 invalid_filename`; malformed media types return
  `400 invalid_content_type`; unauthenticated calls return `401` and missing/foreign `Origin` calls
  return `403 origin_not_allowed` checked before authentication. Arbitrary file types are accepted.
  The response is `201 { "attachment": { "id", "filename", "contentType", "byteSize" }, "expiresAt" }`;
  Attachment IDs are opaque `att_…` values and R2 object keys are separate opaque `obj_…` values, so
  neither is derived from the filename. Filenames, bodies, and bytes are never logged.
  Uploads use the existing active-session and same-origin protections and are not separately
  throttled in v1 (the spec defines rate limits only for setup, credential, and token endpoints).
- **Pending state and ownership:** an upload is a pending Attachment owned by the uploader. Pending
  Attachments are invisible to other Members, appear in no Message or realtime event, and cannot be
  downloaded (even by their uploader). They expire 24 hours after upload by default
  (`ATTACHMENT_PENDING_TTL_SECONDS`, deployment default `86400`). Claiming checks ownership first:
  unknown IDs, other Members' IDs, and malformed IDs produce one generic "unavailable" error;
  the uploader's own already-attached ID reports "already attached"; the uploader's own past-TTL
  pending ID reports "expired".
- **Claiming on send:** root, Reply, and DM sends accept an ordered `attachmentIds` list of 0–10
  unique pending IDs in the same JSON body as `body` and `clientMessageId`. All referenced
  Attachments are validated before any write and then linked to the new Message (with their 0–9
  display positions) inside the same Workspace DO transaction as the sequence assignment and
  Message insert; any claim failure commits nothing (including no DM Conversation on a DM first
  send). Concurrent sends racing for the same pending Attachment serialize in the DO: exactly one
  Message wins and the other receives the already-claimed `422`. A Message may be text-only,
  Attachment-only (`body: ""`), or both; a whitespace-only body is canonicalized to `""` when at
  least one Attachment is present, while a text-only send still rejects empty/whitespace bodies.
  Repository-level triggers enforce the 10-per-Message cap, live same-Conversation targets, and
  claim-only updates; Attachment metadata, object keys, original filenames, content types, byte
  sizes, and creation/expiry times are immutable after upload.
- **Message DTO and idempotency:** every Message read path (main timelines, Thread roots,
  Replies, DM reads, edit/delete responses, and realtime events) carries
  `attachments: [{ id, filename, contentType, byteSize }]` in display order; Tombstones always
  expose `attachments: []`. Idempotent replay compatibility covers the ordered Attachment list:
  the same author, key, target, canonical body, root, and ordered IDs returns the original Message
  with `200` and does not re-claim; reusing the key with a different body, Attachment set, or
  Attachment order is `409 client_message_id_conflict` and claims nothing. A failed send can be
  retried with the same key and IDs without duplicating the Message.
- **Edits and deletes:** edits overwrite only `body`; Attachments cannot be added, removed, or
  reordered through `PATCH` (`attachmentIds` and all other fields are rejected per-field). An
  attachment-bearing Message may be edited to an empty/whitespace body (stored as `""`); a
  text-only Message still rejects empty edits with `422 validation_failed` (`fields.body`).
  Tombstones reject edits, deletes, Replies, claims, and reactions; deletion removes Attachment
  metadata in the same transaction and queues the R2 object keys for deletion, attempts the object
  deletes immediately after commit, and retries any failed delete via the maintenance alarm.
  Deleted or pending-claimed Attachments can never be downloaded.
- **Pending expiry, cleanup, and alarms:** the Workspace DO schedules a Durable Object alarm on the
  configured maintenance cadence (`ATTACHMENT_CLEANUP_SWEEP_SECONDS`, default `60`) whenever
  pending Attachments or queued R2 cleanup work exist. Each sweep removes metadata for pending
  Attachments past `expires_at`, adds their object keys to `attachment_cleanup` in the same SQL
  transaction, deletes queued R2 objects, removes queue rows only for successful deletes, and
  reschedules itself while work remains. A failed R2 delete therefore stays queued and is retried
  on the next sweep (within one sweep interval, never waiting for the 24-hour pending TTL); the
  same pattern covers discarded failed uploads and deletion cleanup. The DO also ensures an alarm
  exists on startup for any persisted work. Sweeps never touch `attached` Attachments, so claimed
  files never expire. Integration tests exercise expiry/cleanup through the real alarm with short
  configured TTL/sweep values; the deterministic delete-retry seam
  (`deleteQueuedAttachmentObjects`) is unit-tested for failed-R2 retry semantics.
- **Download (`GET /api/attachments/:attachmentId`):** requires an active session and current
  access to the Attachment's Conversation (Channel membership or fixed DM participation; Admins
  receive no override). Pending, expired, deleted, unknown, malformed, and inaccessible
  Attachments all return the same byte-identical `404 attachment_not_found`; leaving or being
  removed from a Channel, losing DM participation, or Membership deactivation denies immediately.
  Responses stream the exact bytes from R2 with the stored media type, original filename (ASCII
  fallback plus RFC 5987 `filename*`), `Content-Length`, `X-Content-Type-Options: nosniff`,
  `Cache-Control: private, no-store`, and `Content-Security-Policy: default-src 'none'; sandbox`.
  Only PNG, JPEG, GIF, and WebP are served with `Content-Disposition: inline`; all other types —
  including SVG and HTML — are `attachment` downloads. No public URL, presigned link, R2 object
  key, uploader ID, or path is exposed. Non-GET methods return `405`.
- **Realtime:** no new event type is needed. `message.created`, `message.updated`, and
  `message.deleted` carry the canonical Message DTO including `attachments` (empty on Tombstones),
  and existing access-checked fanout means non-members and non-participant Admins never receive
  Attachment IDs or metadata; an Attachment-only Message appears in event payloads exactly as it
  does over HTTP. Reconnecting clients re-fetch history and recover Attachment metadata with the
  Message; no Attachment bytes, object keys, or URLs are ever pushed over the WebSocket.
- **Web client:** the shared Channel/DM composer and Thread Reply composer offer an `Attach files`
  picker (multiple files, arbitrary types). Files are validated client-side before upload against
  the 10-file, 25 MB, empty-file, and filename rules; each file uploads independently through
  `XMLHttpRequest` with real progress, can be retried after a failure, and can be removed (aborting
  an in-flight upload) before sending. Send is disabled while uploads are in flight or failed; an
  Attachment-only draft with no text is sendable, and optimistic Message entries retain their
  Attachment metadata so same-key Retry re-sends the same IDs. Sent Messages render error/loading
  states for inline previews of safe raster images and download cards showing filename, content
  type, and size for other files; preview failures fall back to a download card. Unsent/pending
  local entries show non-clickable cards. Thread roots, Replies, and DM Messages use the same
  rendering, and deleted Messages show neither previews nor cards.
- **Operations and health:** local R2 bytes and Workspace SQLite state live together under the same
  `/data` volume, so backups and restores must copy the whole directory; restoring only SQLite
  loses Attachment bytes and restoring only R2 loses metadata, and the pinned workerd version,
  Worker name, and R2 binding name must remain stable. `/api/health` reports the Worker, Workspace
  DO, SQLite storage, and R2 `files` checks; the `files` check is a cheap non-mutating `head` of a
  sentinel key (`_health/probe`) that is never created, so Caddy's active checks detect an
  unavailable object store without writing data. Storage policy, limits, validation, object keys,
  metadata, expiry, and the cleanup queue live in `src/shared/attachments.ts` and
  `src/worker/domain/attachments.ts`/`attachment-cleanup.ts`; only the Worker streaming routes
  (`src/worker/routes/attachments.ts`: `put`, `get`, and the DO-unreachable `delete` fallback) and
  the Workspace DO (`src/worker/workspace.ts`: maintenance `delete` and the health `head` probe)
  touch the R2 binding (see the ADR-0005 addendum). Caddy's `request_body` limit is 30 MB (25 MB
  file plus protocol headroom) and request/response headers are stripped from Caddy logs;
  application logs keep only safe request metadata (including the opaque Attachment ID in the
  download path) and a safe retry notice when R2 cleanup fails.

### Realtime WebSocket events and reconnect

Connected clients receive live Message and Conversation updates without polling. The browser opens one
authenticated WebSocket per tab to the same origin, the Workspace Durable Object fans events out
after commits, and reconnecting clients re-fetch authoritative state over HTTP; there is no event
replay log and mutations remain HTTP-only.

- **Endpoint and upgrade checks (`GET /ws`):** same-origin only, authenticated by the existing
  `team_chat_session` cookie. Non-GET methods return `405 method_not_allowed`; a non-upgrade request
  returns `426 upgrade_required`; the `Origin` must serialize exactly `APP_URL`, otherwise
  `403 origin_not_allowed` is returned before authentication; missing, malformed, expired, revoked,
  or deactivated session cookies return `401 unauthenticated`. Every rejection is the standard
  structured JSON error with `cache-control: no-store`, and no CORS headers are ever sent. The Worker
  validates before contacting the DO, forwards the authenticated upgrade to the Workspace DO (the
  same `WORKSPACE_INSTANCE_NAME` instance used for all state), and the DO re-validates Origin,
  method, and the session cookie itself before accepting, so a session revoked between the checks
  cannot upgrade and client-supplied identity headers are never trusted.
- **Hub mechanism:** the Workspace DO accepts each upgrade with `ctx.acceptWebSocket` (the
  hibernatable WebSocket API) and tags the socket with `user:<userId>` and `session:<sessionId>`;
  there is no in-memory socket registry and no new env binding; ticket 10's sockets, ticket 11's
  Threads, ticket 12's edit/delete fanout, ticket 13's Attachments, ticket 14's Reactions, ticket
  15's read state, and ticket 16's Mentions need no persistence beyond migrations 7
  (`thread_version`), 8 (`attachments` and `attachment_cleanup`), 9 (`messages.reactions_version`
  and `message_reactions`), 10 (`conversation_read_positions` and `thread_participants`), and 11
  (`message_mentions`) and 12 (`message_mentions_user_created_idx` and the mention-participant
  backfill; the next migration number is **13**). Sockets survive DO
  hibernation/eviction, and fanout and
  revocation read identity back from the tags. Client frames are ignored (server-push only; a
  malformed or injected frame cannot mutate state or echo events), mutations remain HTTP, and the
  server sends no replay of past events on connect or reconnect.
- **Event envelope:** every frame is JSON `{ "type": "<event type>", "payload": { … } }`. The
  envelope is extensible: known types are `message.created`, `message.updated`, `message.deleted`,
  `reaction.updated`, `conversation.updated`, `read-state.updated`, and `session.revoked`; ticket 17
  fills the reserved Mention counts and adds targeted Mention/participation read-state updates
  (Mention data already rides the Message payloads below).
  Ticket 13 adds no new event type: every Message payload carries the canonical Message DTO
  including `attachments` (ordered `{ id, filename, contentType, byteSize }`; `[]` on Tombstones),
  and Attachment-only Messages arrive exactly like text Messages. Ticket 16 likewise adds no new
  event type: every Message payload includes `mentions` (structured direct Mentions; `[]` on
  Tombstones), and edits carry the reconciled list on `message.updated`. Clients ignore unknown or
  malformed frames.
  Events are best-effort after commit, have no replay log, and may arrive before or after the HTTP
  response for the same mutation. Clients reconcile by Message ID, client idempotency key,
  sequence, `editedAt`/`deletedAt`, Thread `version`, Reaction `reactionsVersion`, and read-state
  `(latestSequence, readSequence)` ordering, and ignore stale, duplicate, or unknown-Conversation
  events. The strict parser validates each known payload's routing, Message/Thread consistency,
  viewer-specific Thread flag consistency (`unreadReplyCount > 0` requires participation; Replies
  are `false`/`0`), Reaction summary shape (including rejecting email-bearing or malformed reactor
  references), Mention reference list (including rejecting email-bearing/extra fields, uppercase or
  reserved Handles, duplicate references, and Tombstones carrying Mentions), and read-state
  ordering (participant states require an in-range `readSequence`; non-participants require
  `null`/`0`) and ignores malformed frames.
- **`message.created`:** emitted when a root Message or Reply is created in a Channel or DM through
  `POST /api/conversations/:conversationId/messages`, `POST /api/dm/:recipientUserId/messages`
  (including a DM's first Message), or `POST /api/conversations/:conversationId/threads/:rootMessageId/replies`.
  The payload carries the canonical Message plus top-level routing and reconciliation fields,
  including `rootThread`. For a root Message, `rootMessageId` and `rootThread` are `null` and the
  root's own `thread` metadata is on `message.thread`; for a Reply, `rootMessageId` names the root,
  `message.thread` is `null`, `message.rootMessageId` is set, and `rootThread` carries the root's
  updated Thread summary (`replyCount`, `lastReplyAt`, `lastReplyAuthor`, `version`):

  ```json
  {
    "type": "message.created",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 4,
      "clientMessageId": "…",
      "rootMessageId": null,
      "message": { "id": "msg_…", "conversationId": "cnv_…", "sequence": 4, "author": { "id": "usr_…", "handle": "ada", "displayName": "Ada", "avatar": { "initials": "AL", "color": "#0369a1" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": null, "thread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 0 }, "reactions": [], "reactionsVersion": 0, "threadParticipant": true, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null },
      "rootThread": null
    }
  }
  ```

  A Reply event has `"rootMessageId": "msg_root…"`, `"message.rootMessageId": "msg_root…"`,
  `"message.thread": null`, and a `rootThread` such as:

  ```json
  {
    "type": "message.created",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 5,
      "clientMessageId": "…",
      "rootMessageId": "msg_root…",
      "message": { "id": "msg_reply…", "conversationId": "cnv_…", "sequence": 5, "author": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": "msg_root…", "thread": null, "reactions": [], "reactionsVersion": 0, "threadParticipant": false, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null },
      "rootThread": { "replyCount": 1, "lastReplyAt": "…", "lastReplyAuthor": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "version": 1 }
    }
  }
  ```

  `message` is recomputed per receiving User inside the fanout transaction: viewer-specific
  `threadParticipant`/`unreadReplyCount` and the root/Reply fields are correct for that socket's
  Member, while `rootThread` stays the shared versioned summary. Within one DO transaction at
  fanout time the event is sent only to sockets whose session and Membership are still active and
  whose User currently has Conversation access (`checkConversationAccess`: Channel membership, or a
  fixed DM participant). The sender's own sockets receive it too so every tab reconciles;
  non-members, non-participants, Admins without access, removed Members, deactivated Members, and
  revoked sessions receive nothing (stale or unauthorized sockets are closed instead). An idempotent replay returns the original Message over
  HTTP and does not emit a second `message.created`. Reply events go to all sockets of current
  Conversation members (the same access re-check as root Messages); non-members, DM
  non-participants, and non-member Admins receive nothing. Reply events carry `rootThread`; the
  same routing pattern is reused by `message.updated` and `message.deleted`.
- **`message.updated`:** emitted when a Message is edited through `PATCH /api/messages/:messageId`
  (after the edit commits; rejected edits emit nothing). The payload mirrors `message.created`
  without the top-level `clientMessageId` (the Message still carries its own): `{ conversationId,
  sequence, rootMessageId, message, rootThread }`. `message` is the canonical edited Message with
  `editedAt` set and unchanged id, sequence, author, and Thread relation. For an edited root,
  `rootMessageId` and `rootThread` are `null` and `message.thread` carries current Thread metadata;
  for an edited Reply, `rootMessageId`/`message.rootMessageId` name the root, `message.thread` is
  `null`, and `rootThread` is the root's current summary. Fanout uses the same per-socket
  session/Membership/Conversation re-authorization as `message.created`, so only sockets of
  current Conversation members receive it; edits never change reply counts or `lastActivityAt`,
  and the strict parser rejects payloads whose routing contradicts the Message or that are not
  edited non-Tombstones. Ticket 14's `reactions` and `reactionsVersion` and ticket 15's
  `threadParticipant`/`unreadReplyCount` are viewer-specific, so edit fanout recomputes the
  canonical Message for each receiving User inside the fanout transaction (`reactedByMe` and the
  root's participation/unread fields are always correct for that socket's Member; the acting
  author's HTTP response carries their own perspective). Ticket 16 adds reconciled `mentions` to
  the edited Message in the same payload (the strict parser still rejects Tombstones and unedited
  Messages).
- **`message.deleted`:** emitted when a Message is Tombstoned through
  `DELETE /api/messages/:messageId` (after commit; already-deleted Messages return `409` and emit
  nothing). The payload has the same keys as `message.updated`: `{ conversationId, sequence,
  rootMessageId, message, rootThread }`, where `message` is the canonical content-free Tombstone
  (`body: ""`, `deletedAt` set, identity/sequence/Thread relation preserved). Deleting a Reply
  carries the root's updated `rootThread` (reply count and last-reply metadata can decrease;
  `version` increments), and deleting a root keeps its Thread with `rootThread: null` and the
  current summary on `message.thread`. Fanout goes only to sockets whose User currently has
  Conversation access — including when an Admin deletes a public-Channel Message without being a
  member (current members receive the Tombstone; the non-member Admin's own socket does not).
  Reconnect recovery relies on HTTP re-fetch; no edited or deleted event is replayed on reconnect,
  and the strict parser rejects payloads with a non-empty body, missing `deletedAt`, a Tombstone
  that still carries Attachments, Reactions, or Mentions, or inconsistent routing. A Tombstoned
  Reply event looks like:

  ```json
  {
    "type": "message.deleted",
    "payload": {
      "conversationId": "cnv_…",
      "sequence": 5,
      "rootMessageId": "msg_root…",
      "message": { "id": "msg_reply…", "conversationId": "cnv_…", "sequence": 5, "author": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }, "body": "", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": "msg_root…", "thread": null, "reactions": [], "reactionsVersion": 1, "threadParticipant": false, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": "…" },
      "rootThread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 2 }
    }
  }
  ```

  A Tombstone's content is viewer-neutral: its `body` is `""`, its `attachments` and `mentions` are
  cleared to `[]` and its `reactions` are cleared to `[]` inside the same deletion transaction, and
  `reactionsVersion` keeps the Message's last revision. A Reply Tombstone's
  `threadParticipant`/`unreadReplyCount` are always `false`/`0`; a root Tombstone keeps
  viewer-specific participation and unread Reply fields (`unreadReplyCount` may be non-zero because
  existing Replies remain readable), so deletion fanout recomputes `message` per receiving User
  (multiple tabs of one User share one payload). The strict parser rejects a `message.deleted` event
  whose Tombstone still carries Attachments, Reactions, or Mentions.
- **`reaction.updated`:** emitted after a changed Reaction add
  (`POST /api/messages/:messageId/reactions`) or own-Reaction remove
  (`DELETE /api/messages/:messageId/reactions/:emoji`) commits. The payload is
  `{ conversationId, messageId, sequence, rootMessageId, message }`: `message` is the canonical
  Message (root or Reply) with the receiving Member's updated Reaction summary, and the top-level
  routing fields mirror it so main timelines and Thread panels can find the Message without
  guessing. Because `reactedByMe` is viewer-specific, fanout builds one payload per receiving User
  inside the re-authorized fanout transaction (all tabs of one User share it); non-members,
  DM non-participants, Admins without access, removed/deactivated Members, and revoked sessions
  receive nothing. The Message is re-read after commit: if it no longer exists or has become a
  Tombstone, nothing is sent, so a stale Reaction can never resurrect Reactions on a deleted
  Message. Idempotent add/remove no-ops emit no event; there is no replay log; a delete emits only
  `message.deleted`; a `reaction.updated` Message is always live (non-Tombstone). Reactions never
  change a Message's sequence, content, author, Thread metadata, `mentions`, or `lastActivityAt`. A Reply
  Reaction event carries `rootMessageId`/`message.rootMessageId` naming the root and
  `message.thread: null`; main timelines ignore it (Replies stay in the Thread panel) while the
  open Thread panel updates the matching Reply. Example:

  ```json
  {
    "type": "reaction.updated",
    "payload": {
      "conversationId": "cnv_…",
      "messageId": "msg_…",
      "sequence": 4,
      "rootMessageId": null,
      "message": { "id": "msg_…", "conversationId": "cnv_…", "sequence": 4, "author": { "id": "usr_…", "handle": "ada", "displayName": "Ada", "avatar": { "initials": "AL", "color": "#0369a1" } }, "body": "…", "attachments": [], "mentions": [], "clientMessageId": "…", "rootMessageId": null, "thread": { "replyCount": 0, "lastReplyAt": null, "lastReplyAuthor": null, "version": 0 }, "reactions": [{ "emoji": "😀", "count": 1, "reactors": [{ "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0f766e" } }], "reactedByMe": false }], "reactionsVersion": 1, "threadParticipant": true, "unreadReplyCount": 0, "createdAt": "…", "editedAt": null, "deletedAt": null }
    }
  }
  ```

  The strict parser requires the routing fields to agree with `message` and rejects Tombstones,
  malformed or non-emoji Reaction groups, mismatched counts, duplicate reactors/groups,
  email-bearing reactor references, and malformed Mention lists.
- **`read-state.updated`:** sent **only** to the affected User's own connections (every tab of that
  Member; never another User's sockets) when their derived read state changes or their explicit read
  request succeeds. Emitted cases:
  - an explicit `POST /api/conversations/:conversationId/read` delivers the requesting Member's
    updated Conversation read state to all of their tabs (including safe no-op older submissions);
    an explicit Thread read delivers the updated Thread read state for a participant (a
    non-participant no-op emits nothing); when that Thread read also clears Reply Mention unread
    from the Conversation's derived `unreadMentionCount`, the same frame carries both states;
  - creating a root Message delivers each other current Conversation member's updated Conversation
    read state (new frontier, unread count, and Mention count), excluding the author (the author is
    included only when a self-Mention changes their own count); deleting a root delivers the
    updated state to other current members and targeted Thread states to Members whose Mentions
    were removed;
  - creating a Reply delivers each other current Thread participant's updated Thread read state
    (new Thread frontier, unread Reply count, and Reply Mention count), excluding the author; when
    the Reply mentions Members, those Members also receive their updated Conversation read state
    (and newly mention-created participants are included as Thread participants); deleting a Reply
    delivers the updated state to other participants plus removed-Mention targets (including a
    non-participant state when participation was released) and targeted Conversation Mention counts
    to the Members whose Mentions were removed;
  - editing a Message whose Mentions changed delivers targeted Conversation and Thread read states
    only to the Members whose Mentions were added or removed (including non-participants when a
    mention-only participant was released); posts that do not change Mentions emit only their
    Message event. Non-members, removed Members, excluded authors, and revoked/deactivated sockets
    receive nothing (stale or unauthorized sockets are closed), and no event exposes another
    Member's mention counts.

  The payload is `{ "conversationId", "conversationReadState": ConversationReadState | null,
  "threadReadState": ThreadReadState | null }` with at least one state non-null.
  `ConversationReadState` is `{ "conversationId", "readSequence", "latestSequence", "unreadCount",
  "unreadMentionCount" }`. `ThreadReadState` is `{ "conversationId", "rootMessageId", "participant",
  "readSequence", "latestSequence", "unreadReplyCount", "unreadMentionCount" }`; participants have a
  numeric `readSequence` capped at `latestSequence`, while non-participants have
  `readSequence: null` and `unreadReplyCount: 0`; Mention counts are derived from Mention rows and
  read positions (`unreadMentionCount` is `0` for non-participant Thread states). The
  payload carries no Message bodies or emails, so it is safe for multi-tab sync and sidebar/root
  indicator updates. Events are best-effort after commit with no replay log; clients order them by
  `(latestSequence, readSequence)` and ignore stale or duplicate states; a non-participant Thread
  state at a frontier not older than the known one clears a released mention-created participant's
  root indicator. Example of a Conversation
  read state:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": { "conversationId": "cnv_…", "readSequence": 3, "latestSequence": 5, "unreadCount": 2, "unreadMentionCount": 0 }, "threadReadState": null } }
  ```

  and a Thread unread state:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": null, "threadReadState": { "conversationId": "cnv_…", "rootMessageId": "msg_root…", "participant": true, "readSequence": 4, "latestSequence": 5, "unreadReplyCount": 1, "unreadMentionCount": 0 } } }
  ```

  and a combined Thread + Conversation state emitted when reading a Thread clears Reply Mention
  unread from the Conversation's derived count:

  ```json
  { "type": "read-state.updated", "payload": { "conversationId": "cnv_…", "conversationReadState": { "conversationId": "cnv_…", "readSequence": 2, "latestSequence": 5, "unreadCount": 1, "unreadMentionCount": 1 }, "threadReadState": { "conversationId": "cnv_…", "rootMessageId": "msg_root…", "participant": true, "readSequence": 5, "latestSequence": 5, "unreadReplyCount": 0, "unreadMentionCount": 0 } } }
  ```

- **`conversation.updated`:** carries each affected Member's own `ConversationSummary` (the same
  shape returned by `GET /api/conversations`, including per-participant `dm.counterpart`,
  `lastActivityAt`, and derived `unreadCount`/`unreadMentionCount`; a newly created DM's recipient
  carries `unreadCount: 1`) with an explicit removal indication:

  ```json
  { "type": "conversation.updated", "payload": { "conversationId": "cnv_…", "conversation": { "id": "cnv_…", "kind": "dm", "channel": null, "dm": { "counterpart": { "id": "usr_…", "handle": "bob", "displayName": "Bob", "avatar": { "initials": "BO", "color": "#0369a1" } } }, "lastActivityAt": "…", "unreadCount": 0, "unreadMentionCount": 0 }, "removed": false } }
  ```

  A removal (`"conversation": null, "removed": true`) lets the Member drop the Conversation. Events
  go to all sockets of the affected active Member(s) only: both DM participants on DM creation
  (each receives their own counterpart summary), the creator's tabs on Channel creation, and the
  joining/leaving/added/removed Member on each Channel membership change. Idempotent joins, leaves,
  adds, and removes that change nothing emit nothing; unaffected Members receive no event, and
  Channel creation is not broadcast as a global directory change. No emails appear in any event,
  and Message bodies or event frames are never written to logs.
- **Session and access revocation:** every socket is closed when its session is no longer valid:
  logout closes the current session's sockets; password change closes the User's other sessions'
  sockets while retaining the changing session; password reset and Membership deactivation close all
  of the User's sockets; signing in while presenting an existing session cookie rotates that session
  out and closes its sockets; accepting an invite while presenting an existing session cookie
  rotates that session out and closes its sockets too (a presented cookie that matches no active
  session revokes nothing and closes nothing). Deactivation and revocation also block reconnection
  because the next upgrade is `401` and the deactivated Member cannot sign in. Before closing, the
  server sends a best-effort `session.revoked` notice
  `{ "type": "session.revoked", "payload": { "reason": "session_revoked" | "membership_deactivated" } }`
  (no identity or secret material) so the UI can re-check auth and return to sign-in
  immediately. The close frame also carries an application close code and reason:
  - `4001 session_revoked` — logout, other-session password change, password reset, sign-in or
    invite-acceptance rotation, or a stale socket whose session is no longer active.
  - `4002 membership_deactivated` — Membership deactivation or a stale socket whose Membership is
    inactive.

  Fanout re-checks session and Membership state before every delivery, so a revoked or deactivated
  socket stops receiving events even before the close teardown completes. workerd's hibernatable
  WebSocket runtime may complete the server-initiated TCP close asynchronously (the close frame and
  `session.revoked` notice are immediate); clients treat the notice, close code, and the `401` from
  any auth re-check as authoritative, and the server immediately excludes those sockets from fanout.
- **Web client connection and reconnect:** `RealtimeProvider` in `src/web/realtime.tsx` is mounted
  with the authenticated shell and opens exactly one WebSocket per tab to `ws://` or `wss://` on the
  current origin (`/ws`), so it works through the Vite dev proxy, against workerd in tests, and
  through Caddy in production without configuration. It closes cleanly on sign-out and unmount. A
  dropped connection or failed handshake retries with bounded exponential backoff and ±25% jitter
  (500 ms base, 10 s cap, attempt counter reset on open, 10 s handshake timeout), and a subtle
  `Reconnecting…` status appears in the shell header while retrying. A revocation close or
  `session.revoked` notice immediately re-checks `GET /api/auth/me`: a revoked or deactivated session
  returns the tab to `/signin`, while a transient failure keeps retrying. On every successful
  reconnect the provider re-fetches auth state (which also rolls the 30-day session cookie), updates
  the session, and increments `reconnectCount`; the shell then re-fetches Conversation summaries
  (restoring authoritative unread badges) and the active timeline re-fetches its newest root page
  (rebuilding viewer root indicators), and an open Thread panel re-fetches its newest Thread page
  (root + newest Replies + `threadState`); read positions are server-side, so they survive
  reconnects, tab closes, and restarts, and missed `read-state.updated` events are reconciled by
  these fetches rather than replayed. A mounted Mentions view also subscribes to the same signal
  and re-fetches its newest page on reconnect (and on Mention-affecting Message events).
- **Live UI integration:** the shell applies `conversation.updated` directly to the sidebar
  (add/replace/reorder/remove using the per-User summary and the same ordering as
  `GET /api/conversations`), updates `lastActivityAt` and DM ordering from `message.created`, and
  falls back to `refreshConversations` when the sidebar is not yet loaded or an event names an
  unknown Conversation; events that arrive while a sidebar fetch is in flight are replayed on top
  of the fetched result, and a latest-request guard keeps older fetches from overwriting newer
  state. `ConversationTimeline` subscribes for the active Conversation: a matching
  root `message.created` reconciles with optimistic pending/failed entries and fetched pages by
  Message ID and client idempotency key (never duplicating an HTTP response plus WS event);
  `message.updated` and `message.deleted` reconcile edited roots and root Tombstones in place
  (content is merged conservatively: Tombstones are terminal and older edits never overwrite newer
  ones, while stale fetches cannot resurrect a deleted Message). A Reply `message.created`,
  `message.updated`, or `message.deleted` updates the matching root's `thread` metadata by
  `version` from `rootThread` (never adding a Reply to the main timeline; deleting a Reply can
  lower the read count), a detected Conversation sequence gap or reconnect re-fetches the newest
  root page, and a `conversation.updated` removal reports access loss so Channel views move to
  their join affordance or generic denied state. Because Replies
  consume the shared Conversation sequence, root sequences are not contiguous; gap detection uses
  the observed Conversation frontier (`latestSequence` from the newest page plus every observed
  event, roots and Replies alike) instead of `newestRoot + 1`. A detected gap resyncs the loaded
  window to the newest page so no hole is displayed while optimistic entries survive; a stale
  partial page older than newer live entries asks for a follow-up newest-page fetch.
  `ThreadPanel` subscribes to the same stream for its root's Replies: matching Reply events
  reconcile by Message ID and client idempotency key (optimistic replies included); Reply edits
  update body/`editedAt` in place, Reply Tombstones remain as content-free placeholders, and
  `rootThread` updates the panel header, last-reply metadata, and the main timeline's root
  metadata by version. Root edits and root Tombstones update the panel's root (and close the
  Reply composer when the root is deleted); a reconnect or sequence gap re-fetches the newest
  Thread page. Root metadata learned by the panel is version-merged into the main timeline
  (including roots loaded after the event), and root content changes made in the panel are
  reported back immediately. Optimistic sends, same-key Retry, pagination, loading/empty/error
  states, and scroll behavior are preserved. Ticket 14 adds Reaction handling to both
  subscriptions: a `reaction.updated` event for a loaded root reconciles the viewer-specific
  summary in place by `reactionsVersion` (never entering the main timeline as a new Message);
  Reply Reaction events update the open Thread panel's matching Reply and report root changes back
  to the main timeline; Reaction events for a root or Reply newer than the observed frontier
  trigger a re-fetch, and the same Conversation-frontier gap rules apply; a `409 message_deleted`
  response to a Reaction re-fetches so the Tombstone replaces the Message and its controls vanish.
  Reaction summaries are merged independently of content and Thread metadata (higher
  `reactionsVersion` wins; incoming wins ties), so stale fetches and late events never regress a
  newer summary, and a Tombstone is terminal with `reactions: []`. Ticket 15 adds read-state
  handling to both subscriptions and the shell: the sidebar shows per-Conversation unread badges
  from `GET /api/conversations` and applies `read-state.updated` / read responses to
  `unreadCount`/`unreadMentionCount` immediately (driving per-Conversation unread and mention-count
  badges plus the Mentions navigation total); when a Conversation is open and the page is visible, a visibility-gated, debounced,
  monotonic read marker advances the Conversation read position to the newest loaded root Message
  (explicit `sequence`, safe no-op when already read, retry on the next trigger after failure), and
  on load, live Messages while visible, `focus`, or visibility return; a `read-state.updated` event
  for a new root or root Tombstone updates the badge live for other tabs and non-open views. Root
  Messages in the main timeline render a `1 unread reply`/`N unread replies` indicator for Thread
  participants only, driven by the viewer-specific fields and a small read-state overlay merged by
  `(latestSequence, readSequence)` (so `ThreadSummary` stays shared and version-ordered); opening a
  Thread while visible marks its Replies read, clears the indicator in every tab, and keeps new
  Replies read as they arrive while the panel is visible. Hidden tabs and non-open views never mark
  read. Optimistic sends, pagination, Thread panel state, Attachments, Reactions, edits, deletes,
  and reconnect behaviour are preserved. Multiple tabs share the session, stay consistent through
  events and re-fetching (including read-state updates from another tab), and return to sign-in
  together when one tab signs out or the Membership is deactivated. Ticket 17 adds live Mentions
  handling: the shell renders per-Conversation mention counts and the Mentions navigation total
  from the same sidebar summaries; `MentionsPage` reloads its newest page on Mention-affecting
  `message.created`/`message.updated`/`message.deleted` events, Reaction updates for loaded
  Mentions, access-loss events, and reconnect; applies `read-state.updated` (including combined
  Thread + Conversation frames) to loaded items monotonically (unread → read only); and
  `?thread=<rootMessageId>` deep links open the Thread panel from client navigation or fresh
  loads. `applyThreadReadStateToViewerStates` also accepts an authoritative non-participant Thread
  state at a frontier not older than the known one, clearing a released mention-created
  participant's root indicator live while a later re-Mention restores participation.

### Password-reset links and flow

Admins generate password-reset links for active Members and deliver them out of band; there is no
email, SMTP, or self-service signup.

- **Creating a reset link:** `POST /api/admin/members/:userId/password-resets` (Admin plus
  same-origin `Origin`, sharing the per-Admin member-mutation throttle) creates a single-use link
  that expires after 7 days for an active Member. The response is `201 { "reset": { … }, "resetUrl":
  "<APP_URL>/reset#rst_<token>" }`: the raw 256-bit `rst_…` token appears only in that URL fragment
  and is never stored, listed, or logged; only its SHA-256 hash is kept. Creating a new link revokes
  any older pending link for the same Member, so at most one pending link exists; deactivating the
  Member also revokes a pending link. Deactivated Members cannot receive a link
  (`409 member_deactivated`), unknown Members are `404 member_not_found`. `GET /api/admin/members`
  exposes only reset metadata (never raw tokens, hashes, or URLs), with status derived from
  timestamps: `used` > `revoked` > `expired` > `pending`.
- **Inspecting a link:** `POST /api/password-resets/inspect` accepts `{ "token": "rst_…" }` only in
  the JSON body. A valid pending link for an active Member returns `200 { "valid": true, "email",
  "workspaceName", "expiresAt" }`; unknown, malformed, used, revoked, expired, deactivated-Member,
  and pre-setup tokens all return one byte-identical generic
  `404 { "error": { "code": "password_reset_unavailable", "message": "This password reset link is
  invalid or has expired." } }` with no email or Workspace. A token in a query string is ignored,
  `GET` returns `405`, and inspection starts no session.
- **Accepting a link:** `POST /api/password-resets/accept` accepts `token` and `password`; supplying
  `email`, `handle`, or `displayName` is rejected with `422 validation_failed` per-field errors
  because a reset only changes the password. The route follows Origin → parse/validate → throttle →
  KDF → DO transaction: the DO consumes the acceptance attempt and checks the pending link and
  active Membership before PBKDF2 work; the final transaction re-checks everything atomically,
  installs a new salted PBKDF2 hash, consumes the link, revokes all of the User's sessions, and
  clears the acceptance window. It returns `200 { "passwordReset": true }` and starts no session;
  the old password stops working, the new one signs in, and replaying the link fails generically.
  Concurrent acceptances resolve to exactly one winner. If the accepting browser still held a
  session cookie belonging to the reset User, the response clears it; another signed-in visitor's
  cookie and session are untouched.
- **Status and expiry:** status is derived from timestamps with pure helpers in
  `src/worker/auth/password-reset.ts` (`computePasswordResetExpiry`,
  `isPasswordResetExpired`, `derivePasswordResetStatus`, `isPasswordResetPending`) using the same
  7-day TTL and precedence as invites. Expiry boundaries are unit-tested with injected time;
  production has no test-only clock. Integration tests cover created `expiresAt = createdAt + 7
  days`, single-use, superseding/revocation, deactivation revocation, forged and used links, and
  all-session revocation.
- **Client flow:** `/reset` reads the raw token from `window.location.hash`, clears the fragment from
  the address bar, inspects the link, and shows the bound email and Workspace name before collecting
  the new password with inline validation. Forged, used, revoked, expired, and missing links all
  show one generic “Reset link unavailable” state with no email or Workspace. On success the User is
  sent to `/signin` with a notice to sign in with the new password; `/reset` is allowed both before
  sign-in and for an already-signed-in visitor (all of that User's sessions are revoked). The Members
  screen generates and copies one-time reset links through the MemberPicker and displays each
  Member's latest link status (Pending/Used/Revoked/Expired with its timing).

## Security parameters and behavior

- **Password hashing:** PBKDF2-HMAC-SHA-256 via Web Crypto, **600,000 iterations** (OWASP 2023
  recommendation), a 16-byte random salt per password, and a 32-byte derived key, stored as
  `pbkdf2-sha256$600000$<salt base64url>$<hash base64url>`. Verification reads the stored parameters
  and compares in constant time, so parameters can be raised later without a schema change. Raw
  passwords are never logged, returned, or passed to the Durable Object; only the encoded hash is.
  Sign-in performs the same PBKDF2 work against a dummy derivation when the email has no User, so
  unknown emails and wrong passwords take comparable time (no account-enumeration timing shortcut).
- **Tokens and IDs:** setup, session, invite, and password-reset tokens are 256-bit random values
  (`setup_…`, `sess_…`, `inv_…`, `rst_…` base64url); entity IDs are 96-bit random values with
  prefixes (`wsp_`, `usr_`, `ses_`, `cnv_`, `inv_`, `pwr_`). Only SHA-256 hashes of setup, session,
  invite, and reset tokens are stored; setup-token hashes are compared in constant time, and invite
  and reset tokens are looked up by their unique stored hash. Raw invite and reset tokens exist only
  in their one-time creation response's URL fragment and are never returned by listing, stored, or
  logged.
- **Session cookie:** `team_chat_session`; `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`
  (30 days), plus `Secure` when `ENVIRONMENT=production`, when `APP_URL` is `https`, or when
  `SESSION_COOKIE_SECURE=true`; `SESSION_COOKIE_SECURE=false` overrides it for local HTTP
  production-like setups. Sessions are server-side records with `created_at`, `last_used_at`,
  `expires_at`, and `revoked_at`. Every authenticated request (any protected HTTP route or a `/ws`
  upgrade) rolls server-side `last_used_at`/`expires_at` 30 days forward. The `Secure` cookie
  itself is refreshed/re-issued only by the responses that establish or confirm a session: setup
  completion, sign-in, invite acceptance, password change, and `GET`/`PATCH /api/auth/me`; the SPA
  calls `GET /api/auth/me` on load and on realtime reconnect, so an active browser session keeps a
  fresh 30-day cookie without re-issuing it on every API response. Logout clears the cookie, and
  sign-in/invite acceptance replace it with the new session token. Expired, revoked, unknown, or
  deactivated-Membership sessions receive `401 unauthenticated`. The raw session token is accepted
  only from the cookie, never from an `Authorization` header.
- **Sign-in and sign-out:** `POST /api/auth/login` verifies email and password for an active
  Membership and creates a **fresh** server-side session, rotated out of any session cookie
  presented on the sign-in request. Wrong passwords, unknown emails, and deactivated Memberships all
  return the same generic `401 invalid_credentials` with no cookie; the dummy PBKDF2 derivation
  keeps unknown-email timing comparable. `POST /api/auth/logout` revokes the current session,
  returns `{ "loggedOut": true }`, and clears the cookie; the old token fails every later request.
  Accepting an invite while presenting an existing session cookie rotates that session out the same
  way, closes its WebSockets, and issues the new Member's fresh session cookie.
- **Profile and password change:** `PATCH /api/auth/me` changes the display name only; Handle and
  email are immutable and rejected if supplied. `POST /api/auth/me/password` verifies the current
  password, installs a new salted hash, revokes all of that User's other sessions immediately, and
  retains the current session. The same `revokeSessionsForUser` domain helper revokes every session
  on password-reset acceptance and Membership deactivation. Session revocation never changes the
  User's Messages or identity.
- **Member administration and Workspace:** Admin-only member endpoints re-check Admin authority in
  both the Worker and the Workspace DO transaction. `PATCH /api/admin/members/:userId` accepts only
  `role` and/or `status`; attempts to change `email`, `handle`, `displayName`, or `password` are
  rejected with per-field `422` errors. The last-active-Admin count is checked inside the update
  transaction. Deactivation sets the Membership status to `deactivated`, revokes every session for
  the User and every pending reset link in the same transaction, and never deletes or rewrites the
  User, Messages, or attribution; handle and email stay reserved forever. Reactivation sets the
  status to `active` and ensures `#general` membership. `PATCH /api/workspace` renames only the
  singleton Workspace name; its ID and creation time are fixed. Both endpoints require an active
  Admin and a same-origin `Origin`, and both are throttled per Admin.
- **Channel access and membership:** Channel membership is the access boundary for Channel data.
  Every Channel endpoint authenticates the session in the Worker and re-checks the acting
  Membership status and Channel membership inside the Workspace DO transaction. `#general`
  membership is automatic and cannot be changed through join/leave/add/remove; the
  `channel_members` trigger also forbids deleting `#general` membership at the storage layer.
  Private Channels never appear in the public directory or in non-members' Conversations, and every
  non-member request against a private Channel (join, leave, member list, member add/remove,
  Message reads, and Message sends) returns the same `404 channel_not_found` as an unknown Channel
  id. Admins have no
  override: they can join public Channels as ordinary Members, must be members to read or manage a
  private Channel, and lose access immediately when removed. Channel member lists are
  active-Member-only and use the email-free picker shape. Channel creation, join/leave, and member
  add/remove require a same-origin `Origin`; Channel endpoints are not throttled in v1 (the spec
  defines no Channel rate limits). Deactivated Members receive `401` on Channel endpoints, and
  their retained `channel_members` rows restore access on reactivation.
- **Message access, validation, and idempotency:** Message reads and sends re-check active
  Membership and Conversation access inside the Workspace DO transaction via
  `src/worker/domain/conversation-access.ts`; public non-members receive
  `403 channel_member_required` and private/unknown Conversations and DMs to non-participants
  receive byte-identical `404 channel_not_found`. Message bodies are validated as text of at most
  10,000 Unicode code points; empty/whitespace-only bodies require at least one claimed Attachment,
  and an unsupported `rootMessageId` field is rejected before any write. Sends require a
  same-origin `Origin`, a 1–128 character `clientMessageId`, and 0–10 unique pending Attachment IDs
  owned by the sender. The DO transaction validates and claims Attachments, assigns the next
  sequence, and inserts the Message atomically; `(author_id, client_message_id)` uniqueness turns
  matching retries (including the ordered Attachment list) into `200` replays without consuming a
  sequence and incompatible key reuse into `409 client_message_id_conflict`. Message bodies,
  Attachment filenames/bytes, and client keys never appear in errors or logs, and
  removing/leaving/deactivating an author never deletes their Messages. Attachment download access
  re-checks current Conversation membership in the same way, returns one generic `404
  attachment_not_found` for every unavailable case, and is revoked immediately by leaving,
  removal, deactivation, or Message deletion (see [Attachments](#attachments)).
- **Message edit, delete, and moderation:** `PATCH /api/messages/:messageId` requires the acting
  Member to be the Message author *and* to still have Conversation access; non-authors — including
  Admins, even in public Channels — receive `403 not_message_author` (or the Conversation access
  outcome when they cannot access the Conversation). `DELETE /api/messages/:messageId` allows the
  author with current Conversation access, or an active Admin for any Message in a public Channel
  (whether or not the Admin joined it). Admins get no private-Channel or DM override: in those
  Conversations only the author may delete, even when the Admin is a member or DM participant;
  non-member Admins receive the byte-identical `404 channel_not_found`, and participation never
  grants edit access to another author's Message. Both routes require a same-origin `Origin`,
  re-check authorization and Tombstone state inside one Workspace DO transaction, validate edit
  bodies with the same non-empty/10,000-code-point rule as sends, keep no revision history, and
  write no body values to logs or errors. A Tombstone rejects edits, deletes, and new Replies with
  `409 message_deleted`; every rejected attempt leaves state, sequences, and events untouched.
- **Thread access and root validation:** `GET`/`POST` Thread routes re-check the same Conversation
  access inside the DO transaction via `src/worker/domain/conversation-access.ts`, so public
  non-members get `403 channel_member_required`, unknown/private/DM non-participant resources get
  byte-identical `404 channel_not_found`, Admins get no override, and deactivated Members receive
  `401`. The Thread root is validated as an existing root Message (`root_message_id IS NULL`) in the
  addressed Conversation; an unknown root, a Reply ID, and a root from another Conversation all
  return the same `404 thread_not_found`. Reply input uses the root Message body/client-key rules
  (with a body `rootMessageId` rejected), and key reuse across body, root, or Conversation is
  `409 client_message_id_conflict`. Reply bodies and client keys never appear in errors or logs.
- **DM creation and access:** DMs are fixed two-participant Conversations created only with their
  first Message. `POST /api/dm/:recipientUserId/messages` re-checks active Membership and the
  recipient's active status inside the Workspace DO transaction, rejects self-DMs, group-DM
  fields, and unknown or deactivated recipients, and creates the unique participant pair plus the
  sequence-1 first Message atomically; concurrent first Messages between the same two Members
  resolve to one DM. Reusing a client key for another Conversation, body, or target is a conflict
  before any DM is created. DM reads and sends through the Conversation endpoints use the same
  access check: only the two participants may read or post, non-participants including Admins
  receive the byte-identical `404 channel_not_found` response as an unknown Conversation, and no
  email, Message body, or client key appears in DM responses, errors, or logs. Deactivation revokes
  sessions and blocks sign-in and posting (`401`) while the other participant keeps history,
  readability, and the sidebar entry; reactivation restores the same pair.
- **Password resets:** reset links are bound to one User, single-use, and expire after 7 days; only
  the SHA-256 hash of the raw `rst_…` token is stored. Creating a new link revokes any older pending
  link for that Member, and deactivating a Member revokes pending links. Inspection and acceptance
  take the token only in POST bodies, return one generic failure for every unavailable state, and
  reveal no email or Workspace. Acceptance validates the password policy (12–256 characters),
  rejects identity fields, installs a new salted PBKDF2 hash, consumes the link, and revokes every
  session for the User in the same transaction; it starts no session, so the User signs in with the
  new password. A stale cookie belonging to the reset User is cleared; other Users' sessions are
  unaffected. There is no self-signup, email, or SMTP path.
- **Email visibility and pickers:** `GET /api/members` returns active Members only with `id`,
  `handle`, `displayName`, and derived `avatar`; emails are never selected for it. Channel member
  lists use the same email-free entry shape, and Channel responses never include emails. The Admin
  member list (`GET /api/admin/members`) is the only email-bearing member surface and is served only
  to active Admins; every non-Admin receives `403 forbidden` before member data is read. The Member
  picker is a scoped selection control, not a browsable directory or rich profile. DM Conversation
  summaries carry only the counterpart's email-free picker-shaped display data (`id`, `handle`,
  `displayName`, `avatar`).
- **CSRF / cross-origin:** every state-changing endpoint (setup, sign-in, sign-out, profile update,
  password change, invite inspection/acceptance, Admin invite create/revoke, password-reset
  inspection/acceptance, Admin member reset-link creation, member updates, and Workspace rename)
  requires an `Origin` header exactly matching the `APP_URL` origin; Channel creation, join/leave,
  member add/remove, Message sends, and DM sends do too. Missing, `null`, malformed, or cross-origin values
  are rejected
  with `403 origin_not_allowed` before any authentication, throttling, or state change. No CORS is
  enabled and `Host` is never trusted.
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
- **Password-reset throttling:** fixed-window attempts stored in SQLite. Inspection and acceptance
  use deployment-wide buckets configured by `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX`/
  `PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS` and `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX`/
  `PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` (both default `10` per `900` seconds).
  Rejected origins and validation errors consume no attempts; unavailable tokens consume attempts;
  a valid inspection and a successful acceptance clear the relevant window, while rate-limited
  attempts never invalidate the link. Denied attempts return `429 rate_limited` with `Retry-After`.
- **Admin member and Workspace throttling:** member role/status updates and reset-link creation
  share a per-Admin bucket (`admin_member:<userId>`) configured by `ADMIN_MEMBER_RATE_LIMIT_MAX`/
  `ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS` (default `10` per `900` seconds); rejected origins and
  validation errors consume no attempts, failed mutations (not found, last-Admin guard, deactivated
  target) consume attempts, and a successful mutation clears that Admin's window. Workspace renames
  use a separate per-Admin bucket (`admin_workspace:<userId>`) configured by
  `ADMIN_WORKSPACE_RATE_LIMIT_MAX`/`ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS` (default `10` per
  `900` seconds); every accepted rename counts against the window and the window is not cleared on
  success, so rapid repeated renames are bounded.
- **Request bounds:** JSON API bodies are capped at 16 KiB (`413 payload_too_large`), except
  Message sends (including DM sends), which accept up to 128 KiB so a fully escaped 10,000-code-point body can be
  parsed and validated; larger payloads are `413 payload_too_large` and overlong bodies are `422`.
  Moderately oversized declared JSON bodies (up to a 1 MiB drain cap) are read and discarded before
  the `413` is returned so a well-behaved client sees the structured error instead of a reset
  connection; much larger declared bodies are rejected without reading.
- **Secrets in responses:** responses never include password hashes, token hashes, raw setup or
  session tokens (except the one-time startup setup log), or another User's email. The sole raw
  invite token is the one-time `inviteUrl` fragment returned by `POST /api/admin/invites`; Admin
  invite lists and all other responses never include raw invite tokens, hashes, or links. The sole
  raw reset token is the one-time `resetUrl` fragment returned by
  `POST /api/admin/members/:userId/password-resets`; the Admin member list exposes only reset
  metadata and derived status, never raw tokens, hashes, or URLs. `/api/auth/me` returns the
  caller's own email only; `/api/members` never includes emails; only the Admin member list carries
  other Members' emails. Sign-in failures never reveal whether the email exists, whether the
  password matched a stored hash, or whether a Membership is deactivated; unavailable invites and
  reset links each share one generic failure that leaks no bound email or Workspace, and acceptance
  attempts that supply an email or Handle are rejected without revealing whether they exist.
  Channel member lists and Conversations never include emails, and non-members of private Channels
  receive the same `404 channel_not_found` response as an unknown Channel id; DMs to non-participants
  (including Admins) return that same response as an unknown Conversation. Message author
  references are email-free (`id`, `handle`, `displayName`, `avatar`), and Message list/send
  responses never contain emails.
- **Avatars:** derived deterministically from Handle (color palette) and display name (initials);
  no image is uploaded or stored. Avatars appear on sessions, the Admin member list, Member picker
  results, Message authors, and the user chip.
- **Logs:** application logs are JSON lines on stdout with `ts`, `level`, `event`, `msg`, and
  allowlisted context. Passwords, session tokens, request bodies, and raw error messages are never
  logged; sign-in, sign-out, profile, password-change, invite, Admin invite, password-reset,
  Admin member, Workspace, Channel, DM, and Message requests appear only as safe request events
  (method, pathname, status, duration) without emails, passwords, tokens, hashes, Message bodies,
  or client idempotency keys. Channel, DM, and Message API paths include only opaque Conversation/User
  IDs, DM send paths include only opaque recipient User IDs, and request payloads are never logged;
  the SPA Channel routes use immutable slugs, which are not secrets from members, and DM routes
  use opaque Conversation IDs. Raw invite and reset
  tokens are carried in URL fragments and POST bodies, never in paths or query strings, so they
  never reach the logger or Caddy access-log URIs. Reset creation/acceptance paths include only
  opaque User and Member IDs, never tokens or emails. WebSocket requests log only safe
  request-completion events: upgrades as `GET /ws` status `101`, rejections as `401`/`403`/`426`;
  event frames, Message bodies, `session.revoked` reasons, cookies, tokens, and emails never appear
  in logs. The setup token is logged only while setup is
  required, and `workspace setup completed` logs IDs only. Workerd's own runtime logs stay plain
  text on stderr.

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
hardening, logging, health checks, and operations, including authenticated realtime WebSocket
verification through Caddy, and the full backup, restore, and upgrade runbooks.

## Backups, restore, and upgrades

Backups are host-side and **quiesced**: `scripts/backup.mjs` gracefully stops the Compose `workerd`
service (`SIGTERM`, 30s grace), copies the entire `/data` directory (Workspace SQLite and local R2
Attachment bytes together), captures deployment configuration and pinned image metadata, restarts
workerd in every path, and prunes snapshots to **7 nightly + 4 weekly**. There is no hot copy,
filesystem snapshot, or built-in remote backup service. Caddy certificate volumes are reissuable
and excluded from snapshots. The expected maintenance window is the stop + copy + restart time
(typically well under a few seconds for a small deployment); schedule backups off-hours (default
03:00 host time).

The operations scripts are plain Node.js ESM using only Node built-ins plus `docker`/`docker
compose`; they require Node.js 26 LTS and host Docker access on the operations host, but no
`pnpm install`:

```sh
sudo TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat node scripts/backup.mjs   # quiesced backup
sudo env TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat node scripts/restore.mjs --list
sudo env TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat \
  TEAM_CHAT_HEALTH_URL=https://chat.example.com/api/health \
  node scripts/restore.mjs --snapshot nightly-2026-12-13                  # restore + verify
```

- **Destination:** `TEAM_CHAT_BACKUP_DIR` (default `/var/backups/team-chat`) must be separate from
  the live `/data` volume; the script refuses a destination inside or containing it, creates the
  directory `0700`, and stores snapshots as
  `<backup-dir>/nightly/nightly-YYYY-MM-DD/` and `<backup-dir>/weekly/weekly-YYYY-Www/`, each with
  `manifest.json` (data/config SHA-256 hashes, Worker layout, image IDs/workerd and Caddy versions,
  excluded Caddy volumes), `data/`, and `config/`.
- **Promotion and retention:** a nightly whose backup date is the promotion weekday (Sunday by
  default, `TEAM_CHAT_WEEKLY_PROMOTION_WEEKDAY`) is also promoted to an independent weekly snapshot
  for that ISO week (hard-linked when supported). Retention keeps the newest 7 nightly and 4
  weekly snapshots and never prunes when a backup fails; unrecognized/invalid snapshot directories
  are warned about and never deleted automatically. `TEAM_CHAT_BACKUP_DATE` (or `--date`) injects a
  backup date for deterministic tests/runs.
- **Scheduling:** [`deploy/systemd/team-chat-backup.service`](deploy/systemd/team-chat-backup.service)
  and [`deploy/systemd/team-chat-backup.timer`](deploy/systemd/team-chat-backup.timer) run daily at
  03:00 host time with `Persistent=true`; copy
  [`env/backup.env.example`](env/backup.env.example) to `/etc/team-chat/backup.env` and edit paths,
  backup destination, and `TEAM_CHAT_HEALTH_URL`. A cron equivalent is documented in
  [docs/deployment.md](docs/deployment.md#scheduling). Failures exit non-zero and are visible in
  systemd/journal or the cron log.
- **Restore:** `scripts/restore.mjs` verifies the snapshot's manifest and every data/config
  checksum, restores deployment configuration and the whole `/data` directory with
  `65532:65532` ownership (using a short-lived root helper on the pinned Caddy image), starts the
  same pinned image (current image ID must match the snapshot; `--allow-image-mismatch` only for a
  rebuilt image with the same pinned workerd version), waits for health when
  `TEAM_CHAT_HEALTH_URL` is set, and verifies `/data` ownership. On failure after data replacement
  it rolls back data, configuration, and the previous stack; corrupt snapshots and image mismatches
  are rejected before any live change. Failed/partial restore cases and manual recovery are
  documented in [docs/deployment.md](docs/deployment.md#restore).
- **Verification:** the operational test (`pnpm test:backup-restore`, Docker + free loopback
  80/443) drives the real backup and restore scripts against the production stack: setup,
  Messages, a Thread Reply, and an Attachment through the public boundary; retention across
  injected dates to exactly 7 nightly + 4 weekly; an already-stopped-workerd backup; injected copy
  failure; destination and image validation; full restore after `docker compose down -v`;
  failed-restore rollback; corrupt snapshot and image-mismatch rejection; then full cleanup.
- **Upgrades:** record the pinned workerd (`1.20261214.1`), Caddy (`2.11.9`), Node build image
  (`node:26.12.1-trixie-slim`), and exact image ID; preserve/tag the old image; take and verify a
  quiesced pre-upgrade backup; rebuild, redeploy, and let the application's versioned SQLite
  migrations run at Workspace DO startup; verify health, sign-in, history, Attachments, and
  WebSockets; then take a post-upgrade backup. Roll back by restoring the pre-upgrade snapshot
  (data, configuration, and pinned image) — workerd does not migrate state backward.
  [docs/deployment.md](docs/deployment.md#upgrade-procedure) covers the full procedure, Worker
  name/state-layout stability, schema migrations, the release verification checklist, and optional
  offsite-copy guidance (no built-in remote backup dependency).

## Runtime configuration and routing

- **Worker name:** fixed and stable as `team-chat` in both `wrangler.jsonc` and `wrangler.dev.jsonc`,
  because Durable Object namespace keys include the Worker name. Keep both configs in sync.
- **Configuration:** workerd does not read `.env` or `.dev.vars`; bindings come from the file passed
  with `--env-file`. `env/development.env` sets `APP_URL=http://localhost:5173`,
  `ENVIRONMENT=development`, the default setup, sign-in, password-change, and invite throttling
  values, and the default Attachment pending TTL and cleanup sweep (`86400`/`60`). The test harness writes a per-run env file with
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
  | `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX` | No | `10` | Password-reset inspection attempts allowed per window, per deployment (positive integer). |
  | `PASSWORD_RESET_INSPECT_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Password-reset inspection throttling window length in seconds. |
  | `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX` | No | `10` | Password-reset acceptance attempts allowed per window, per deployment (positive integer). |
  | `PASSWORD_RESET_ACCEPT_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Password-reset acceptance throttling window length in seconds. |
  | `ADMIN_MEMBER_RATE_LIMIT_MAX` | No | `10` | Admin member role/status and reset-link creation attempts allowed per window, per Admin (positive integer). |
  | `ADMIN_MEMBER_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Admin member-mutation throttling window length in seconds. |
  | `ADMIN_WORKSPACE_RATE_LIMIT_MAX` | No | `10` | Admin Workspace rename attempts allowed per window, per Admin (positive integer). |
  | `ADMIN_WORKSPACE_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Admin Workspace rename throttling window length in seconds. |
  | `ATTACHMENT_PENDING_TTL_SECONDS` | No | `86400` | Pending Attachment lifetime in seconds; unclaimed uploads expire after this and are removed by the DO maintenance alarm. |
  | `ATTACHMENT_CLEANUP_SWEEP_SECONDS` | No | `60` | Attachment maintenance cadence in seconds; bounds how quickly expired uploads and failed R2 cleanup retries run. Short values are ordinary deployment config used for expiry tests, not a test bypass. |

  Invalid throttling values fall back to the defaults. Sign-in, password-change, and invite
  and password-reset thresholds are ordinary deployment settings; tests set env values rather than
  using any test bypass, and no test-only session, invite, or reset clock exists. Successful
  sign-in/password changes, valid invite/reset inspection, successful invite/reset acceptance,
  successful Admin invite create/revoke, and successful Admin member mutations clear the relevant
  window so ordinary use does not count against the guessing budget. Workspace renames count every
  accepted attempt against their per-Admin window and do not clear it on success. If `APP_URL` is
  missing, origin checks fail closed, the setup log line has `"setupUrl": null` alongside a JSON
  error log event, and invite/reset link creation returns `500 configuration_error`.
- **Production-style config (`wrangler.jsonc`):** `no_bundle: true` with the prebundled
  `dist/worker/index.js`, and experimental static assets from `dist/web` with
  `not_found_handling: "single-page-application"`. Worker-first routes are `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Unknown `/api` and `/ws` paths never fall through to SPA HTML. `/invite`,
  `/reset`, `/channels`, `/channels/:slug`, `/admin/invites`, `/admin/members`, and
  `/admin/workspace` are ordinary SPA paths handled by the existing single-page-application
  fallback, so no Worker-first config change is needed; raw invite and reset tokens travel in the
  URL fragment, which is never sent to the server, and in POST bodies, which are never logged.
- **Local R2 binding (`FILES`):** both `wrangler.jsonc` and `wrangler.dev.jsonc` declare
  `r2_buckets: [{ "binding": "FILES", "bucket_name": "team-chat-attachments" }]`. workerd's local R2
  stores Attachment bytes under `<data-dir>/r2/`; production keeps them in the `/data` volume and
  development in the `dev-data` volume. The binding needs workerd's `--experimental` flag (already
  passed in development and production commands) and no S3, MinIO, Cloudflare account, or other
  service. The `FILES` binding is present in the production image, the test harness, and the
  development stack alike, and `GET /api/health` probes it with a non-mutating `head` of the
  never-created `_health/probe` sentinel key.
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

  Migration 4 adds password-reset links:
  - `password_resets` — `id`, `user_id` (the reset's bound User), unique `token_hash`, `created_by`
    Admin reference, `created_at`, `expires_at`, `used_at`, and `revoked_at`/`revoked_by`. Checks
    pair revocation metadata and forbid a link being both used and revoked; triggers keep identity
    fields (including `user_id`) immutable, make used/revoked links terminal, and forbid deletion.
    Indexes cover `user_id`, expiry, and creation. As with invites, status is derived from
    timestamps rather than stored.

  Migration 5 adds Messages:
  - `messages` — `id`, `conversation_id`, `author_id`, monotonic per-Conversation `sequence`
    (`>= 1`), `body` (`length(body) <= 10000` code points), `client_message_id` (1–128
    characters), nullable `root_message_id` (Threads), `created_at`, nullable `edited_at` and
    `deleted_at` (edits and Tombstones), with `UNIQUE (conversation_id, sequence)` and
    `UNIQUE (author_id, client_message_id)` for idempotency. `messages_timeline_idx` covers
    `(conversation_id, root_message_id, sequence)` for main-timeline and Thread pages.
    Triggers keep Message identity/ordering fields immutable, forbid hard deletion, require a
    `root_message_id` to reference a root Message in the same Conversation (one-level Threads), and
    keep `conversations.last_sequence` monotonic. Ticket 03's `conversations` table already owned
    the sequence counter; ticket 08 updates it in the same transaction as each Message insert.

  Migration 6 adds fixed 1:1 DM participants:
  - `dm_conversations` — `conversation_id` primary key referencing the DM Conversation, the two
    fixed participants `user_low_id` and `user_high_id` (both Users), and `created_at`.
    `CHECK (user_low_id < user_high_id)` canonicalizes the unordered pair and forbids a self-pair;
    `UNIQUE (user_low_id, user_high_id)` gives each pair at most one DM Conversation, so every DM
    structurally has exactly two distinct participants. Indexes cover each participant column.
    Insert triggers require the Conversation to have `kind = 'dm'` and both Users to exist;
    update and delete triggers make the participant pair immutable and permanent (DMs cannot be
    left, hidden, or closed); a `messages` insert trigger requires the pair to exist before any
    Message is stored in a `kind = 'dm'` Conversation. `conversations.kind = 'dm'` continues to own
    the Message sequence.

  Migration 7 adds the Thread metadata revision:
  - `messages.thread_version` — `INTEGER NOT NULL DEFAULT 0 CHECK (thread_version >= 0)`, added by
    `ALTER TABLE messages ADD COLUMN`. It is the monotonic revision embedded in every root's
    derived `thread.version`: every Reply creation and deletion increments the root's counter in
    the same DO transaction as the Reply write, so clients can order Thread metadata snapshots and
    realtime `rootThread` updates even when deleting a Reply lowers `replyCount`. Existing rows
    start at 0, roots with no Replies remain at 0, and the migration 5 identity-immutable trigger
    does not cover this column, so only this counter may change without touching identity,
    ordering, or content.

  Migration 8 adds Attachments and pending cleanup:
  - `attachments` — `id` primary key, `uploader_id` (User), unique opaque `object_key` (the R2 key,
    never a filename), original `filename` (1–255 characters), `content_type` (1–200 characters),
    `byte_size` (`1..26214400`), `status` (`pending` or `attached`), nullable
    `conversation_id`/`message_id`/`position`/`attached_at`, `created_at`, and `expires_at`. A CHECK
    requires pending rows to have no link/attachment fields and attached rows to have a
    Conversation, Message, position 0–9, and `attached_at`. Indexes cover pending expiry
    (`status, expires_at`), Message/position ordering (plus a unique partial index on
    `(message_id, position)`), and uploader lookup. Triggers keep uploader/object-key/filename/
    content-type/size/timestamps immutable, make attached rows immutable, require a claim to target
    a live Message in the same Conversation, and enforce the 10-Attachments-per-Message cap at the
    storage layer as well as in the domain. Rows are deleted on Message Tombstone or pending
    expiry; the table stores no file bytes.
  - `attachment_cleanup` — `object_key` primary key, `attachment_id`, `reason`
    (`expired`/`message_deleted`/`abandoned`), and `queued_at`, indexed by `queued_at`. R2 objects
    cannot join the SQLite transaction, so object keys are queued in the same transaction that
    removes metadata, deleted immediately when possible, and retried by the Workspace DO alarm on
    failure.

  Migration 9 adds Reaction storage and the Reaction revision:
  - `messages.reactions_version` — `INTEGER NOT NULL DEFAULT 0 CHECK (reactions_version >= 0)`,
    added by `ALTER TABLE messages ADD COLUMN`. It is the monotonic revision embedded in every
    Message's `reactionsVersion`: every changed Reaction add or remove increments it in the same
    DO transaction as the Reaction write, so clients can order Reaction summaries and
    `reaction.updated` events even though a later removal lowers counts; idempotent no-ops leave it
    unchanged, existing rows start at 0, and a Tombstone keeps its last value.
  - `message_reactions` — `message_id`, `conversation_id`, `user_id`, `emoji`, and `created_at`,
    with composite `PRIMARY KEY (message_id, user_id, emoji)` (one Reaction per Message/Member/emoji
    tuple), `REFERENCES` to `messages`, `conversations`, and `users`, a
    `(conversation_id, message_id)` index, and a `user_id` index. Triggers require a live
    (non-Tombstone) Message, require `conversation_id` to match the Message's Conversation, and
    reject updates (Reactions are inserted or deleted, never mutated). `removeMessageRelations`
    deletes a Message's Reaction rows inside the same Tombstone transaction, so deleted Messages
    never retain stale Reactions; the storage-level live-Message trigger is a second guard.

  Migration 10 adds Conversation read positions and Thread participation/read positions:
  - `conversation_read_positions` — `conversation_id`, `user_id`, `read_sequence` (`INTEGER NOT
    NULL DEFAULT 0 CHECK (read_sequence >= 0)`), and `updated_at`, with composite
    `PRIMARY KEY (conversation_id, user_id)` and a `user_id` index. Triggers forbid backward
    movement and any value above `conversations.last_sequence`; a missing row means position `0`.
    Unread counts are derived from this position, Message authorship, and Tombstone state rather
    than stored.
  - `thread_participants` — `root_message_id`, `conversation_id`, `user_id`, `source`
    (`root_author`/`reply_author`/`mention`), `read_sequence`, `joined_at`, and `updated_at`, with
    composite `PRIMARY KEY (root_message_id, user_id)` and indexes on `user_id` and
    `(conversation_id, root_message_id)`. Triggers require a root Message in the same Conversation,
    keep participation identity immutable, forbid backward read positions, and cap positions at the
    Thread's newest Message (root or Reply, Tombstoned Replies included for ordering/capping).
  - Both tables are backfilled in migration 10 from pre-existing state: Channel memberships at
    `conversations.last_sequence`, existing DM participants at newest, root authors at the root
    sequence, and Reply authors at their earliest own Reply (existing participants such as a root
    author who also replied keep the earlier position). The real migration SQL is exercised in
    memory against a synthetic schema-9 dataset by `test/unit/read-state-migration.test.ts`.

  Migration 11 adds structured Message Mentions:
  - `message_mentions` — `message_id`, `conversation_id`, `mentioned_user_id`, and `created_at`,
    with composite `PRIMARY KEY (message_id, mentioned_user_id)` (one Mention per Message/Member
    pair), `REFERENCES` to `messages`, `conversations`, and `users`, indexes on
    `(mentioned_user_id, message_id)` and `(conversation_id, message_id)`, and triggers requiring a
    live Message, a matching Conversation, an active Membership for the mentioned User, and no
    updates. Rows are inserted on send, replaced on edit (`reconcileMessageRelations`), and deleted
    on Tombstone (`removeMessageRelations`). No derived counters are stored.

  Later tickets append migrations 13+ to `MIGRATIONS`; the `schema_migrations` runner, downgrade
  refusal, and health storage-version check stay unchanged. Ticket 07 added no migration; ticket
  08's migration is **5** and ticket 09's is **6**; ticket 10 adds realtime sockets and ticket 11
  adds Threads/Replies over migration 5's `root_message_id` column, index, and triggers without new
  persistence, so neither adds a migration; ticket 12 adds migration **7** for `thread_version`;
  ticket 13 adds migration **8** for `attachments` and `attachment_cleanup`; ticket 14 adds
  migration **9** for `reactions_version` and `message_reactions`; ticket 15 adds migration **10**
  for `conversation_read_positions` and `thread_participants`; ticket 16 adds migration **11** for
  `message_mentions`; ticket 17 adds migration **12** for the Mention ordering index and
  mention-created Thread-participant backfill, so the next migration number is **13**. workerd never migrates stored state
  itself.
- **Self-contained SPA:** React, styles, and the SVG favicon are bundled or served from the same
  origin. There are no third-party fonts, scripts, CDNs, analytics, or runtime external requests.
  The setup page, real sign-in page, public `/invite` acceptance page, public `/reset` page,
  `/admin/invites`, `/admin/members`, and `/admin/workspace` screens, shell, and profile dialog use
  semantic landmarks (`header`, `nav`, `main`, `dialog`), labelled controls, visible focus,
  `aria-invalid`/described field errors, loading/success/error states, and a responsive layout for
  desktop and mobile widths. The invite page shows the bound email and Workspace name read-only and
  collects Handle, display name, and password; the Admin invitations screen creates invites,
  displays and copies the one-time link once, lists statuses, and revokes pending invites. The
  Admin Members screen lists active and deactivated Members with emails, roles, status, timestamps,
  Avatars, and reset-link status; promotes/demotes and deactivates/reactivates with clear last-Admin
  errors; generates and copies one-time reset links through the reusable accessible `MemberPicker`
  (search by display name or Handle, Avatar shown, never emails); and summarizes pending
  invitations. The Admin Workspace screen renames the Workspace and updates the shell header and
  current session immediately. The `/reset` page reads and clears the fragment, shows the bound
  email and Workspace, validates the new password, handles unavailable links generically, and sends
  the User to sign-in on success. The signed-in header shows the User's Avatar, display name,
  Handle, role, a profile button, and a sign-out control; the sidebar shows the Member's joined
  Channels from `GET /api/conversations` (`#general` first) with each active Channel's
  last-activity time, a `Browse channels` link, a `Direct messages` section listing existing DMs
  with counterpart Avatar/display name/Handle and last activity plus a `New message` link, and,
  for Admins only, the Administration links to Members, Invites, and Workspace; the profile surface
  shows Handle/email read-only and edits display name and password. `/channels` is the public
  Channel directory with a create form (Channel name/slug and Public/Private visibility), public
  Channel rows with joined state and `Open`/`Join` actions, and inline validation and conflict
  errors. `/channels/:slug` is the Channel view: joined Channels show the name, visibility badge,
  `Leave Channel` (except `#general`), the Message timeline and composer (chronological history,
  older-Message cursor pagination with loading/error/retry states, author Avatar/display
  name/Handle/timestamp, plain-text bodies, edited markers, content-free Tombstones, optimistic
  `Sending…`/`Sent`/`Failed to send` states, same-key `Retry`, inline empty/over-limit validation,
  author-only inline edit/delete controls with confirmation and errors, Admin public-Channel
  delete controls (no private-Channel/DM override), per-root `Reply` and reply-count buttons with
  last-reply metadata, `View thread` for Tombstoned roots, and an inline `Thread` panel with root,
  chronological Replies (including Tombstone placeholders), older-Reply pagination,
  loading/empty/error states, optimistic Reply send/Retry, Reply edit/delete, a closed-Replies
  note for Tombstoned roots, and live updates), Reaction bars on live roots and Replies with
  emoji-grouped counts, accessible who-reacted names, own toggle, and the built-in Unicode picker
  with grid plus any-emoji free entry (see [Reactions](#reactions)); see [Channel Messages](#channel-messages) and
  [Threads and Replies](#threads-and-replies)), and a Members section (`#general` read-only; other
  Channels add active Members through the reusable `MemberPicker` and remove Members including
  self), while public Channels the Member has not joined show a join
  affordance and inaccessible or unknown Channels show one generic "Channel unavailable" state.
  `#general` remains at `/`. The sidebar updates after create, join, leave, self-removal, and
  successful Message sends (which refresh Conversation summaries and `lastActivityAt`) and live
  from `conversation.updated` and `message.created` events; edits and deletes reconcile open views
  in place and leave sidebar activity unchanged; a user removed by another Member sees
  the Channel drop from the sidebar and the open view move to its join or denied state without a
  reload. `/dm/new` is the new-DM picker and empty compose
  view (the reusable `MemberPicker` excludes the acting Member and shows active Members only;
  nothing is created until the first Message is sent); `/dm/:conversationId` is the DM view with
  the counterpart header and the shared timeline/composer and Thread panel, with no Members panel
  or leave control.
  Non-participants, Admins who are not participants, and unknown DM routes get one generic
  "Direct message unavailable" state without existence or member leakage.
- **Data directory:** workerd stores the Workspace DO's SQLite database under
  `<data-dir>/team-chat-Workspace/` and local R2 Attachment bytes under `<data-dir>/r2/` (objects
  plus content blobs). SQLite holds Attachment metadata only; the two halves are one state unit.
  Backups and restores copy the whole data directory while workerd is stopped
  (`scripts/backup.mjs`/`scripts/restore.mjs`, quiesced with `65532:65532` ownership on restore);
  restoring only SQLite loses Attachment bytes and restoring only R2 loses Messages and metadata,
  and the Worker name, pinned workerd version, R2 binding name, and state layout must stay stable.
  The production smoke uploads an Attachment, restarts workerd, and verifies both the R2 files and
  a post-restart download; `pnpm test:backup-restore` wipes and restores the whole `/data` volume
  and verifies Attachment bytes through the public boundary.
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
  Message/Attachment content, invite/reset tokens or hashes, passwords, or Member emails; the setup
  token is the sole deliberate exception while setup is required. Invite and reset tokens reach the
  API only in POST bodies and the SPA only in URL fragments, so they never appear in request paths,
  Caddy access-log URIs, or application logs. Admin member, password-reset, and Workspace requests
  log only safe method/path/status/duration request events (paths include opaque IDs, never tokens
  or emails); Channel, DM, and Message API requests (including PATCH edits and DELETE Tombstones) log
  the same safe request event shape, and Message bodies and client idempotency keys are never logged
  (DM sends included). Reaction add/remove requests log only the same safe request event: the
  emoji body is never logged, DELETE's encoded emoji path segment is an opaque path component like
  a Message ID, and Message content is never logged. WebSocket upgrades and
  rejections log only the safe `GET /ws` request event (`101`, `401`, `403`, `426`); pushed event
  frames, Message bodies, and `session.revoked` details never reach any log. Attachment upload and
  download requests log only the safe request event (`POST /api/attachments`, `GET
  /api/attachments/<opaque id>`), never request headers (`X-Team-Chat-Filename`), filenames, file
  bytes, or Content-Disposition values; a failed R2 cleanup logs only a safe retry notice with an
  error class name. workerd runtime logs stay plain text on stderr; Caddy access/runtime logs are
  JSON with request and response headers stripped.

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
pnpm test:backup-restore  # real backup/restore/retention/failure drill (Docker + free loopback 80/443)
```

Vitest and Playwright build the app in their global setup before running; set
`TEAM_CHAT_SKIP_BUILD=1` to reuse an existing `dist/` (useful when iterating on tests).
The host-side operations scripts (`scripts/backup.mjs`, `scripts/restore.mjs`, and their helper
modules) import only Node built-ins and need Node.js 26 LTS plus `docker`/`docker compose`; they do
not need `pnpm install`. `pnpm backup`, `pnpm restore`, and `pnpm test:backup-restore` are
convenience wrappers.

`pnpm smoke:production` builds the real multi-stage production image, runs workerd + Caddy locally
with Caddy's internal CA for `localhost`, verifies image/container hardening, TLS, HTTP→HTTPS
redirect, SPA and asset compression, Worker-first routing, `/ws` rejection through the proxy
(unauthenticated `401`, foreign Origin `403`), an authenticated WebSocket handshake plus live
`message.created` event through Caddy (after first-run setup from the startup token), Caddy and
application JSON logs (including `/ws` 101/401/403 request events), streamed Attachment uploads
and an Attachment-bearing Message plus inline-image and attachment-download checks through Caddy
(bytes round-tripped through local R2 with `nosniff` and disposition checks, unauthenticated `401`
and cross-origin upload `403`), the health response's `worker`/`workspace`/`storage`/`files`
checks, a cross-feature chat check through Caddy (Admin invite and
second-Member acceptance, Markdown/mention source plus structured Mention, live
`message.created`/`reaction.updated`/`read-state.updated` events, Reaction add/remove with
counts/who-reacted, Conversation and Thread read/mention clearing, and private-Channel
non-member isolation), active health checks with 503 failover/recovery, and `/data` persistence
across a graceful restart (SQLite, local R2 files, and a post-restart Attachment download), then
removes all containers, volumes, networks, and temporary files.

At the final V1 integration tree (`integration/team-chat-v1` merge `4a45fa1`, tree identical to the
`review/v1-fixes` tip `5c442d4`), the automated inventory is **60 Vitest files / 769 tests** (~27s),
**67 Chromium Playwright tests** (17 spec files, ~9.0m), the **10-check** production smoke, and the
operational backup/restore drill (~41s with the production image build); exact commands, results,
and timings are recorded in [docs/release-notes.md](docs/release-notes.md).

`pnpm test:backup-restore` builds the same production image, runs workerd + Caddy on loopback plain
HTTP at `http://127.0.0.1` with a unique Compose project, seeds Workspace/Messages/Thread
Reply/Attachment plus an invited second Member and a second Channel carrying a Reaction, a partial
read position, a Reply Mention, and mention-created Thread participation (migrations 9–12 data)
through the public API, and then drives the real host-side scripts: a backup destination inside the
live data volume is refused; an already-stopped `workerd` backup succeeds and leaves the service
stopped; an injected `docker cp` failure exits non-zero while restarting workerd and preserving
prior snapshots; 12 injected-date backups (an already-stopped day plus five Sundays and six other
days) prune to exactly 7 nightly + 4 weekly snapshots (including a weekly snapshot that survives
pruning of its source nightly) with every retained snapshot checksum-verified; the live stack and
volume are wiped with `docker compose down -v` and restored from the latest nightly, verifying
restored configuration, `65532:65532` ownership, the same pinned image ID, health, fresh sign-in,
history, Thread Reply, Attachment bytes, and the second Member's read state, Reactions, Mentions,
and Thread participation through Caddy; a deliberately failing restore is rolled back (data,
configuration, and stack); and corrupt-snapshot and pinned-image mismatch preflights are rejected
before touching live state. It cleans up all containers, volumes, networks, and temporary files
(set `BACKUP_TEST_KEEP=1` to keep the stack for debugging; set `BACKUP_TEST_SKIP_BUILD=1` to reuse
an existing image).

### Test seams and the black-box harness

Only two seams are tested:

1. **The running application boundary.** `test/harness/` builds the app, launches the pinned native
   workerd binary on an OS-assigned random port with a fresh temporary data directory, an env file,
   and captured stdout/stderr, waits for `/api/health`, and cleans up process, port, and temporary
   directory afterwards. It provides a cookie-jar HTTP client (`HttpClient`/`CookieJar`), a WebSocket
   client (`connectWebSocket`/`AppWebSocket`), unique identifier helpers, bounded polling
   (`pollUntil`), and first-run setup helpers: `waitForSetupInfo` parses the setup URL and token from
   the startup log line, and `completeFirstRunSetup` drives the real setup API. Invite helpers
   (`createInvite`, `acceptInvite`, `extractInviteToken`, `joinViaInvite`) and password-reset
   helpers (`createPasswordReset`, `inspectPasswordReset`, `acceptPasswordReset`,
   `extractResetToken`) drive the real Admin and public APIs and read raw tokens only from the
   returned URL fragments. `createChannel` creates Channels through the real API for fixtures and
   later suites; `postMessage`/`sendMessage` and `uniqueClientMessageId` drive the real Message API
   for fixtures, seeding, and negative retry/conflict cases. DM helpers (`dmMessagePath`,
   `postDirectMessage`, `sendDirectMessage`) drive the real DM send API for fixtures, replays, and
   negative cases. Thread helpers (`threadPath`, `repliesPath`, `threadQuery`, `postReply`,
   `sendReply`, `parseReplyResponse`, `fetchThread`) drive the real Thread/Reply APIs for fixtures,
   pagination, replay/conflict, and negative cases. Edit/delete helpers (`messageItemPath`,
   `patchMessage`, `editMessage`, `requestDeleteMessage`, `deleteMessage`) drive the real
   `PATCH`/`DELETE /api/messages/:messageId` endpoints and validate the canonical Message/Tombstone
   and `rootThread` response shapes. Attachment helpers (`uploadAttachment`,
   `uploadPendingAttachment`, `downloadAttachment`, `attachmentPath`, `attachmentBytes`,
   `tinyPngBytes`, `bytesEqual`) upload raw streams, download bytes/headers, and assert Attachment
   metadata; Message/Reply/DM fixture helpers accept `attachmentIds`. Reaction helpers
   (`messageReactionsPath`, `messageReactionPath`, `postReaction`, `addReaction`,
   `requestDeleteReaction`, `removeReaction`) drive the real add/remove endpoints and validate the
   canonical Message with its `reactions`/`reactionsVersion` summary. Read-state helpers
   (`conversationReadPath`, `threadReadPath`, `postConversationRead`, `postThreadRead`,
   `markConversationRead`, `markThreadRead`, `assertConversationReadState`,
   `assertThreadReadState`) drive the real read endpoints and validate their structured
   `readState`/`threadState` shapes (and `fetchThread` validates `threadState`). Mention
   validation lives in `assertMessageSummary`/`assertMentionSummary`: every Message fixture
   validates the `mentions` list shape (exact email-free fields, unique Member references, `[]`
   on Tombstones).
   Mentions helpers (`mentionsPath`, `requestMentions`, `fetchMentions`, `assertMentionItem`)
   drive `GET /api/mentions` and validate the exact Mention item shape (canonical viewer-specific
   Message, Conversation/Thread context, Mention timestamp, derived unread flag, email-free
   references, `nextCursor`). `test/integration/mention-fixtures.ts` shares setup/Channel/root-list
   helpers between the Mention participation and Mentions view suites.
   Realtime helpers (`connectRealtime`, `waitForRealtimeEvent`,
   `realtimeEventsOfType`, `realtimeEvents`, `waitForSessionRevoked`) open authenticated `/ws`
   sockets and wait for typed events without fixed sleeps; `startApp({ port, dataDir })` restarts
   workerd on the same origin for reconnect coverage. `test/browser/support.ts` provides the shared
   Playwright `monitorPage`/`withApp`/`horizontalOverflow`/`signInThroughUi`/
   `waitForRealtimeConnected` helpers. Tests interact only through HTTP, WebSocket upgrades, the
   browser, startup logs, and process/data-directory lifecycle. There are no storage or network
   mocks in the running-app harness; browser tests use Playwright route interception only for
   controlled failures, a held upload response for progress, and silencing live `/ws` events to
   exercise fallback paths. No test reads Durable Object, SQLite, or R2 application state directly;
   the SQLite use is `test/unit/read-state-migration.test.ts` and
   `test/unit/mention-participation-migration.test.ts`, which run the real migration SQL against
   synthetic in-memory datasets to prove migration 10's and migration 12's backfills and triggers
   (state the running-app boundary cannot construct).
2. **Narrow pure functions.** `test/unit/` covers deterministic, dependency-free helpers: validation
   rules (including sign-in, profile-update, password-change, invite create/accept, Workspace
   rename, member role/status update, Channel slug/create/add-member, Message body/client-key/send,
   Message edit body/immutable-field validation, Reply body/client-key/unsupported-field
   validation, DM pair/routes/group-field/body validation,
   and reset token/accept validation), the Reaction emoji validation rule, free-entry trimming
   helper, and add-body validation/picker invariants, Reaction summary aggregation/ordering/formatting and strict
   summary shape validation (email-free reactors, counts, duplicate rejection), Message
   pagination-cursor/limit parsing and sequence pagination, Thread summary formatting/validation and
   versioned merging, idempotent-replay compatibility
   helpers, read/unread arithmetic and read-position advance with explicit sequences/authors/
   Tombstones, Thread-participant initial positions (including mention-created participants),
   Mention cursor/page-query/root-excerpt helpers, Mention unread derivation/counts and
   unread-mention label formatting, live read-state application to loaded Mentions, read-state
   ordering and unread label/badge formatting (including the combined read-state builder),
   Conversation-Thread deep-link path/query helpers, the viewer Thread-indicator overlay
   (including live participant release/re-mention),
   Channel and DM SPA path helpers, DM participant-pair helpers, Avatar derivation,
   capabilities, config resolution
   (including setup, sign-in, password-change, invite,
   password-reset, Admin member, and Admin Workspace throttling plus invite/reset URL fragment
   links), token/ID/encoding helpers, invite and password-reset expiry/status helpers and
   fragment parsing with injected time, PBKDF2 known vectors and hash-encoding, session
   expiry/rolling/cookie helpers with injected time, fixed-window rate-limit arithmetic with
   injected time, Attachment protocol helpers (limits, filename/header encoding, media-type
   validation, inline-preview classification, Content-Disposition encoding, byte-size formatting,
   expiry arithmetic, and client candidate validation), the deterministic R2 cleanup-delete seam,
   the safe Markdown parser/sanitizer and `@handle` Mention token/composer helpers
   (`src/shared/markdown.ts`, `src/shared/mentions.ts`), the migration planner, the safe logging
   event builders/sanitizers in
   `src/worker/logging.ts`, and realtime helpers: event builders/parser and close codes,
   bounded exponential-backoff/jitter reconnect delays with injected randomness, same-origin
   WebSocket URL derivation and upgrade detection, hibernatable socket tag encoding/parsing,
   timeline merge/reconcile state (including frontier-based gap detection and non-contiguous
   root/Reply sequences, and Reaction summary merging by `reactionsVersion`), and sidebar
   Conversation ordering/event application.

`test/harness/*.test.ts` also self-tests the harness against local test servers and processes (cookie
jar round-trips, WebSocket headers/messages, log capture, polling, isolation and cleanup).

**Accepted test-seam exceptions (review reconciliation).** The running application boundary remains
the primary seam and the bulk of API, authorization, realtime, and persistence coverage runs there
with real workerd, real local R2, and real cookies. Two narrow, accepted exceptions are recorded so
this README matches the actual suite: (1) migration SQL/backfill tests
(`test/unit/read-state-migration.test.ts`, `test/unit/mention-participation-migration.test.ts`) run
the real migration SQL against synthetic in-memory `node:sqlite` datasets to prove migration 10/12
backfills and triggers that the running-app boundary cannot construct; no running-app or browser
test reads Durable Object, SQLite, or R2 application state directly. (2) A small number of
failure-path/fallback browser tests use Playwright `page.route`/`routeWebSocket` interception for
controlled failures, a held upload response for progress, and silencing live `/ws` events to
exercise fallback paths; the running-app harness itself has no storage or network mocks. The
Chromium Playwright suite is broader than a thin smoke (it covers user-visible journeys, boundary
failures, and reconnect behavior across 17 spec files), while the running-app black-box seam remains
primary.

Coverage in these tickets:

- `test/unit/migrations.test.ts` — migration planning, definitions, downgrade refusal, migration
  8's Attachment/pending-cleanup schema presence, migration 9's Reaction column, table,
  indexes, and trigger presence, migration 10's read-state/Thread-participant schema presence,
  and migration 11's `message_mentions` table, indexes,
  live-Message/Conversation-match/active-Member/immutable triggers, migration 12's Mention
  ordering index and mention-participant backfill, and planned versions.
- `test/unit/read-state-migration.test.ts` — runs the real migration SQL against synthetic
  schema-9 datasets in an in-memory SQLite database: migration 10 applies cleanly to an empty
  schema-9 database; existing Channel memberships and DM participants backfill at the newest
  sequence; existing Threads backfill root authors at the root and Reply authors at their earliest
  own Reply (a root author who also replied keeps the root; a non-member root author is still
  recorded); and storage-level triggers reject backward/over-cap read positions, non-root or
  foreign-Conversation participant targets, and accept mention-created participants (initial
  position immediately before the mentioning Message, including sequence 0).
- `test/unit/mention-participation-migration.test.ts` — runs migration 12 against a synthetic
  schema-11 dataset with pre-existing T15 participant rows and T16 Mention rows: applies cleanly to
  an empty database, adds `message_mentions_user_created_idx`, backfills one mention-created
  participant per (Thread root, Member) at the earliest mentioning Message minus one (including 0
  for a root Mention), skips Tombstoned Messages, preserves root/Reply-author and advanced
  positions with their original source, and leaves no duplicate rows.
- `test/unit/validation.test.ts` — Workspace/display name, email, Handle, password rules and
  boundaries, setup-form validation, sign-in input validation (no creation-length rule on sign-in,
  no value echo), profile-update validation (immutable Handle/email/password rejection, display-name
  rules), password-change validation (current password required, new password 12–256), and invite
  create/token/accept validation (email override rejection, required token, Handle/display-name/
  password rules), Workspace rename validation, member role/status validation (identity/password
  override rejection, empty-update rejection), reset token/accept validation (required token,
  password boundaries, email/Handle/display-name override rejection), Channel slug rules
  (normalization, 1–50 `[a-z0-9-]` boundaries, reserved `general`), Channel creation validation
  (public/private visibility, explicit rejection of name/isGeneral/topic/description/owner/archive
  controls), Channel member-add validation (userId required, `role` rejection), Attachment ID
  validation (absent/empty/1–10 unique opaque IDs, too-many/duplicate/malformed/non-string
  rejection without value echo), Message composition validation (text-only non-empty rule,
  empty/whitespace/omitted bodies with Attachments, 10,000-code-point ASCII and astral-emoji
  boundaries, preserved raw source text), Message send validation (client-key format/length
  bounds, `rootMessageId` rejection, 0–10 Attachment IDs, attachment-only Messages, no value
  echo), Message edit validation (empty/whitespace edits syntactically accepted for the DO's
  Attachment-aware rule, missing/non-string/overlong body rejection, 10,000-code-point
  boundaries, explicit rejection of every field other than `body` including `attachmentIds`, no
  value echo), and read-position validation (omitted/`null` sequence means advance-to-newest,
  non-negative safe integers accepted, negative/fractional/non-numeric/unsafe values rejected with
  a `sequence` field error, and every other field rejected so a caller cannot address another
  User or Conversation), all without echoing submitted secrets.
- `test/unit/messages.test.ts` — Message pagination query parsing (default 50, cap 100, malformed/
  non-positive cursor and limit rejection, safe-integer bounds), sequence-cursor format/parse,
  newest-first slicing with lookahead cursor and exact/empty bounds, idempotent
  target/body/root/ordered-Attachment-list compatibility, and generated client-idempotency-key
  format.
- `test/unit/markdown.test.ts` — safe Markdown parsing: plain text/newlines and multiple
  paragraphs, bold/italic/strikethrough/inline code, nested emphasis, triple emphasis, intraword
  underscores staying literal, backtick-run matching, backslash escapes and malformed/unclosed
  markup, fenced code blocks (backtick and tilde fences, safe language labels, raw content,
  unclosed-fence fallback), nested blockquotes and quotes containing code, non-subset headings/
  lists/tables staying literal, safe link parsing with inline labels and balanced parentheses,
  acceptance of `http:`/`https:`/`mailto:` only, rejection of unsafe/deceptive/scheme-less/
  relative/control/whitespace/backslash URLs (`javascript:`, `data:`, `vbscript:`, `file:`,
  `blob:`, `about:`, protocol-relative, relative, and malformed links), unsafe destinations
  falling back to label text, inert raw HTML tags/comments/scripts/iframes/images rendered as
  literal tokens with no link or mention parsing inside tags, and Markdown image syntax staying
  literal text.
- `test/unit/mentions.test.ts` — direct `@handle` extraction in first-occurrence order with
  deduplication and lowercase normalization; email/`a@b`/`user@ada.example`/`foo-@`/`foo.@`/
  `@@ada`/`@ada@example.test` boundaries; allowed punctuation, line-start, blockquote, bold, and
  code-adjacent tokens; 2–32 character bounds and unicode-adjacent rejection; reserved
  `@channel`/`@here`/`@everyone` never resolving even with an active Handle; exclusion from
  inline code, fenced code, link labels/destinations, backslash escapes, and raw HTML tags;
  composer query detection at the caret (including empty query, punctuation, nested contexts,
  email/mid-token/escaped/overlong rejection); candidate filtering by Handle/display-name prefix/
  substring with reserved and non-member entries excluded; and `@handle ` insertion preserving
  surrounding text, reusing existing whitespace, and restoring the caret.
- `test/unit/mention-view.test.ts` — pure Mentions-view helpers: opaque Mention cursor
  format/parse round-trips and malformed/empty/ambiguous cursor rejection, `before`/`limit` query
  parsing (default 50, cap 100, field errors), single-line root-excerpt normalization/truncation by
  Unicode code point, Mention unread derivation (root vs Conversation read, Reply vs Thread read,
  Tombstone, self-Mention, missing-participation fallback), unread Conversation/Thread Mention
  counts, and singular/plural unread-mention labels.
- `test/unit/mention-list-state.test.ts` — applying live `read-state.updated` updates to loaded
  Mentions: root Mentions clear only at/before the matching Conversation read position, Reply
  Mentions only at/before a participant Thread read position, non-participant and Conversation
  reads leave Replies unread, combined updates apply atomically, read items never become unread,
  and no-op updates return the same array.
- `test/unit/reactions.test.ts` — the Unicode Reaction emoji rule (accepted single-codepoint,
   presentation-selected, skin-tone, ZWJ family/kiss/gender/rainbow sequences, regional-indicator
   flags, keycaps, and tag-sequence flags; rejected missing/non-string/empty/whitespace/control/
   invisible/text/ASCII/multiple-emoji/malformed/lone-modifier/lone-regional/overlong values; no
   value echo; the 16-code-point cap), the picker free-entry helper (surrounding whitespace trimmed,
   emoji sequence not normalized so `❤`/`❤️` stay distinct, blank/text/multiple-emoji rejection with
   shared messages), the built-in picker list (unique, valid, multi-codepoint coverage), add-body
   validation (exact `emoji` field, explicit extra-field rejection without
   value echo), Reaction summary aggregation (grouping, counts, deterministic group ordering by
   count then code point, reactor ordering by reaction time then User ID, viewer-specific
   `reactedByMe`, multiple distinct emoji, email-free derived-Avatar reactors, input
   immutability, per-Message grouping), reactor formatting, and strict summary/list validation
   (count mismatch, non-emoji, malformed/duplicate reactors, email-bearing reactor objects,
   duplicate emoji groups, unknown fields).
- `test/unit/threads.test.ts` — Thread summary construction, singular/plural reply-count labels,
  versioned summary merging (higher `version` wins even when a Reply deletion lowers the count,
  incoming preferred on ties, null handling, empty summary at a non-zero version after deletions),
  strict root summary shape validation (including required non-negative integer `version`), Thread
  reply cursor pagination across non-contiguous sequences with no gaps/duplicates, and Reply send
  validation (shared body/Attachment-ID/client-key rules, Attachment-only Replies, unsupported
  body `rootMessageId` rejection, no value echo).
- `test/unit/channel-routes.test.ts` — `/channels` and `/channels/:slug` SPA path building and
  parsing (only one valid slug segment; nested paths and malformed values return null; Threads are
  an inline panel, not an SPA route).
- `test/unit/dm.test.ts` — canonical unordered DM participant pairs (order-independent, self-DM
  rejected, participant/counterpart derivation), `/dm/new` and `/dm/:conversationId` SPA path
  building/parsing (malformed, nested, encoded `new`, and non-DM paths return null), DM send
  validation (shared Message body/Attachment-ID/client-key rules, Attachment-only first Messages,
  explicit Reply and group-DM field rejection without echoing values), and DM idempotent-replay
  compatibility including the ordered Attachment list.
- `test/unit/password.test.ts` — PBKDF2-HMAC-SHA-256 published vectors, hash encoding/decoding,
  random salting, verification, and recorded parameters.
- `test/unit/tokens.test.ts` — base64url, token/ID formats, SHA-256 vectors, constant-time compare.
- `test/unit/invites.test.ts` — invite token generation and SHA-256 hashing, 7-day expiry and
  status derivation with injected time (pending/used/revoked/expired precedence), use/pending
  checks, `/invite` + `/admin/invites` paths, and fragment link building/parsing.
- `test/unit/reset.test.ts` — reset token generation and SHA-256 hashing, 7-day expiry and status
  derivation with injected time (pending/used/revoked/expired precedence, terminal used/revoked),
  use/pending checks, `/reset`, `/admin/members`, and `/admin/workspace` paths, and fragment link
  building/parsing.
- `test/unit/session.test.ts` — 30-day rolling expiry, revocation/expiry checks with injected time,
  cookie attributes, cookie parsing, and cookie-clearing header.
- `test/unit/rate-limit.test.ts` — fixed-window allow/deny, Retry-After rounding, window reset, and
  invalid-limit rejection with injected time.
- `test/unit/config.test.ts` — `APP_URL` origin/URL resolution, Origin allowlist, cookie `Secure`
  resolution, invite and reset URL fragment links, and setup, sign-in, password-change, invite
  (inspect/accept/Admin), password-reset (inspect/accept), Admin member, and Admin Workspace
  throttling config defaults, overrides, independence, and invalid-value fallback, plus the
  Attachment pending TTL and cleanup sweep defaults, overrides, and invalid-value fallback.
- `test/unit/avatar.test.ts`, `test/unit/capabilities.test.ts` — deterministic Avatar initials/color
  and role capabilities.
- `test/unit/logging.test.ts` — JSON log event shapes, path/query/method sanitization, error
  message exclusion, status-to-level mapping, and safe handling of handler/log-sink failures.
- `test/unit/realtime.test.ts` — `message.created`, `message.updated`, `message.deleted`,
  `reaction.updated`, `conversation.updated` (summary + removal), `read-state.updated`
  (Conversation state, participant and non-participant Thread states, combined state, and rejection
  of empty/mismatched/out-of-range/negative/malformed payloads), and `session.revoked` builders
  and strict parser
  round-trips/rejections (contradictory routing fields, malformed Conversation summaries, root
  `thread`/`rootThread` shape and consistency for root vs Reply events, viewer-specific
  `threadParticipant`/`unreadReplyCount` consistency for roots and Replies, Attachment metadata on
  Message events including Attachment-only Messages and malformed/Tombstone attachment-list
  rejection, edited non-Tombstone vs content-free Tombstone invariants for updated/deleted,
  viewer-specific Reaction summaries on roots/Replies, `reaction.updated` routing consistency and
  Tombstone rejection, malformed or email-bearing Reaction groups, structured Mentions on
  created/updated/Reply/reaction events, malformed/email-bearing/extra-field/reserved/uppercase/
  duplicate Mention lists and Tombstones carrying Mentions rejected, Tombstones carrying Reactions
  rejected, unknown reasons, unknown/future event types, malformed JSON),
  application close codes/reasons, bounded exponential reconnect delay math (growth, ±25% jitter,
  cap, invalid inputs), `ws:`/`wss:` origin URL derivation, WebSocket upgrade-header detection,
  and hibernatable socket tag round-trips/malformed-tag rejection.
- `test/unit/timeline-state.test.ts` — timeline normalization/deduplication, local optimistic
  patch/replace by client idempotency key, duplicate-safe reconciliation by Message ID (root and
  Reply), no removal of another author's colliding key, edited/Tombstone reconciliation in place,
  conservative content merging (Tombstones terminal; stale fetches never resurrect or overwrite a
  newer edit), versioned root Thread metadata merging on reconciliation, snapshot reconciliation,
  Reaction summary reconciliation (newer `reactionsVersion` wins, stale fetches/late events never
  regress a summary, empty summary after last removal, content/Reaction freshness composition,
  Tombstone clearing and resurrection rejection, snapshot/page/Thread-metadata preservation),
  Mention reconciliation (newer edits replace the structured list, older snapshots never regress
  it, content/Reaction freshness composes with Mentions from the newer content snapshot,
  Tombstone clearing and dirty-Tombstone normalization, optimistic-entry replacement through the
  root snapshot helper), and `applyRootThreadUpdate` (deletions lowering counts), Conversation-frontier gap detection
  (Replies included, non-contiguous roots never false-positive), and newest-page merge/replacement
  rules for
  non-contiguous root and Reply sequences (initial load, reconnect overlap/cursor adoption,
  live-before-load race, stale partial `needsRefetch`, resync replacing a suspected gap while
  retaining newer live entries and locals, lost-response reconciliation, empty pages, complete-page
  handling).
- `test/unit/conversation-state.test.ts` — sidebar ordering matching `GET /api/conversations`
  (`#general` first, slugs, DM newest-activity with Handle/ID tie-breaks), direct application of
  `conversation.updated` summaries/removals, `message.created` last-activity/DM reordering,
  `read-state.updated` Conversation unread/mention updates (matched, unmatched, thread-only
  ignored, replay ordering), and `message.created` last-activity without mutating inputs.
- `test/unit/thread-viewer-state.test.ts` — the timeline's viewer Thread-indicator overlay: seeding
  roots from fetched/newly created Messages without overwriting live state, ignoring Replies,
  fallback to Message fields, monotonic application of ordered `ThreadReadState` updates (stale
  frontier/read positions ignored), participant and non-participant states, authoritative
  non-participant release at a frontier not older than the known one (clearing a released
  mention-created participant) and re-mention restoring participation at the same frontier, and
  replacement on fresh pages.
- `test/unit/read-state.test.ts` — pure unread arithmetic with explicit sequence/author/Tombstone
  inputs: Conversation unread counts only roots after the read position excluding own Messages and
  Tombstones, Thread unread counts only that root's Replies excluding own/Tombstoned Replies,
  monotonic capped read advancement (omitted sequence = newest; older/equal submissions no-ops;
  defensive normalization), root/Reply/mention participant initial positions, Mention unread
  derivation and unread Conversation/Thread Mention counts, `(latestSequence, readSequence)`
  read-state ordering, and singular/plural unread label/mention/badge formatting.
- `test/unit/attachments.test.ts` — Attachment limits (10 per Message, 25 MB, 24-hour TTL),
  media-type normalization and inline classification (PNG/JPEG/GIF/WebP inline; SVG/HTML/others
  download), upload filename validation and percent-encoded header round-trips,
  malformed/path-like/control/overlong rejection without echo, Content-Disposition
  inline-vs-attachment with RFC 5987 encoding and header-injection sanitization, opaque download
  paths, byte-size formatting, pending expiry/maintenance arithmetic with injected time, and
  client-side candidate count/size/empty/filename validation.
- `test/unit/attachment-cleanup.test.ts` — deterministic R2 cleanup-retry seam: all-success
  deletion, a failed key retained and retried on the next sweep while other keys succeed, repeated
  failures across sweeps, non-Error rejection handling, and empty queues. This is the unit seam for
  failed-R2-cleanup retry because R2 state is not asserted directly at the running-app boundary.
- `test/unit/backup.test.ts` — backup date/ISO-week/weekday math (including year boundaries and
  week 53), snapshot naming/parsing (`nightly-YYYY-MM-DD`, `weekly-YYYY-Www`), weekly promotion
  planning and weekday parsing, retention planning to 7 nightly + 4 weekly (ordering, protection,
  custom limits, invalid inputs), snapshot path safety and SHA-256 checks, JSONC parsing for
  `wrangler.jsonc`, Worker state-layout extraction (`team-chat`/`Workspace`/sqlite/`FILES`/`r2/`),
  manifest validation (schema, identity, quiescence, data/R2/SQLite presence, config scopes/modes,
  image/pinned metadata, excluded Caddy volumes), and weekly promotion manifest generation.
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
- `test/integration/member-administration.test.ts` — Admin member list (all Members oldest-first
  with emails, roles, statuses, timestamps, Avatars, reset metadata; no token/password/email
  leakage to Members or unauthenticated callers); promote/demote with immediate authorization for
  existing sessions and last-active-Admin protection (including combined updates and deactivated
  Admins); deactivation with immediate all-session revocation, generic blocked sign-in, preserved
  identity and reservations, picker exclusion, and reactivation with fresh sign-in and `#general`
  membership; authorization/Origin/validation/path/method bounds; per-Admin member-mutation
  throttling (config, defaults, per-Admin isolation, reset on success, recovery, shared reset-link
  bucket); and restart persistence of roles, status, and reserved emails/Handles.
- `test/integration/workspace-and-directory.test.ts` — `GET /api/workspace` for active Members and
  401 for unauthenticated/deactivated callers; Admin-only `PATCH /api/workspace` rename with
  trimming, unicode bounds, fixed identity, validation/JSON/Origin checks, reflection in Admin and
  other Member sessions, restart persistence, and per-Admin throttling (`Retry-After`, per-Admin
  isolation, window recovery); `GET /api/members` active-only picker data with exactly ID, Handle,
  display name, and derived Avatar (ordered, no emails/roles/status/timestamps), exclusion of
  deactivated Members, reactivation, and 401/405 handling.
- `test/integration/channels.test.ts` — public directory (only public Channels, `#general` first,
  per-Member joined state, 401 for unauthenticated/deactivated callers, 405/allow); Channel
  creation (normalization, 1–50 boundaries, reserved `general`, duplicate/global conflicts,
  unsupported control rejection, atomic Conversation/Channel/creator membership, auto-join,
  Origin/auth/JSON bounds, no rename/archive/delete routes); Conversation summaries (joined public
  and private Channels only, `#general`-first ordering, stable `lastActivityAt`/`unreadCount`/
  `unreadMentionCount` fields, no emails, 401/405); public join/leave (idempotency, access removal,
  rejoin, `#general` refusals, byte-identical private/unknown responses, Admin public join with no
  private override, Origin/auth/method bounds); Channel members (active-only email-free listing,
  public non-member 403 vs private non-member 404, add/remove including self and Admin boundaries,
  deactivated target and deactivated member behavior, reactivation retaining membership, `#general`
  read-only membership, validation/JSON/Origin/auth/path/method bounds); and restart persistence
  with concurrent duplicate-create resolution.
- `test/integration/messages.test.ts` — send/read canonical Message shape and email-free author
  data (ID, Handle, display name, Avatar; no emails), Admin must join a public Channel, and
  unauthenticated/public-non-member/private/unknown/deactivated access checks including
  byte-identical private/unknown 404s; Message validation (empty/whitespace rejection, 10,000-
  code-point ASCII and astral-emoji boundaries, 10,001 rejection with no echo, preserved source
  text, client-key format/length, unsupported fields, Origin before auth, malformed/non-object/
  oversized JSON, invalid pagination parameters, path/method bounds); idempotent retries returning
  the original Message with `200` and no extra sequence, conflicting key reuse within and across
  Conversations (`409 client_message_id_conflict`), per-author key independence, concurrent sends
  from two Authors with contiguous sequences, racing identical retries creating one Message, and
  racing conflicting payloads yielding one `201`/one `409`; cursor pagination with no gaps or
  duplicates, cursor stability when newer Messages arrive, 50-default/100-cap traversal of 105
  Messages, `lastActivityAt` summaries preserving shape/order/privacy, Message preservation after
  leave/removal/Admin removal and author deactivation with attribution, `#general` access, restart
  persistence of Messages/sequences/idempotency/last activity, and logs that never contain Message
  bodies or client keys. Root Message shapes now include derived empty `thread` metadata and
  list responses include `latestSequence`.
- `test/integration/threads.test.ts` — full Thread/Reply coverage at the running-app seam: root
  Thread metadata on roots/Thread roots (empty, single, multiple Replies, last reply by highest
  sequence, excluded from main timeline, root ordering unaffected, current metadata on root replay);
  `POST …/replies` canonical Reply + updated root summary, shared Conversation sequences, DM Thread
  support for both participants, and byte-identical non-participant/Admin `404 channel_not_found`;
  complete access matrix for Thread read/send (unauthenticated 401, Origin/401 ordering, public
  non-member 403, unknown/private/DM non-participant byte-identical 404, Admin no override,
  deactivated 401, rejoin/join access); root validation (unknown root, Reply ID, and root from
  another Conversation all `404 thread_not_found`, no writes/sequences consumed); method/path/JSON
  bounds; Reply validation (empty/whitespace, 10,000-code-point ASCII/emoji boundaries, 10,001
  rejection, preserved source, client-key rules, unsupported body `rootMessageId`, Origin checks,
  oversized JSON); idempotent retries returning the original Reply with current
  Thread metadata, key conflicts across body/root/Conversation/root-vs-Reply, per-author keys,
  concurrent Replies and racing retries/conflicts; cursor pagination across non-contiguous Reply
  sequences (default 50, cap 100, 105 Replies, stable cursor under new Replies, boundary cursors,
  isolation between Threads, main-timeline root-only pagination); Replies not updating
  `lastActivityAt` or DM ordering while new roots do; restart persistence of Threads/Replies/
  metadata/idempotency; and Thread/Reply request logs without bodies, client keys, session tokens,
  or emails. Ticket 12 adds Tombstoned-root coverage (Thread stays readable with its Replies; new
  Replies, edits, and deletes rejected with `409 message_deleted` and no sequence consumed), Reply
  Tombstone placeholders with live `replyCount`/last-reply/`version` recomputation, and
  author-only Reply deletion in a Tombstoned root's Thread.
- `test/integration/edits-and-deletes.test.ts` — running-app coverage for ticket 12: author edits
  of roots and Replies (canonical response shape, `editedAt`, preserved identity/sequence/order/
  Thread metadata, no revision history, repeated edits, and Reply edits leaving the main timeline
  untouched); edit validation (empty/whitespace/non-string bodies, 10,000-code-point ASCII/astral
  boundaries, 10,001 rejection, explicit immutable-field rejection, Origin before auth,
  malformed/oversized JSON, method bounds, unknown Message); author-only edit/delete authority and
  Conversation-access loss (`403 channel_member_required`/`404 channel_not_found`),
  deactivated/unauthenticated callers, and structured error envelopes without body echo; deletion
  of roots and Replies producing content-free Tombstones in place (sequence/position/identity
  preserved, Replies kept, Reply deletion recomputing live count/last-reply/version); Tombstone
  inertness for edits, second deletes, and new Replies; public-Channel Admin moderation (including
  without membership: Delete-only, never Edit) versus private-Channel/DM author-only rules
  (non-member Admin `404 channel_not_found`, member/participant Admin `403 not_message_author`);
  edit/delete request logging without bodies or client keys; and edit/Tombstone persistence across
  restarts.
- `test/integration/reactions.test.ts` — running-app coverage for ticket 14: add/remove on roots
  and Replies with canonical response shape, viewer-aware summaries (`count`, email-free `reactors`,
  `reactedByMe`), idempotent re-add and absent-own removal no-ops, multiple distinct Unicode emoji
  (astral, VS16, skin tone, ZWJ family/rainbow, flags, keycaps, tag flag), deterministic group and
  reactor ordering, removal leaving other Members' same-emoji Reactions intact, edit/Thread/timeline
  agreement, DM participant-only Reactions and DM Reply Threads, Admin no-override/no-removal and
  member-only removal, public non-member `403`, private/DM non-participant and non-member Admin
  byte-identical `404`, unknown Message `404`, removed-Member and deactivated-Member behavior,
  unauthenticated/Origin checks, method/`Allow`/malformed-path bounds, invalid emoji and body-shape
  validation with no echo or side effects, JSON bounds, Tombstone rejection (`409 message_deleted`)
  and Reaction clearing on author and public-Channel-Admin deletion (root and Reply, plus Thread
  metadata and other Messages untouched), realtime `reaction.updated` fanout with per-viewer
  summaries across tabs, member-only and DM isolation, no-op suppression, Reply root context,
  reconnect re-fetch with no replay, viewer-specific `message.updated` summaries, cleared
  `message.deleted` payloads, and body/email/invalid-value logging privacy.
- `test/integration/read-state.test.ts` — running-app coverage for ticket 15 read state: derived
  Conversation unread arithmetic (root Messages after the read position, own Messages and
  Tombstones excluded, Replies never counted, another Member's read never changing the viewer's
  unread), monotonic and capped read advancement (explicit older/equal/beyond-newest submissions
  as safe no-ops, omitted sequence advancing to newest, structured `readState` shape, no-store
  caching, no email/body leakage), initialization at newest for `#general` invite acceptance,
  Channel creation/join/member-add and leave/rejoin, new-DM creator-at-first-Message vs
  recipient-unread and later per-participant tracking, preserved positions across deactivation and
  reactivation, and read-API authorization/validation (unauthenticated, Origin, method/`Allow`,
  malformed JSON, per-field validation, unknown/public/private/DM/Admin access outcomes,
  no cross-user body targeting, deactivated callers).
- `test/integration/thread-read-state.test.ts` — running-app Thread read-state coverage: root
  authors at the root and Reply authors at their own Reply, earlier Replies not newly unread and
  later ones unread, existing participants keeping their position when replying again, viewer-
  specific `threadParticipant`/`unreadReplyCount` on timeline roots and Thread responses for each
  viewer while `ThreadSummary` keeps its versioned shape, non-participant no-participation/no-
  indicator/no-op state, Thread read monotonic/capped/older-submission behavior, Reply Tombstone
  removal from Thread unread, root Tombstones keeping Threads readable, Conversation unread never
  inflated by Replies and Thread reads clearing only that Thread (and not Conversation unread),
  DM Thread participation, and Thread-read authorization/validation (unknown/Reply/foreign root
  `404 thread_not_found`, public/private/DM/Admin access matrix, invalid bodies, Origin/method).
- `test/integration/read-state-realtime.test.ts` — running-app read-state event coverage:
  per-User `read-state.updated` delivery to all tabs of the affected User only (Conversation root
  creation and explicit reads, Thread Reply creation/Tombstone and explicit reads, DM creation and
  reads), author exclusion, non-member/non-participant isolation, payload shapes and ordering,
  multi-tab sync (read from one tab updating another), no replay of missed events on reconnect with
  authoritative HTTP re-fetch, read-position persistence across a workerd restart (Conversation and
  Thread), root-Tombstone Conversation unread updates, Reply-Tombstone Thread updates, no
  email/body leakage, and unchanged `conversation.updated`/`session.revoked` behavior.
- `test/integration/mentions.test.ts` — running-app coverage for ticket 16: direct Mention
  resolution for active Channel members and DM participants on roots and Replies, duplicates
  collapsing to one record, case-insensitive resolution to canonical lowercase Handles,
  self-mentions, `#general` resolution, unknown/inactive/non-member/unjoined/reserved
  (`channel`/`here`/`everyone`, including active Members owning those Handles) Handles staying
  plain, email-like/overlong/boundary tokens, code-span/fenced-code/link-label/link-URL/escaped
  exclusion, bold-wrapped mentions, Attachment-only empty bodies, canonical Message keys and
  `mentions` shape (`id`/`handle`/`displayName`/`avatar`, ordered by Handle, email-free), read and
  Thread agreement, adding/removing/deactivating Members and editing against current access,
  edits adding/removing/replacing/clearing Mentions atomically with identity/sequence preserved,
  Reply edit and delete reconciliation, Tombstone cleanup and inertness (`mentions: []` on
  response, list read, and Thread view), realtime `message.created`/`message.updated`/
  `message.deleted` and viewer-specific `reaction.updated` payloads carrying Mentions, member-only
  and non-member isolation, reconnect re-fetch recovering Mentions, Markdown/raw-HTML/embed/
  unsafe-link source round-tripping verbatim through send, timeline, Thread, edit, and realtime
  responses (only visible tokens resolve; the server never interprets the markup), and no
  body/email logging.
- `test/integration/mention-participation.test.ts` — running-app coverage for ticket 17
  participation and unread Mention counts: root Mentions in Channels and DMs making the mentioned
  Member a Thread participant at root − 1 (including 0 for an early root); Reply Mentions
  initializing at reply − 1 so the mentioning Reply and later Replies are unread while earlier
  Replies are not newly unread; existing Reply authors/root authors and advanced Thread positions
  preserved across later Mentions; viewer-specific `threadParticipant`/`unreadReplyCount` on
  timeline roots and Thread responses; DM root/Reply parity; edit add/remove/re-add reconciliation
  (mention-only participants created/released/re-initialized, other remaining Mentions or authored
  Messages keeping participation and advanced positions, self-Mentions never moving root authors);
  deletion of mentioning roots and Replies releasing mention-only participation while keeping
  authors, other Mentions, Replies, and root Tombstone readability; per-Conversation and
  per-Thread unread Mention counts clearing only by the matching Conversation or Thread read, never
  inflating root/Reply unread counts, with Tombstones excluded and non-participants at zero.
- `test/integration/mentions-view.test.ts` — running-app coverage for `GET /api/mentions`:
  newest-first ordering with sleeps for distinct Mention timestamps; canonical viewer-specific
  Messages (mentions, attachments, viewer-specific Reactions, Thread metadata, edited state),
  Conversation context (joined Channel summary or email-free DM counterpart), Thread context for
  Replies (root ID/author/excerpt/Tombstone state) and `null` for roots; Mention timestamps and
  derived unread flags clearing only by the correct Conversation/Thread read; isolation from other
  Members' Mentions and email-free responses; access filtering for removed private Channels,
  left public Channels, Tombstoned Messages, and deleted Mentions (including as an Admin with no
  override) with gap-free cursor pages of one and two items; edit reconciliation making Mentions
  appear/disappear and deriving newly added older root/Reply Mentions from read positions; default
  50 and capped 100 page sizes across 101 Mentions with every item paged exactly once; and
  unauthenticated, deactivated, wrong-method, malformed-cursor/limit, cache-control, and no-email
  checks.
- `test/integration/mentions-realtime.test.ts` — running-app live-delivery coverage: root and
  Reply Mention creation updating only the mentioned Member's tabs' Conversation/Thread read state
  and badges (never leaking mention counts to other Members or the author); edits adding/removing
  Mentions delivering targeted Conversation and Thread states (including a non-participant Thread
  state when participation is released) only to affected Members' tabs; deleting mentioning roots
  and Replies clearing counts/participation live; reading a Thread delivering a combined
  Conversation + Thread state that clears Reply Mention unread while root Mentions remain unread
  until the Conversation read; self-Mention author updates; no replay on fresh/reconnected sockets;
  and persistence of Mentions, participation, read positions, and unread counts across a workerd
  restart with HTTP re-fetch recovery for offline Mentions.
- `test/integration/dms.test.ts` — 1:1 DM creation atomically with the first Message and immediate
  sidebar visibility for both participants only (no empty DM, no emails, canonical Message and
  Conversation-summary shape); self-DM, group-DM field, unknown-recipient, and deactivated-
  recipient rejections with no writes; DM body/client-key, Reply, JSON, Origin, method, and path
  bounds; idempotent retries, conflict reuse across content/DMs/Channels, per-author keys,
  and both send routes replaying each other; concurrent first Messages between the same two
  Members resolving to one unique pair/Conversation with contiguous sequences, racing identical
  retries creating one Message, and racing conflicting payloads yielding one `201`/one `409`;
  participant-only read/send, byte-identical non-participant/Admin `404 channel_not_found`
  responses, and separate DMs for other pairs; deactivation blocking the deactivated participant's
  session and DM-route sends while the active participant keeps history/sidebar access and can keep
  posting, with reactivation restoring the same pair; empty and 10,000-code-point boundaries;
  sequence-cursor pagination (50 default, 100 cap, 105 Messages, stable cursors, invalid queries);
  Conversation-summary ordering (Channels unchanged, DMs newest-activity-first with tie-break),
  email-free counterpart data, and last activity; restart persistence of DMs, pair, history,
  sidebar metadata, and idempotency; and logs that never contain DM bodies, client keys, or emails.
- `test/integration/attachments.test.ts` — running-app Attachment protocol coverage: streamed
  upload into pending metadata, 24-hour expiry metadata, pending invisibility and uploader
  ownership, byte-for-byte streaming download with original filename/content type/disposition,
  `X-Content-Type-Options: nosniff`, no-store/CSP headers, opaque IDs/keys, and no uploader/object
  key exposure; 25 MB exact boundary round-trip, 25 MB + 1 `413`, empty `400`, chunked/missing
  Content-Length `400`, missing/malformed/path-like filename `400`, malformed Content-Type `400`,
  omitted Content-Type defaulting safely, arbitrary types including SVG/HTML (attachment) and
  PNG/JPEG/GIF/WebP (inline); unauthenticated `401`, cross-origin upload `403` before auth,
  wrong-method `405`, and generic not-found for unknown/malformed IDs; log hygiene (no filenames,
  file bytes, or Message bodies in logs); and real short-TTL/short-sweep deployment config
  exercising pending expiry rejection, DO-alarm metadata sweep, post-sweep "unavailable" claim,
  and attached-Attachment survival across the sweep.
- `test/integration/attachment-messages.test.ts` — Attachment Message integration: Attachment-only
  roots, Replies, and DM first Messages with metadata consistent across sends, main timeline,
  Thread root/Replies, DM reads, and `message.created` events; reconnect re-fetch; no
  Attachment-bearing events to non-members or non-member Admins; the 10-Attachment cap on roots,
  Replies, and DMs with 11-ID atomic rejection; atomic mixed-valid/unknown claims, duplicate and
  foreign IDs, already-claimed IDs, concurrent competing claims (one `201`, one `422`), concurrent
  same-key retries (one Message, one Attachment claim), replay compatibility over the ordered
  Attachment list, conflicts on changed set/order/body, Reply and DM claim errors, and no empty DM
  created by a rejected first-Message claim; empty/whitespace edit rules for attachment vs
  text-only Messages, immutable Attachments on edit, root/Reply/DM/Admin-moderated deletion
  removing metadata and denying downloads, Tombstone `attachments: []`, and `message.deleted`
  events.
- `test/integration/attachment-access.test.ts` — Attachment download authorization matrix:
  public-Channel members allowed while non-members and non-member Admins get the same generic
  `404 attachment_not_found`; leave/rejoin and author-leave revocation; non-member Admin public
  moderation deleting the Message and denying downloads; private-Channel members-only access
  including non-member Admins and removal/re-add; DM participant-only access with non-participant
  Member and Admin denial and no discovery through Conversation reads; deactivation immediately
  revoking upload and download (`401`) while the other DM participant keeps access, and
  reactivation plus fresh sign-in restoring it.
- `test/integration/realtime.test.ts` — `/ws` auth/Origin/upgrade contract (missing and invalid
  cookies, cross-origin, opaque and missing Origin, non-GET and non-upgrade JSON rejections,
  authenticated upgrade and clean close); `message.created` delivery and shape for Channel Messages
  (sender's tabs included) and DM first/Conversation-route Messages, Reply event fanout (canonical
  Reply plus authoritative `rootThread` metadata, sequence/root routing, member-only delivery,
  idempotent retry and rejected Reply-to-Reply emitting nothing, DM Reply isolation for a
  non-participant Admin), isolation for non-members,
  non-participants and non-member Admins, removal mid-session, idempotent replay emitting once,
  server-push-only behavior (client frames ignored, no echo/mutation), and no event replay after
  reconnect; ticket 12's `message.updated` and `message.deleted` fanout (edited root/Reply payload
  shapes and `rootThread`, Reply deletion lowering counts and moving last-reply metadata, root
  Tombstones preserving Thread metadata, rejected edits/deletes emitting nothing, member-only and
  DM/private isolation, removed-Member stop, non-member Admin moderation Tombstones reaching
  members only, and reconnect re-fetch recovering edits/Tombstones with no replay); per-User
  `conversation.updated` summaries on DM creation for both participants only,
  Channel creation for the creator's tabs, join/add/leave/remove for the affected Member only
  (including private-Channel Admin isolation and idempotent no-ops), email-free payloads; logout
  (multi-tab), password change (other sessions closed, current retained), password reset,
  deactivation (including reconnect/sign-in blocking and reactivation), and sign-in rotation closing
  sockets with `4001`/`4002`, prompt `session.revoked` notices, reconnection rejection, and no events
  to revoked sockets; invite acceptance from a signed-in browser rotating out the presented session
  and closing its socket (`session.revoked`/`4001`, old cookie rejected on reconnect) while the new
  invitee session works and a stale presented cookie closes nothing; and WebSocket request logging
  without Message bodies, emails, or session tokens.
- `test/integration/password-resets.test.ts` — Admin reset-link creation (one-time fragment link,
  7-day expiry, `pwr_`/`rst_` formats, metadata-only Admin list, superseding prior pending links,
  deactivated/unknown targets, Origin/Admin/method/path bounds); public inspect (bound email +
  Workspace, body-only tokens, query/GET rejection); byte-identical generic failures for unknown,
  malformed, superseded, used, revoked-by-deactivation, and pre-setup links; acceptance (new salted
  hash, link consumption, all-session revocation, old-vs-new credentials, no session started,
  concurrent single-use winner, target-only cookie clearing); input validation, JSON/method/Origin
  bounds, identity-override rejection; configurable inspect/accept throttling with defaults,
  recovery, and reset on success; per-Admin creation throttling; and token absence from logs, GET
  paths, query strings, the address-bar fragment, and the data directory with hash-only storage.
- `test/integration/logging.test.ts` — application JSON request logs on stdout with workerd runtime
  logs remaining plain text on stderr, and no query strings, cookies, Authorization headers, or
  request bodies (canary values) in any log stream.
- `test/integration/health-and-spa.test.ts` — `/api/health` liveness through the real Workspace DO,
  SQLite store, and local R2 `files` probe (exact `worker`/`workspace`/`storage`/`files` shape), no
  sensitive details in responses, fixed Worker name / SQLite state under the fresh data directory,
  SPA index + fallback, hashed-asset caching and missing-asset 404, Worker-first `/api` and `/ws`
  routing, method handling (unchanged from ticket 01).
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
  sign-in without Workspace leakage, and mobile-width setup + shell rendering. Identity assertions
  are scoped to the header banner because `#general` now lists its active Members.
- `test/browser/sign-in-and-profile.spec.ts` — `/signin` → `/setup` redirect on an unconfigured
  deployment; sign-in client validation, generic failure with no cookie, success into the shell,
  HttpOnly/SameSite cookie, reload persistence, signed-in `/signin` redirect, and sign-out to
  `/signin` with protected routes closed; profile dialog display-name validation/update/avatar and
  persistence, wrong-current-password and short-new-password errors, successful password change,
  and sign-in only with the new password; mobile-width sign-in and profile dialog with no
  horizontal overflow; no third-party requests or unexpected console errors. Identity assertions
  on the home Channel are scoped to the header banner.
- `test/browser/invites.spec.ts` — Admin creates an invite, copies the one-time link, sees pending
  metadata, reloads (link gone), revokes it, and sees the revoked status; a second browser context
  opens the invite link, sees the bound email and Workspace, gets client and server Handle errors,
  accepts, and lands in the shell as a Member with an HttpOnly/SameSite session; Members see no
  Administration navigation and are redirected away from `/admin/invites`; bad, used, revoked, and
  token-less invite links show one generic unavailable state with no email/Workspace leak; mobile
  widths have no horizontal overflow and no third-party requests or unexpected console errors.
  Identity assertions on the home Channel are scoped to the header banner.
- `test/browser/members-and-reset.spec.ts` — Admin Members screen with emails/roles/statuses/
  timestamps, pending invitation metadata, and Administration navigation (`Members`, `Invites`,
  `Workspace`); reusable MemberPicker search by Handle and display name (Avatar shown, no emails),
  click and keyboard selection, clearing, and one-time reset-link generation/copy; a signed-in
  Member completing the reset link in their own browser context (fragment cleared, client/server
  validation, session revoked/cookie cleared, sent to sign-in with notice, new password works, old
  password fails) and the Admin seeing the link become Used; deactivation/reactivation with revoked
  reset link and generic unavailable page; promote/demote with immediate authorization and
  last-Admin errors; Workspace rename with validation, immediate header/title/session update,
  reload/member visibility, and non-Admin/unauthenticated denial of Admin screens; generic
  unavailable reset states for forged/revoked/used/missing links; and mobile-width rendering of
  Members, picker, Workspace settings, and reset pages without horizontal overflow (the signed-in
  Member landing assertion is scoped to the header banner because `#general` lists Members).
- `test/browser/channels.spec.ts` — public Channel creation in `/channels` with client validation
  (required, malformed, reserved), server duplicate-slug conflict, auto-join and navigation to the
  Channel view, directory join/open/leave with sidebar updates, public non-member join affordance
  with no Members or contents, and `#general` read-only member listing with no add/remove/leave
  controls; private Channel creation at mobile width, adding a Member through the reusable
  MemberPicker, directory privacy, private member visibility, Admin non-member sidebar/directory
  absence and generic “Channel unavailable” denial without member or slug leakage, Member removal
  dropping the removed Member's sidebar and direct access on reload, and self-removal updating the
  sidebar and directing to the directory; all browser runs assert no third-party requests, failed
  requests, or unexpected console errors. The Channel empty state (`No messages yet`) remains
  asserted now that the real timeline and composer render around it.
- `test/browser/messages.spec.ts` — Chromium coverage for composing with client-side empty and
  over-10,000 validation; optimistic pending state with disabled composer, reconciliation to
  `Sent`, chronological order, sidebar `lastActivityAt` refresh, controlled `500` failure with
  `Failed to send` plus same-key `Retry` and no duplicate, and reload persistence; reading
  52 seeded Messages with 50-per-page initial history, loading older Messages by cursor with a
  visible loading state and no duplicates, initial timeline error + `Try again` + empty state,
  non-member join affordance before joining, author Avatar/display name/Handle/timestamp; access
  loss on a removed Member's send refreshing the view to the join affordance and dropping the
  sidebar entry (with `/ws` intercepted so this still exercises the denied-send fallback when live
  events are unavailable); and out-of-band session revocation returning the tab to sign-in live
  without a reload; all with no third-party requests, failed requests, or unexpected console
  errors.
- `test/browser/dms.spec.ts` — Chromium coverage for the `Direct messages` sidebar section and
  `New message` route; the reusable MemberPicker excluding the acting Member; selecting a recipient
  to open an empty compose view that creates no DM or API request (asserted against the
  Conversations API); first-Message creation, navigation to `/dm/:conversationId`, counterpart
  header, sidebar DM entry with Avatar/Handle/last activity, reload persistence, a controlled `500`
  DM send with `Failed to send` plus same-key `Retry` and no duplicate, and mobile-width rendering
  without overflow; a second browser context where the other participant is signed in before the
  DM exists, sees it after reload, opens it from the sidebar, reads both Messages, and replies
  (observed by the first participant after reload); and a non-participant Member who, both before
  and after promotion to Admin, gets no sidebar entry and the same generic `Direct message
  unavailable` state for both the existing DM route and an unknown DM route, without
  existence/member/Message leakage; all with no third-party requests, failed requests, or
  unexpected console errors.
- `test/browser/realtime.spec.ts` — Chromium realtime coverage: live Channel Messages exchanged
  between two browser contexts without reload (optimistic/HTTP/WS reconciliation without duplicates
  or client errors, sidebar last-activity updates); live DM creation where the other participant's
  sidebar gains the entry and the open DM view shows both directions of Messages without reload; live
  Channel membership add/remove updating the sidebar and flipping an open public view between the
  join affordance and joined view, plus private-Channel add/remove moving an open view to the
  generic denied state and creator sidebar updates; a forced connection drop (workerd stopped and
  restarted on the same origin/data directory while the browser is offline) showing
  `Reconnecting…`, then reconnecting and recovering the Message missed while offline through
  history re-fetch, with no duplicate and continued live delivery; multi-tab consistency through the
  shared session (events reach both tabs, one tab's send appears in the other, signing out in one
  tab returns both to sign-in); and deactivation returning an open tab to sign-in live, rejecting
  sign-in until reactivation, then allowing a fresh sign-in and realtime connection. All with no
  third-party requests, failed requests, or unexpected console errors where applicable.
- `test/browser/threads.spec.ts` — Chromium Thread coverage: opening a Channel root's Thread panel
  with observable loading state, root + chronological Replies with Avatar/author/Handle/timestamp,
  Reply composer inline validation, optimistic `Sending…` → controlled `500` failure → same-key
  `Retry` without duplicates, live root reply count and `Last reply by …` metadata in both the
  panel and main timeline, and `Close thread` returning to the Conversation; live Replies exchanged
  between two browser contexts without reload (deduplicated optimistic/HTTP/WS reconciliation, both
  panels and root metadata updating, no `Reply` action on panel root or Replies); older-Reply
  pagination with loading/error/`Try again` states and chronological prepend without duplicates,
  plus initial Thread loading/error/empty states; and a DM Thread opened and replied to from the
  sidebar/DM view that re-fetches its Thread page after a forced reconnect (workerd stopped and
  restarted while offline) to recover a Reply missed while offline, keeps DM header/root metadata
  consistent, and continues receiving live Replies with no duplicates. All applicable runs assert
  no third-party requests, failed requests, or unexpected console errors.
- `test/browser/edits-and-deletes.spec.ts` — Chromium coverage for ticket 12: inline edit
  validation (empty and over-10,000 bodies blocked client-side without a PATCH), Save/Cancel,
  edited marker with timestamp/title, no history UI, inline delete confirmation with Cancel, and
  content-free inert Tombstones persisting across reload with position preserved; live edits and
  Tombstones across two browser contexts plus a forced reconnect (workerd stopped and restarted
  while offline) recovering an edited root, a deleted Message, a Reply Tombstone, updated Thread
  counts/last-reply metadata, and a root Tombstone with `View thread` and closed Replies; Admin
  public-Channel `Delete`-only moderation versus no Admin controls in private Channels or DMs
  (author-only controls and cross-context edits/Tombstones in those Conversations); and Thread
  panel Reply edit/delete (live between contexts), root deletion from the panel keeping Replies
  readable with the composer replaced by a closed-Replies note, Reply deletion updating root
  counts/last-reply metadata, Tombstone placeholders with no actions, and `View thread` reopening
  a root Tombstone whose live Replies are all deleted.
- `test/browser/attachments.spec.ts` — Chromium Attachment coverage: upload progress (a held
  upload showing progress and a disabled `Uploading…` Send button), controlled `500` upload failure
  with `Retry` and same-key re-upload, removing a pending uploaded file, Attachment-only Channel
  send with an inline PNG preview loading and surviving reload, a non-image download card showing
  original filename/content type/size with real download bytes and filename, client-side 25 MB,
  empty-file, and 10-file count errors, Thread Reply and DM Attachments with preview and download
  card, deletion removing the card and denying download (`404`), and member/non-member access
  boundaries across browser contexts; all with no third-party requests, failed requests, or
  unexpected console errors.
- `test/browser/reactions.spec.ts` — Chromium coverage for ticket 14: built-in Unicode picker
  open/Escape/focus-return and mobile-viewport containment; adding reactions from the picker grid
  and by clicking chips; free-entry validation for arbitrary Unicode emoji outside the grid (clear
  inline error and no chip on invalid text, error clearing on edit, Enter and `Add` submission,
  whitespace trim, live cross-context chip/count/who-reacted, toggle-off through the same path,
  Escape focus return, and mobile layout); counts, pressed state, accessible who-reacted names/tooltips, and
  viewer-specific presentation; multiple distinct emoji including multi-codepoint `❤️`; picker
  toggle-off; own-removal leaving another Member's same-emoji Reaction; live cross-context updates
  and reload persistence; DM root and Thread-panel Reply Reactions with live two-context updates,
  independent root/Reply summaries, and reload recovery; Tombstone clearing and absence of Reaction
  controls; public-Channel non-member join affordance with no Reaction UI; private-Channel and DM
  non-participant unavailable states with no Reaction UI; Admin no-removal behavior (clicking
  another Member's chip adds Admin's own, second click removes only Admin's); and a controlled
  failed add with inline alert, disabled controls/`Saving…` pending state, and Retry reusing the
  same emoji; plus a forced connection drop (workerd stopped/restarted while Bob is offline)
  recovering removed and added root/Reply Reactions in both the main timeline and an open Thread
  panel on reconnect, followed by live cross-context updates. All runs assert no third-party
  requests, failed requests, or unexpected console errors.
- `test/browser/read-state.spec.ts` — Chromium coverage for ticket 15: sidebar unread badges
  appearing for another Member's root in both tabs of the recipient, staying while neither tab
  views the Channel, clearing when a tab opens it, and syncing the cleared state to the other tab;
  live root arrival while the Channel is open marking read automatically; Thread root unread Reply
  indicators for participants (and none for non-participants), clearing in both tabs when the Thread
  opens, reappearing live on a new Reply without inflating Conversation unread/sidebar badge, and
  clearing again when the Thread reopens; no marking while a simulated hidden page is open and
  marking on visibility return (verified through read-request observation); join-initialized
  Channel history shown without unread while a newer Message is unread and all history remains
  visible; and new-DM creator-read/recipient-unread badges clearing when the recipient opens the
  DM, reappearing live while away, and never showing for the creator.
- `test/browser/formatting-and-mentions.spec.ts` — Chromium coverage for ticket 16:
  rendered Markdown formatting (bold/italic/strikethrough/inline code, fenced code, blockquote,
  safe external and `mailto` links with `target="_blank"`/`rel` attributes) and readable plain
  text; DOM safety for raw HTML/script/img/iframe/embed content, unsafe link schemes (no
  `javascript:`/`data:` anchors, labels shown as plain text, no execution or injected elements),
  literal image syntax, and malformed markup with no partial formatting or horizontal overflow on
  mobile; structured mention chips versus plain unknown/non-member Handles in Channel roots and
  Replies and DM roots and Replies (chip Handle/user-ID attributes and display-name tooltip);
  live and inline-edit Mention reconciliation, removal of all Mentions, content-free Tombstones
  without chips or actions, and preserved edit/delete controls; and accessible Handle autocomplete
  in Channel, new-DM, and Thread Reply composers (eligible Member list, non-member and reserved
  exclusions, `aria-expanded`/`aria-controls`/`aria-activedescendant`, ArrowDown/Enter insertion,
  Escape close, click insertion, trailing space/plain-text insertion, Enter-to-send after
  selection, sent chips, and reload persistence).
- `test/browser/mentions.spec.ts` — Chromium coverage for ticket 17: Mentions loading/error/retry
  and empty states; live root and Reply Mention arrival on an open Mentions view with sidebar and
  Mentions navigation badges; rendered body/mention chips, author, Conversation context, Thread
  context, timestamps, and unread/read styling; root Mention links opening the Conversation and
  clearing root Mention/Conversation unread while Reply Mentions stay unread; Reply Mention links
  deep-linking to `?thread=<rootMessageId>` and opening the Thread panel; fresh direct load of a
  Thread deep link after reconnect; 51-Mention paging with a visible older-loading state and a
  mobile viewport without horizontal overflow; live edit add/remove and delete of mentioning
  Messages across two tabs; mention-created Thread participation indicators (earlier Reply read,
  mentioning Reply unread) clearing when the Thread opens and syncing read state to the other tab
  still on Mentions; DM Mentions (context, badges, opening clears across tabs); and reconnect
  recovery of Mentions, badges, and DM creation missed while offline.
- `test/browser/release-smoke.spec.ts` — Chromium coverage for ticket 19's cross-feature V1
  journey and release gaps: (1) the complete journey in two browser contexts — first-run setup
  from the startup-log setup token, Admin invite creation and second-context acceptance, public
  Channel creation and directory join, live Messages between contexts without reload,
  Thread/Reply with root reply-count/last-reply metadata, Reaction picker add/remove with counts
  and who-reacted, composer Handle autocomplete plus Markdown/mention rendering, unread and
  Mention sidebar badges, the Mentions view unread/read states and Conversation/`?thread=` deep
  links clearing indicators, image/file Attachment upload with inline preview and real downloads
  (filenames and exact bytes), private-Channel non-member isolation (including an unresolved
  non-member `@handle`), and a mobile-width shell/composer send with no horizontal overflow; (2)
  DM parity and Thread deep links on `/dm/:conversationId` and `/` — DM and `#general` Reply
  Mentions, read/unread clearing, shareable/reloadable `?thread=` URLs, closing clearing the
  query, and browser Back/Forward restoring open/closed Thread state; and (3) reconnect
  reconciliation after a forced offline drop — another session's read, an edit, a delete, a
  Reaction, a root Mention, and a Reply Mention are reconciled on reconnect with correct unread,
  Mention, and Thread-root indicators. All runs assert no third-party requests, failed requests,
  or unexpected console errors.
- `scripts/smoke-production.mjs` — production image, Compose/container hardening, Caddy TLS/ingress,
  compression, `/ws` rejection and authenticated realtime delivery through Caddy, streamed
  Attachment uploads and inline-image/attachment downloads through Caddy with bytes round-tripped
  through local R2 and `nosniff`/disposition checks, unauthenticated download `401` and
  cross-origin upload `403`, cross-feature chat through Caddy (invite/second Member, Markdown and
  Mention source plus structured Mention, live Message/Reaction/read-state events, Reaction
  counts/who-reacted, Conversation and Thread read/mention clearing, private-Channel non-member
  isolation), JSON logs and header stripping with no Attachment filename/body canaries, active
  health checks and failover (including the `files` check in `/api/health`), and `/data` persistence
  across a graceful restart including local R2 files and a post-restart Attachment download (run
  with `pnpm smoke:production`).
- `scripts/backup.mjs`, `scripts/restore.mjs`, `scripts/lib/backup.mjs`, `scripts/lib/ops.mjs`, and
  `scripts/test-backup-restore.mjs` — host-side quiesced backup, restore with rollback, pure
  backup/retention/manifest helpers, and the operational backup/restore test (including a second
  Member's restored read state, Reactions, Mentions, and mention-created Thread participation
  from migrations 9–12; run with `pnpm test:backup-restore`; see
  [Backups, restore, and upgrades](#backups-restore-and-upgrades) and
  [docs/deployment.md](docs/deployment.md#backups)).

## Project layout

```
src/
  shared/                    pure helpers shared by worker, web, and tests
    validation.ts            field rules; setup, sign-in, profile, password-change, invite, Workspace, member, Channel, Message composition, Attachment ID, edit, Reply, DM, read-position, and reset validation
    attachments.ts           Attachment limits, upload/download protocol helpers (filename header, media type, inline classification, Content-Disposition, byte formatting), expiry/maintenance arithmetic, client candidate validation
    markdown.ts              dependency-free safe Markdown-subset parser/sanitizer (bold, italic, strike, inline/fenced code, blockquotes, safe http/https/mailto links, inert raw HTML and literal image syntax) and @handle tokenization
    mentions.ts              reserved mention words, direct-mention extraction from parsed Markdown, composer query detection, eligible-candidate filtering, plain-text @handle insertion, Mentions-view cursor/page-query parsing, and root-excerpt formatting
    messages.ts              Message pagination cursor/limit parsing, sequence slicing, idempotency compatibility (including ordered Attachment lists), client key generation
    threads.ts               Thread summary helpers (empty summary, strict shape validation, versioned merge, reply-count formatting), Conversation Thread deep-link path/query helpers
    reactions.ts             Unicode Reaction emoji validation rule, picker free-entry trim/validation helper, add-body validation, Reaction summary aggregation/ordering/formatting, strict summary validation, built-in picker emoji grid
    read-state.ts            pure unread arithmetic, monotonic/capped read-position advance, root/Reply/mention Thread participant initial positions, Mention unread derivation and Conversation/Thread Mention counts, read-state ordering, unread label/mention/badge formatting
    realtime.ts              realtime event envelope/parsers/builders (including reaction.updated and single/combined read-state.updated), strict Mention reference validation, close codes/reasons, reconnect backoff, WebSocket URL/upgrade helpers
    dm.ts                    canonical unordered DM participant pairs, participation/counterpart helpers
    dm-routes.ts             /dm/new + /dm/:conversationId SPA paths and parser
    avatar.ts                deterministic initials + handle-derived color
    api.ts                   API response types, invite/reset/member/Workspace/Channel/Conversation/DM/Message/Thread/edit-delete/Attachment/Reaction/read-state/Mention and Mentions-view responses, capabilities
    invite-link.ts           /invite + /admin/invites paths and URL-fragment token helpers
    reset-link.ts            /reset path and URL-fragment reset-token helpers
    admin-routes.ts          /admin/members + /admin/workspace SPA paths
    channel-routes.ts        /channels + /channels/:slug paths and slug parser
  worker/                    Worker + Workspace Durable Object (TypeScript)
    index.ts                 Worker entry; exports default fetch and Workspace DO class
    app.ts                   Worker-first routing (/api, /ws, /assets)
    routes/health.ts         GET /api/health (Worker, Workspace DO, SQLite, R2 files probe)
    routes/setup.ts          GET/POST /api/setup
    routes/auth.ts           login, logout, GET/PATCH /api/auth/me, password change
    routes/invites.ts        POST /api/invites/inspect and /api/invites/accept
    routes/admin-invites.ts  Admin GET/POST /api/admin/invites and DELETE /api/admin/invites/:id
    routes/password-resets.ts POST /api/password-resets/inspect and /api/password-resets/accept
    routes/workspace.ts      GET/PATCH /api/workspace and GET /api/members
    routes/admin-members.ts  Admin member list/update and reset-link creation
    routes/channels.ts       Channel directory/create, join/leave, and member list/add/remove
    routes/conversations.ts  GET /api/conversations sidebar summaries
    routes/mentions.ts       GET /api/mentions cursor-paged Mentions view
    routes/attachments.ts    streamed POST /api/attachments upload, GET /api/attachments/:attachmentId download, and Attachment claim error mapping
    routes/messages.ts       GET/POST /api/conversations/:conversationId/messages and PATCH/DELETE /api/messages/:messageId
    routes/reactions.ts      POST /api/messages/:messageId/reactions and DELETE /api/messages/:messageId/reactions/:emoji
    routes/read-state.ts     POST /api/conversations/:conversationId/read and POST /api/conversations/:conversationId/threads/:rootMessageId/read
    routes/threads.ts        GET Thread page and POST Thread Reply endpoints
    routes/dms.ts            POST /api/dm/:recipientUserId/messages
    routes/realtime.ts       GET /ws authentication/Origin gate and DO upgrade forwarding
    realtime/hub.ts          hibernatable socket accept, access-checked per-viewer message created/updated/deleted and reaction.updated fanout, per-User and targeted read-state.updated fanout (Conversation/Thread unread + Mention counts, combined Thread+Conversation reads, non-participant release states), Conversation fanout, revocation closes
    realtime/upgrade.ts      shared /ws method, upgrade, and Origin validation
    realtime/socket-tags.ts  User/session socket tag encoding and parsing
    config.ts                APP_URL origin/links (setup/invite/reset), cookie Secure, all throttling config, Attachment pending TTL and cleanup sweep config
    rate-limit.ts            pure fixed-window rate-limit arithmetic
    security/tokens.ts       opaque tokens/IDs, base64url, SHA-256 hashing, constant-time compare
    security/password.ts     PBKDF2-HMAC-SHA-256 hashing/verification, parameter encoding, dummy verification
    auth/session.ts          session expiry/rolling helpers and cookie build/parse
    auth/invite.ts           invite lifetime, expiry, and status derivation helpers
    auth/password-reset.ts   password-reset lifetime, expiry, and status derivation helpers
    auth/admin.ts            Admin-only request authentication guard
    auth/origin.ts           same-origin guard for state-changing requests
    auth/request.ts          cookie session authentication (identity + session id) for protected routes
    auth/presentation.ts     identity → public session response mapping
    domain/setup.ts          setup state, attempt gate, atomic completion transaction
    domain/auth.ts           session validation/sign-in/revocation, display-name + password changes, identity reads
    domain/invites.ts        invite create/list/revoke/inspect/accept transactions and validation
    domain/password-resets.ts reset create/inspect/accept transactions, revocation, session cleanup
    domain/members.ts        Admin member list/update (last-Admin guard, deactivation/reactivation), picker directory
    domain/channels.ts       Channel directory/create, join/leave, member list/add/remove, `#general` rules
    domain/conversation-access.ts Channel membership and DM participant access resolution, plus Conversation audience lookup for public-Channel moderation
    domain/messages.ts       root Message list/send, author edit/delete transactions, content-free Tombstones, public-Channel moderation, derived versioned Thread metadata, Reaction summary reads, viewer-specific Thread indicator fields, and structured Mention reads on Message DTOs, Mention insert on send, root-author and mention-based Thread participation, Mention-change deltas, Attachment claim/read wiring, idempotency, sequences, last-activity lookup
    domain/reactions.ts      Reaction add/remove transactions (access re-check, Tombstone rejection, idempotent tuple semantics, own-only removal, reactions_version bump)
    domain/attachments.ts    pending upload metadata, uploader-owned claim validation/atomic claim, Message Attachment reads, download authorization, Tombstone removal, expiry and cleanup-queue bookkeeping
    domain/attachment-cleanup.ts deterministic queued-R2 object deletion helper (failed keys retained for the next alarm sweep)
    domain/mentions.ts       direct-Mention resolution (active Member + current Conversation access inside the Message transaction), send insert, timestamp-preserving edit reconcile with added/removed deltas, Tombstone removal, and batched Mention reads for Message DTOs
    domain/mention-participation.ts mention-created Thread participation lifecycle: initialize at mentioning Message − 1, reconcile added/removed Mentions, release mention-only participants while preserving authors/other Mentions/advanced positions
    domain/mention-view.ts   GET /api/mentions domain query: SQL access/Tombstone filtering before paging, cursor/limit paging, Conversation/Thread context assembly, canonical viewer-specific Messages, and derived unread state
    domain/read-state.ts     Conversation read positions, Thread participation/read positions, derived unread root/Reply/Mention counts, read advances, combined Thread-read Conversation state, and join/DM initialization helpers
    domain/message-relations.ts edit/delete lifecycle hooks: removes Attachment metadata and queues R2 cleanup, clears Reaction rows, and clears/reconciles structured Mention rows and mention-based Thread participation inside the Message transaction
    domain/threads.ts        Thread page reads with viewer threadState (Tombstone placeholders, Tombstoned-root reads), root validation and Tombstone Reply rejection, Reply send/idempotency/sequence/Thread-version transactions, Reply-author and mention-based Thread participation, structured Mention resolution on Replies
    domain/dms.ts            1:1 DM first-Message creation/send transactions, fixed pair lookup, idempotency, creator read-position initialization
    domain/conversations.ts  sidebar Conversation summaries for joined Channels and existing DMs with derived unread root and Mention counts
    domain/workspace.ts      Workspace read/rename transactions
    domain/rate-limit.ts     persisted fixed-window buckets for every throttled endpoint
    static-assets.ts         /assets/*: immutable caching, 404 for missing hashed assets
    workspace.ts             Workspace DO: single writer, SQLite, migrations, setup/auth/invite/member/reset/Channel/Conversation/Message/Thread/DM/edit/delete/Reaction/read-state/Mentions RPCs, Attachment RPCs and Durable Object maintenance alarm (pending expiry and retried R2 cleanup), hibernatable WebSocket handlers and post-commit fanout/revocation closes (including read-state and mention-count events)
    migrations.ts            versioned migration definitions + pure migration planner (migration 8: attachments + attachment_cleanup; migration 9: message_reactions + messages.reactions_version; migration 10: conversation_read_positions + thread_participants with backfill; migration 11: message_mentions; migration 12: message_mentions_user_created_idx + mention-participant backfill)
    http.ts                  structured JSON responses/errors, bounded JSON body parsing
    env.ts                   Env bindings (including local R2 FILES) + Workspace instance name
    logging.ts               safe JSON application logging + request/error wiring
  web/                       React + Vite SPA (root for Vite)
    index.html, main.tsx, App.tsx, router.ts, api.ts
    SetupPage.tsx, SignInPage.tsx, InvitePage.tsx, ResetPage.tsx, AdminInvitesPage.tsx,
    AdminMembersPage.tsx, AdminWorkspacePage.tsx, ChannelDirectoryPage.tsx, ChannelPage.tsx,
    ChannelTimeline.tsx (Channel adapter), ConversationTimeline.tsx (shared Channel/DM timeline and
    composer), DirectMessagePage.tsx, NewDirectMessagePage.tsx, ChannelMembersPanel.tsx,
    MemberPicker.tsx, MentionsPage.tsx (Mentions view: states, cursor paging, Conversation/Thread
    context, Markdown/mention rendering, read/unread styling, Conversation and Thread deep links,
    live reloads/read-state patching/reconnect), mention-list-state.ts (pure live read-state
    application to loaded Mentions), AppShell.tsx (sidebar unread/mention-count badges, Mentions
    navigation indicator, Thread deep-link routing),
    ProfileDialog.tsx, realtime.tsx (one WebSocket per tab, reconnect/auth re-validation, event
    subscription), MessageItem.tsx (shared Message/Thread metadata rendering, unread Reply
    indicator for participants, edited markers, inline edit/delete controls and confirmation,
    Tombstone placeholders, safe Markdown/mention-chips rendering, Reaction bar placement,
    Attachment previews/cards), ReactionBar.tsx (Reaction
    chips/counts/who-reacted, own toggle, pending/error/Retry states), EmojiPicker.tsx (built-in
    Unicode emoji picker dialog with fixed grid plus labelled any-emoji free entry and inline
    validation), MessageAttachments.tsx (inline safe-raster previews with
    loading/error fallback and download cards), AttachmentComposer.tsx (Attach files picker,
    per-file progress, Retry/Remove, and limit errors), use-attachment-drafts.ts (client upload
    queue, validation, progress, retry, remove, reset), ThreadPanel.tsx (root + Replies, older-Reply
    paging, optimistic Reply composer with Attachments and Reaction bar, Reply edit/delete,
    Tombstone placeholders, closed Replies for Tombstoned roots, live Replies and Reactions),
    MarkdownBody.tsx (safe Markdown subset rendering and structured mention chips from the parsed
    AST with no raw HTML), MentionAutocomplete.tsx (Conversation-scoped eligible Member loading,
    accessible Handle suggestion listbox, caret-token detection, and plain-text @handle insertion),
    timeline-state.ts (pure timeline merge/reconcile helpers, content-freshness/Tombstone rules,
    versioned Thread metadata, Reaction `reactionsVersion` merging, Mention reconciliation,
    frontier-based gap detection),
    conversation-state.ts (pure sidebar ordering/event application, read-state unread updates),
    thread-viewer-state.ts (pure viewer-specific root indicator overlay ordered by read state,
    including participant release/re-mention), router.ts (pathname + query router for `?thread=`
    deep links),
    use-read-marker.ts (visibility-gated, debounced, monotonic auto-read marking for open
    Conversations and Threads), styles.css, public/favicon.svg
test/
  harness/                   black-box app harness (app lifecycle incl. fixed-port restart, HTTP, WS, realtime event helpers, logs, polling, IDs, setup, invites, members/resets, channels, messages with Mention validation, reactions, edits/deletes, threads, dms, read-state boundaries, Mentions view helpers, attachments upload/download helpers)
  unit/                      pure-function unit tests (including markdown, mentions, mention cursors/excerpts/unread derivation, Mentions live read-state, read/unread arithmetic, read-state ordering/formatting, viewer indicator overlay, and in-memory SQLite migration backfill evidence for migrations 10 and 12)
  integration/               running-app boundary tests (+ api-types, data-dir scan helpers)
  browser/                   Playwright Chromium smoke, setup/shell, sign-in/profile, invites, members/reset, channels, messages, dms, realtime, threads, edits/deletes, attachments, reactions, formatting/mentions, read-state, mentions, and cross-feature release-smoke tests
  global-setup.ts            builds the app before Vitest runs
scripts/
  build.mjs                  Vite SPA build + esbuild Worker bundle
  check-dev-stack.mjs        verifies a running Compose dev stack through the Vite port
  smoke-production.mjs       production image/Compose/TLS/logs/health + cross-feature chat smoke
  backup.mjs                 host-side quiesced backup: stop workerd, copy /data + config + image metadata, restart, promote weekly, retain 7 nightly + 4 weekly
  restore.mjs                host-side restore: verify snapshot, restore config + /data (65532:65532), start pinned image, verify health, roll back on failure
  test-backup-restore.mjs    operational backup/restore/retention/failure drill against the real production stack (including migration 9–12 read-state/Reaction/Mention/Thread data)
  lib/backup.mjs             pure backup date/ISO-week/naming/promotion/retention/manifest/JSONC/Worker-layout helpers
  lib/backup.d.mts           type declarations for scripts/lib/backup.mjs used by the unit tests
  lib/ops.mjs                host operations helpers (Docker/Compose, config capture, snapshot verification, restore helper, health)
docker/dev.Dockerfile        development image (Node 26 + pnpm + pinned workerd + esbuild)
docker/production.Dockerfile multi-stage production image (Node 26 build + pinned workerd runtime)
docker/Caddyfile             production TLS ingress, compression, JSON logs, active health checks
compose.dev.yaml             containerized development stack (workerd watch + Vite HMR)
compose.yaml                 production stack (hardened workerd + Caddy on private networks)
wrangler.jsonc               production-style workerd config (built assets, no_bundle)
wrangler.dev.jsonc           development workerd config (TypeScript main, watch-mode bundling)
env/development.env          development bindings passed to workerd with --env-file
env/production.env.example   production configuration template (copy to gitignored env/production.env)
env/backup.env.example       host-side backup/restore settings template (copy to /etc/team-chat/backup.env)
deploy/systemd/              team-chat-backup.service + team-chat-backup.timer templates (daily 03:00 host time)
docs/deployment.md           production deployment, TLS, hardening, logging, backups, restore, and upgrades
docs/release-notes.md        V1 release notes: verified commands/results, pinned versions, migration state, cross-feature audit/fixes, limitations, and deferred/out-of-scope list
```

## Development status and V1 release

Team Chat V1 (tickets 01–19) is complete. In scope for tickets 01–19 and done here: containerized Vite HMR + workerd watch development stack,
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
errors, and mobile layouts). Ticket 06 adds migration 4 (`password_resets`, hashed single-use 7-day
tokens with derived statuses), Admin-only Member listing (email, role, status, timestamps,
Avatars, reset metadata), role promotion/demotion with immediate authorization and last-active-Admin
protection, Membership deactivation/reactivation with immediate all-session and pending-reset
revocation and preserved identity, Admin password-reset link generation and public
inspection/acceptance with all-session revocation and generic failures, Workspace rename, the
email-free active-only Member directory and reusable accessible `MemberPicker`, the `/admin/members`
and `/admin/workspace` Admin screens, the public `/reset` page (also usable by signed-in visitors),
deployment-configurable reset/Admin-member/Admin-Workspace throttling, and the corresponding unit,
black-box integration, and Chromium browser coverage. Ticket 07 adds public and private Channels
without a schema change (migration 2 already provides `conversations`, `channels`, and
`channel_members`): the public Channel directory with joined state, Channel
creation with normalized unique lowercase slugs, reserved `general`, immutable visibility, and
unsupported-control rejection, atomic Conversation/Channel/creator membership with auto-join,
idempotent public join and leave, `#general` join/leave/member-change refusals, Channel member
listing (active Members only, email-free), member add/remove including self, immediate access loss
on removal, private Channel hiding with byte-identical not-found responses for non-members
(including Admins), Admin-as-Member boundaries, `GET /api/conversations` sidebar summaries with
future-proof last-activity/unread fields, the `/channels` directory and `/channels/:slug` Channel
views with the reusable MemberPicker, read-only `#general` members, join affordances for public
non-members, generic inaccessible-Channel denial, sidebar updates, and the corresponding unit,
running-app, and Chromium browser coverage. Ticket 08 adds migration 5 (`messages` with
per-Conversation sequences, per-author idempotency keys, future-proof Thread/edit/delete columns,
indexes, and immutability/no-delete/root-reference/monotonic-sequence triggers), Conversation
access resolution shared with future DM/Thread surfaces, `GET`/`POST
/api/conversations/:conversationId/messages` with newest-first sequence-cursor pagination
(default 50, cap 100), `201` creation, `200` idempotent replays, `409` key-reuse conflicts,
concurrent-send serialization, 10,000-code-point body validation, `lastActivityAt` in Conversation
summaries, the `ChannelTimeline` component and composer with optimistic sending, same-key retry,
older-Message pagination, loading/empty/error/retry states, access-loss and revoked-session
handling, sidebar last-activity display and refresh, Message body/client-key-free logging, and the
corresponding unit, running-app, and Chromium browser coverage (including controlled failure/retry
and a 52-Message pagination flow). Ticket 09 adds migration 6 (`dm_conversations` with a fixed,
unique unordered participant pair, exactly-two-participants structure, and immutability/no-delete
triggers), pure DM pair/route/validation helpers, `POST /api/dm/:recipientUserId/messages` for
atomic first-Message DM creation with idempotent retries, key-conflict handling, self/group/inactive
recipient rejection, and concurrent-pair resolution, DM participant-only access through the shared
Conversation access helper (byte-identical not-found for non-participants including Admins and
preserved history across participant deactivation), existing DMs in `GET /api/conversations` with
email-free counterpart data and `lastActivityAt`, the sidebar Direct messages section and New
message picker, the `/dm/new` and `/dm/:conversationId` UI built on the shared
`ConversationTimeline`, and the corresponding unit, running-app, and Chromium browser coverage
(including a second browser context, picker self-exclusion, empty-compose no-op, same-key retry,
and non-participant/Admin denial). Ticket 10 adds the authenticated realtime WebSocket on `/ws`
hosted by the Workspace DO with hibernatable tagged sockets, strict method/upgrade/Origin/session
rejection before upgrade, access-checked `message.created` and per-User `conversation.updated`
fanout after commits (including DM creation and Channel membership changes), best-effort
`session.revoked` notices plus `4001`/`4002` close codes and socket closure for logout, password
change/reset, sign-in rotation, and deactivation, and no event replay log. The SPA keeps one
WebSocket per tab, reconnects with bounded exponential backoff and jitter, re-fetches auth state,
Conversation summaries, and active history, returns to sign-in on revocation, applies live sidebar
updates, and reconciles incoming Messages with optimistic sends and pagination. Dev-stack checks
and the production smoke verify `/ws` proxying, and the smoke completes setup and receives a live
`message.created` event over an authenticated WebSocket through Caddy. Unit, running-app, and
Chromium coverage is included. Ticket 11 adds single-level Threads and Replies in Channels and DMs
without a migration (reusing migration 5's `root_message_id`, index, and triggers): pure Thread
summary/validation helpers, `GET /api/conversations/:conversationId/threads/:rootMessageId` and
`POST …/threads/:rootMessageId/replies` with shared Conversation access, strict root validation
(unknown/Reply/foreign roots all `404 thread_not_found`), shared per-Conversation sequences,
idempotent replay/conflict rules across root-vs-Reply targets, cursor pagination across
non-contiguous Reply sequences, derived root Thread metadata (`replyCount`, `lastReplyAt`,
`lastReplyAuthor`) on main-timeline roots, Thread roots, root send/DM responses, and realtime
events, `latestSequence` on root/Thread list responses, and `rootThread` metadata on live Reply
`message.created` events (no new event type). Replies never appear in main timelines, never change
root ordering, and never update Conversation `lastActivityAt` or DM order. The SPA adds a Reply
affordance and reply-count/last-reply metadata on roots, an inline `Thread` panel with root +
chronological Replies, older-Reply pagination, optimistic Reply send with same-key Retry,
loading/empty/error states, live Replies updating both the panel and root counts, and reconnect
re-fetch; `isNewerSequenceGap`/`mergeFetchedNewestPage` were reworked around the observed
Conversation frontier and non-contiguous root/Reply sequences. Unit, running-app, and Chromium
coverage is included. Ticket 12 adds author-only Message editing (`PATCH
/api/messages/:messageId`, overwriting body/`editedAt` with no history and preserved
identity/sequence/Thread relation), content-free Tombstones (`DELETE /api/messages/:messageId`)
with author-anywhere and public-Channel Admin moderation but no private-Channel or DM Admin
override, migration 7 (`messages.thread_version`), Thread metadata derived from non-Tombstone
Replies with versioned client merging (deleting a Reply can lower `replyCount` and move last-reply
metadata; Tombstoned roots keep their Threads readable), `message.updated`/`message.deleted`
  realtime events with `rootThread` and access-checked fanout, the `message-relations.ts` cleanup
seam for later Attachment/Reaction/Mention tickets, inline edit/delete/Tombstone UI in the main
timeline and Thread panel (edited markers, confirmation, closed Replies for Tombstoned roots,
`View thread` when all live Replies are deleted), and unit, running-app, and Chromium coverage.
Ticket 13 adds Attachments end to end: the `FILES` local R2 binding in both workerd configs,
migration 8 (`attachments` metadata with pending/attached state, opaque object keys, ownership,
Conversation/Message links, 0–9 positions, expiry, and immutability/claim/target/10-cap triggers,
plus `attachment_cleanup` for pending R2 cleanup), streamed `POST /api/attachments` uploads
(25 MB cap, empty/malformed/unknown-length rejection, percent-encoded filename protocol,
arbitrary types, pending metadata created before streaming, discarded failed uploads) and
`GET /api/attachments/:attachmentId` downloads (Conversation-membership access, generic not-found,
original filename/content type, inline PNG/JPEG/GIF/WebP versus attachment disposition with
`nosniff` and CSP for everything else including SVG/HTML, no public/presigned URLs), 24-hour pending
expiry with Workspace DO alarm sweeps and immediate message-deletion R2 cleanup that retries failed
deletes on the next sweep, atomic 0–10 Attachment claim on root/Reply/DM sends (Attachment-only
Messages, ownership/expired/already-claimed/foreign/too-many errors, ordered-list idempotency,
concurrent claim serialization, no empty DM on failed first claim), `attachments` metadata across
all Message DTO reads and realtime events (no new event type; Tombstones expose `[]`), edit rules
(Attachments immutable; empty edits only for attachment-bearing Messages), Attachment
metadata/R2 deletion on Tombstones (including Reply and Admin-moderated deletes), composer upload
progress/retry/remove and client-side count/size/empty validation, inline image previews with
loading/error fallback and download cards in roots/Replies/Threads/DMs, and unit, running-app,
Chromium, and production-smoke coverage (the smoke uploads/downloads through Caddy and verifies
R2 persistence across a workerd restart). `src/worker/domain/message-relations.ts` is the single
hook where ticket 14 clears Reactions and ticket 16 clears/reconciles Mentions inside the
Message transaction. `test/unit/attachment-cleanup.test.ts` covers failed-R2-cleanup retry
deterministically because R2 object state is not asserted directly at the running-app boundary.
Ticket 14 adds Message Reactions: migration 9 (`messages.reactions_version` and
`message_reactions` keyed by `(message_id, user_id, emoji)` with Conversation/Message/User
references, indexes, live-Message and immutable-row triggers), a shared single-emoji Unicode
validation rule (multi-codepoint sequences allowed; custom emoji, images, text, whitespace,
control/invisible characters, and overlong values rejected), `POST
/api/messages/:messageId/reactions` and `DELETE /api/messages/:messageId/reactions/:emoji` with
URL-encoded emoji path decoding for active Conversation members on non-Tombstone roots and
Replies in Channels and DMs (idempotent add/remove, multiple distinct emoji per Member,
own-only removal with no Admin removal, `409 message_deleted` on Tombstones), viewer-aware
deterministic Reaction summaries (`reactions`, `reactionsVersion`) on every Message surface and
rendering path, the viewer-specific `reaction.updated` event with access-checked per-User fanout
and per-viewer `message.updated` rebuilds, Reaction clearing in the Tombstone transaction, and
the built-in Unicode picker (fixed grid plus validated any-emoji free entry) plus permission-aware
Reaction bar in the main timeline and Thread panel (counts, accessible who-reacted names, own
toggle, pending/error/Retry states, inert
Tombstones and optimistic entries, no non-member or Admin-removal controls). Unit, running-app,
and Chromium coverage is included. Ticket 15 adds server-side read state and derived unread counts:
migration 10 (`conversation_read_positions`, `thread_participants`, indexes,
monotonic/capped/root-bound triggers, and backfill for existing Channel memberships, DM
participants, and Thread authors), pure read/unread arithmetic, participant initialization, and
read-state ordering helpers, `POST /api/conversations/:conversationId/read` and `POST
/api/conversations/:conversationId/threads/:rootMessageId/read` (monotonic, capped, older
submissions as safe no-ops, non-participant Thread reads as no-ops), derived `unreadCount` in
`GET /api/conversations`, viewer-specific `threadParticipant`/`unreadReplyCount` on root Messages
and `threadState` on Thread responses without changing the shared versioned `ThreadSummary`,
per-User `read-state.updated` fanout delivered only to the affected User's tabs (Conversation root
creation/Tombstone, Thread Reply creation/Tombstone, and explicit reads; per-viewer Message
recomputation for `message.created`/`message.deleted`/`message.updated`/`reaction.updated`),
sidebar unread badges with a mention-indicator slot, participant-only Thread-root unread Reply
indicators, and visibility-gated, coalesced, monotonic auto-read marking for open Conversations and
Threads (load, live Messages/Replies, focus/visibility return, multi-tab sync, reconnect re-fetch,
and restart persistence). Unit (including in-memory migration-backfill evidence), running-app,
Chromium, and production-smoke coverage is included. Ticket 16 adds safe Markdown formatting and structured direct
Mentions: migration 11 (`message_mentions` keyed by `(message_id, mentioned_user_id)` with
Conversation/Message/User references, indexes, live-Message/Conversation-match/active-Member/
immutable triggers), a dependency-free safe Markdown parser/sanitizer
(`src/shared/markdown.ts`) and React renderer (`src/web/MarkdownBody.tsx`) covering bold, italic,
strikethrough, inline code, fenced code blocks, blockquotes, and `http:`/`https:`/`mailto:` links
with inert raw HTML/scripts/embeds/images/iframes and safe `target`/`rel` on links, shared direct
`@handle` token rules (`src/shared/mentions.ts`) with a 2–32 character Handle boundary, email and
code/link/escape exclusion, reserved `@channel`/`@here`/`@everyone` never resolving even when a
Member owns that Handle, and case-insensitive canonical resolution; Mention resolution inside the
send/DM/Reply transactions only for active Members with current Conversation access, Mention
reconciliation on edit and cleanup on Tombstone through `message-relations.ts`, `mentions` on every
Message DTO and realtime event (Tombstones `[]`; no new event type), composer Handle autocomplete
for Channel, new-DM/existing-DM, and Thread Reply composers (eligible Conversation Members only,
accessible listbox and keyboard/click insertion of plain-text `@handle `), Markdown + chips
rendering across Channels, DMs, roots, and Replies, and unit, running-app, and Chromium coverage.
Ticket 17 completes Mentions: migration 12 (`message_mentions_user_created_idx` plus a backfill of
mention-created Thread participants from existing Mention rows at the earliest mentioning Message,
skipping Tombstones and preserving existing positions), derived unread Mention counts on
`ConversationSummary`/`ConversationReadState`/`ThreadReadState` (root Mentions after the
Conversation read position plus Reply Mentions after the Thread participant read position,
Tombstones excluded, never inflating root/Reply unread counts), mention-based Thread participation
for root and Reply Mentions in Channels and DMs (initialized immediately before the mentioning
Message, reconciled atomically on sends, edits, deletions, and Tombstones through the
`message-relations.ts` seam and `mention-participation.ts`; root/Reply authors, other remaining
Mentions, and advanced positions preserved), `GET /api/mentions` (newest-first by Mention time with
a stable cursor, default 50/cap 100, canonical viewer-specific Messages, joined Channel or
email-free DM Conversation context, Reply Thread context, derived unread state, and SQL-level
current-access/Tombstone filtering before paging), targeted per-User `read-state.updated` fanout for
Mention counts and participation (including combined Conversation + Thread states when a Thread read
clears Reply Mention unread, and non-participant Thread states for released participants),
`/mentions` web view (loading/error/retry/empty, cursor paging, Markdown/mention rendering,
unread/read styling, Conversation links, `?thread=` Reply deep links from navigation or fresh load,
live arrival/edit/delete/reaction reloads, read-state patching, reconnect refetch, responsive
layout), sidebar per-Conversation mention-count badges and a total Mentions navigation indicator,
and unit (including migration-12 in-memory evidence), running-app, and Chromium coverage.

Ticket 18 adds host-side operations for the production stack: `scripts/backup.mjs` performs a
quiesced off-hours backup (graceful `workerd` stop with 30s grace, full `/data` copy including
Workspace SQLite and local R2, deployment configuration and rendered Compose capture, pinned image
ID/workerd/Caddy/Node metadata, git commit, quiescence checks, immediate restart in every path, and
cleanup) with snapshot naming (`nightly/nightly-YYYY-MM-DD`, `weekly/weekly-YYYY-Www`), a
SHA-256-verified manifest, Sunday-to-weekly promotion (hard-linked when supported), injected-date
support (`TEAM_CHAT_BACKUP_DATE`/`--date`), and retention to 7 nightly + 4 weekly snapshots.
Failures exit non-zero, restart `workerd`, preserve prior snapshots, and never prune; a destination
inside or containing the live data volume is refused; Caddy certificate volumes are recorded as
excluded/reissuable. `scripts/restore.mjs` lists snapshots, verifies the selected snapshot
completely before touching live state, checks the recorded pinned image (and Caddy/helper images),
restores env/Compose and other configuration to the recorded paths, replaces the whole `/data`
volume with `65532:65532` ownership via a short-lived root helper on the pinned Caddy image (with
transactional rollback of the previous data), starts the same pinned version, waits for health,
verifies ownership and image ID, and rolls back data/configuration/stack on post-replacement
failure; corrupted/partial snapshots and image mismatches are rejected during preflight.
`deploy/systemd/team-chat-backup.{service,timer}` and `env/backup.env.example` provide the daily
03:00 host-time schedule and settings template (a cron equivalent is documented); the upgrade
runbook records pinned versions, requires a verified prior backup and preserved previous image,
covers application-owned SQLite migrations, verification, rollback by restoring the pre-upgrade
snapshot and pinned image, Worker name/state-layout stability, the brief maintenance window, and
optional offsite-copy guidance without a built-in remote backup dependency. `pnpm test:backup-restore`
drives the real scripts against the production stack: seeded Messages, Thread Reply, and
Attachment; destination refusal; an already-stopped-workerd backup that leaves the service stopped;
injected `docker cp` failure; 12 injected-date backups pruning to exactly 7 nightly + 4 weekly (with
a weekly surviving its pruned source nightly) and all retained
snapshots checksum-verified; `docker compose down -v` followed by a full restore verified through
Caddy for health, sign-in, history, Thread Reply, Attachment bytes, config, ownership, and pinned
image; failed-restore rollback with a post-restore live Message; corrupt-snapshot and pinned-image
mismatch rejection; and complete cleanup. `test/unit/backup.test.ts` covers the pure date/ISO-week/
naming/promotion/retention/manifest/JSONC/Worker-layout logic.

Ticket 19 delivers the cross-feature release pass. `test/browser/release-smoke.spec.ts` adds three
Chromium tests against the built SPA served by workerd: the complete V1 journey in two browser
contexts (setup from the startup-log token, Admin invite creation and second-context acceptance,
public Channel creation/join, live Messages, Thread/Reply and root metadata, Reaction add/remove
with counts/who-reacted, composer-autocomplete `@handle` Mention with Markdown rendering,
unread/mention sidebar badges, the Mentions view with Conversation/Thread deep links and
read/unread clearing, image/file Attachment upload and downloads with exact bytes/filenames,
private-Channel non-member isolation, and a mobile-width shell/composer check with no horizontal
overflow); DM parity and Thread deep links on `/dm/:conversationId` and `/` including closing
clearing the query and Back/Forward restoration; and reconnect reconciliation after a forced
offline drop (another session's read, an edit, a delete, a Reaction, a root Mention, and a Reply
Mention). Closing a Thread now clears the `?thread=` query, opening records it, and the router
restores it on Back/Forward; this fixes stale deep-link state after closing a Thread opened from a
Reply Mention. `pnpm smoke:production` gains a tenth cross-feature check through Caddy
(invite/second Member, Markdown/mention source and structured Mention, live
Message/Reaction/read-state WebSocket events, Reaction counts/who-reacted, Conversation and Thread
read/mention clearing, and private-Channel non-member isolation), and `pnpm test:backup-restore`
now seeds a second Member and a second Channel with a Reaction, partial read position, Reply
Mention, and mention-created Thread participation and verifies all of it after restore and
rollback (migrations 9–12 data). Release evidence, pinned versions, migration state (1–12; next
13), cross-feature audit/fixes, known limitations, and the approved deferred list are recorded in
[docs/release-notes.md](docs/release-notes.md).

Post-release code review produced a bounded follow-up pass, now included on the V1 branch:
invite acceptance closes the WebSocket(s) authenticated by a session it rotates out (with an
integration test); `/api/health` reports the R2 `FILES` binding as a fourth check (`files`) using a
non-mutating sentinel `head` probe; the Reactions picker accepts any valid Unicode emoji through a
labelled free-entry field (with inline validation and Chromium coverage); and README/deployment/ADR
documentation is reconciled with the implemented session-cookie rolling contract, the two R2
transport seams, the accepted test-seam exceptions, and the final V1 verification results.

Deliberately not implemented in V1:

- Standalone Threads inbox/follow, mark-unread, per-Message read receipts, typing/presence,
  group/`@channel`/`@here` mentions, and mention notifications beyond the Mentions view and derived
  indicators remain out of v1. Tickets 01–19 are complete (V1): Channel and DM timelines and Thread
  panels cover roots and Replies with safe Markdown, structured mention chips, live creation, edit,
  Tombstone push, Unicode Reactions, read/unread indicators, and the `/mentions` view; Tombstones
  are inert for edits, deletes, new Replies, Attachment claims, Reactions, and Mentions;
  `src/worker/domain/message-relations.ts` is the single Tombstone hook for Attachments, Reactions,
  and Mentions; read state, unread counts, unread Mention counts, and mention-based Thread
  participation are complete for Channels, DMs, and Threads; and the next migration number is
  **13**.
  DMs have no group, self, hide, leave, or close behavior; Channels have no rename, archive, delete,
  topic, description, owner, or Channel-role controls, and there is no private-Channel discovery.
  There is no self-signup, no email delivery/SMTP, no hard User deletion, and no browsable member
  directory or rich profiles; the Admin surfaces are Members, Invitations, and Workspace settings,
  and the profile surface covers only the signed-in User's display name and password. The
  MemberPicker is reused by Channel member adds and DM start; Mention autocomplete uses the same
  active-Member/Conversation-access rules and email-free directory data.
- The full V1 deferred/out-of-scope list (search, email/push notifications, presence/typing,
  huddles, bots/workflows, external guests, native clients, multi-workspace tenancy, read receipts,
  mark-unread, and the other deferred product/operations items from the spec) and the release
  verification evidence are recorded in [docs/release-notes.md](docs/release-notes.md).
