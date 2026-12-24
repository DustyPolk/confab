# Confab

A self-hosted Slack-style chat for a small team, running as one workerd Worker, one SQLite
Durable Object, and a React app, with no external database or services.

**Status:** beta, `0.9.0-beta.1`. Expect rough edges and read [SECURITY.md](SECURITY.md) before
you expose an instance to the internet.

[![Confab demo: sending messages, threads, reactions, search, and dark theme](docs/media/demo.gif)](docs/media/demo.mp4)

A one-minute walkthrough. Select the preview for the full-quality video, or record it again with `pnpm demo:video`.

## Features

- **Workspace and accounts:** one Workspace per deployment, token-gated first-run setup,
  invite-only sign-up with single-use 7-day Invite links, Admin and Member roles, password-reset
  links (also requested by a Member from the sign-in page when email is on), profile editing, and uploaded Avatars. With optional outbound email configured, invites
  are emailed to the invitee, an Admin can resend one, and a "Send test email" button checks the
  settings; without it Admins copy the link and share it themselves. Email is off by default and
  needs an opt-in Compose override, because workerd has no route out otherwise.
- **Channels and DMs:** public and private Channels (`#general` by default), editable Channel
  names and topics, archiving, and direct messages with one person or a group of up to nine. Private
  Channels and DMs are invisible to non-members, Admins included.
- **Messages:** Threads and Replies, inline edits, deletes that leave a Tombstone, Unicode
  Reactions, Drafts kept on the device, and a safe Markdown subset (no raw HTML or embeds).
- **Mentions and unread state:** structured `@handle`, `@channel`, and `@here` Mentions, per-Conversation and per-Thread
  unread indicators, and a `/mentions` view.
- **Threads view:** every Thread you take part in on one page at `/threads`, the newest Reply first, with a badge for
  the ones that have unread Replies.
- **Mark unread:** in the menu of a Message or Reply by someone else. It and everything after it stay unread on
  all your devices until you open the Conversation or Thread again, or send something there.
- **Attachments:** up to 10 files per Message and 25 MB each, with clipboard image paste,
  drag-and-drop, inline image previews, and a Lightbox.
- **Voice messages:** record up to five minutes with the microphone button beside the message box, and listen before you
  send it. Audio files get the same player. Recording needs HTTPS.
- **Polls:** ask a question with 2 to 10 choices, with the chart button beside the message box. Everyone in the Conversation
  sees who voted for what, until and after its author closes it.
- **Slack import:** an Admin can bring the public Channels of a Slack export here, with their Threads and Reactions. Nobody
  sees them before the Admin publishes them. Private Channels, direct messages, and files stay out.
- **Search and navigation:** full-text Message search with `in:`, `from:`, and `has:attachment`
  filters, plus jump-to-message from results, Pins, and Mentions.
- **Later list:** "Save for later" in the menu of any Message or Reply puts it on a private list at `/later`,
  until you mark it done. Nobody else can see that you saved it. "Remind me" alerts you about it at a time
  you choose, up to a year ahead.
- **Scheduled messages:** the clock beside the message box sends your text at a time you choose, up to a year ahead, also
  while your app is closed. Until then only you see it, at `/scheduled`, where you can change it, send it now, or delete it.
- **Favorites:** keep the Channels and direct messages you use most at the top of your sidebar, on all your devices. Only you
  can see them.
- **Pins and notifications:** up to 25 Pins per Conversation, per-Conversation notification
  preferences (`all`, `mentions`, `muted`), tab-title and favicon unread indicators, and optional
  desktop notifications and sound. Confab can be added to a phone's home screen, and with push
  notifications turned on it notifies the phone while closed (off by default).
- **Quiet hours and pausing:** turn your notifications off for a while, or at the same time every day, on all your
  devices. Only you can see it. Your Reminders still arrive.
- **Projects:** each Channel has a Projects tab with Projects made of Tasks, shown as a table, a
  drag-and-drop board, or charts. Tasks have a status, priority, assignee, due date, and description, and
  changes appear live for everyone in the Channel. "Create task" in a Message's menu makes a Task that
  links back to it.
- **Webhooks:** any member of a Channel can make a secret address that lets a script or another tool post
  there: `curl -d '{"text":"Backup finished"}' <address>`. See "Webhooks" in the Channel's "…" menu.
  GitHub's webhooks, and tools that can post to Slack, such as Grafana, Alertmanager, and Uptime Kuma, take
  the address as it is.
- **Bots:** any Member can make a bot in their profile, add it to a Channel, and let a program read, post,
  reply, and react there with the bot's key. A bot is in a Channel only while its maker is. It reads what
  mentions it and the Threads it takes part in, unless its maker lets it read everything.
  [Write a bot](docs/bots.md) in twelve lines, or run the example AI assistant.
- **Notes:** each Channel has a Notes tab with shared pages of headings, lists, to-dos, quotes, and
  code. Members can write in the same paragraph at the same time.
- **Whiteboards:** each Channel has a Whiteboards tab with shared drawings in the
  [Excalidraw](https://github.com/excalidraw/excalidraw) editor. Members draw on one at the same time.
- **Context menus:** right-click, ContextMenu key, Shift+F10, or long-press menus on Messages,
  links, Attachments, sidebar Channels and DMs, and Members, with the browser menu kept in the
  composer, over selected text, and with Shift held.
- **Realtime:** live updates over WebSockets and online Presence.
- **Custom status:** an emoji, a short text, or both beside your name, such as "In a meeting", which can end by
  itself. Set it in your own menu, at the bottom of the sidebar.
- **Custom emoji:** pictures with a name, such as `:party_parrot:`, that any Member can add, for Reactions and in Messages.
- **Link previews:** a card with the title, text, and picture of the page that a Message links to. Off by default, because the server fetches the page.
- **Operations:** Caddy with automatic TLS, hardened production containers, JSON logs, a health
  endpoint, and quiesced backups with verified restores.

See [docs/v1-feature-reference.md](docs/v1-feature-reference.md) for the full API and feature
reference, and the out-of-scope list in [docs/release-notes.md](docs/release-notes.md) for what is
not planned.

## Install

You need Docker with Compose. Nothing else has to be on the machine, and nothing is built there: the
image is downloaded ready to run, for x86-64 and arm64.

```sh
git clone --branch v0.9.0-beta.1 https://github.com/DustyPolk/confab.git
cd confab
scripts/setup.sh chat.example.com you@example.com   # your domain, and an email for the TLS certificate
docker compose up -d
docker compose logs workerd | grep setupToken       # the one-time token for the first Admin
```

Then open `https://chat.example.com/setup` and paste the token. The domain must already point at the
server, with ports 80 and 443 reachable, so that Caddy can get a certificate.

To try Confab on your own computer first, run `scripts/setup.sh localhost` instead and open
<http://localhost/setup>.

**Next:** set up [backups](docs/deployment.md#backups) before people rely on it. To move to a newer
release, follow [Upgrade procedure](docs/deployment.md#upgrade-procedure); each release in the
[CHANGELOG](CHANGELOG.md) has upgrade notes.

## Development quick start

You need Docker with Compose and a few minutes. Open the project folder, then:

```sh
# 1. Start the development stack (the first run builds the image)
docker compose -f compose.dev.yaml up --build

# 2. In another terminal, find the one-time setup URL and token
docker compose -f compose.dev.yaml logs workerd | grep setupToken
```

3. Open <http://localhost:5173/setup>, paste the setup token, and create your Workspace and first
   Admin.
4. Optional: with Node 26+ and `pnpm install` on the host, run `pnpm seed:dev` to fill the
   Workspace with sample teammates, Channels, and Messages.

To stop the stack, run `docker compose -f compose.dev.yaml down`, or add `-v` to also reset to a
fresh first-run state. For a real deployment on a server with HTTPS, see
[docs/deployment.md](docs/deployment.md) and the production section below.

## Project links

- [docs/bots.md](docs/bots.md): write your own bot, or run the example AI assistant
- [docs/deployment.md](docs/deployment.md): production deployment, TLS, backups, and upgrades
- [SECURITY.md](SECURITY.md): supported versions, how to report a vulnerability, and the security model
- [CONTRIBUTING.md](CONTRIBUTING.md): development workflow and tests
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): community standards
- [CHANGELOG.md](CHANGELOG.md): release history
- [LICENSE](LICENSE): MIT

## Pinned toolchain

| Component | Version |
| --- | --- |
| workerd | `1.20261217.1` (npm binary for tests, `cloudflare/workerd` image in production) |
| Caddy | `2.11.9` (production ingress; certificate/ACME state is reissuable and excluded from backups) |
| Node | `26.12.1` Debian trixie slim in containers; host Node 26+ for build/tests |
| pnpm | `12.29.0` (`packageManager` field; `allowBuilds` in `pnpm-workspace.yaml`) |
| React / Vite | `19.3.1` / `8.4.4` |
| TypeScript / Vitest | `7.1.2` / `5.1.2` |
| Playwright (Chromium) | `1.66.1` |
| esbuild | `0.28.2` |

All dependency versions are exact in `package.json` and locked in `pnpm-lock.yaml`.

## Development stack

Prerequisites: Docker Engine with Compose. `compose.dev.yaml` runs two containers built from
`docker/dev.Dockerfile`:

- **workerd** runs the Worker in `--watch` mode with SQLite + local R2 persisted in `dev-data`.
- **web** runs Vite with HMR on `127.0.0.1:5173` and proxies `/api` and `/ws` to `workerd:8787`
  over the private Compose network (`workerd` is not published to the host).

```sh
# Start the development stack (first run builds the image)
docker compose -f compose.dev.yaml up --build

# Watch workerd logs for the first-run setup URL and token (fresh dev volume)
docker compose -f compose.dev.yaml logs -f workerd

# Verify the running dev stack through the Vite port
node scripts/check-dev-stack.mjs   # or: pnpm dev:check
```

Open <http://localhost:5173>. On a fresh volume, workerd logs one JSON line containing `setupUrl`
and `setupToken`; open `<APP_URL>/setup` and submit the token to atomically create the Workspace,
the first Admin, `#general`, and your session. Restarting workerd before setup completes rotates
the token; once setup finishes, setup is permanently closed.

Useful dev commands:

- Reset dev state to first-run setup: `docker compose -f compose.dev.yaml down -v`
- Stop cleanly: `docker compose -f compose.dev.yaml down`
- Run directly on a host with Node 26+ and `pnpm install`: `pnpm dev:worker` and `pnpm dev:web` (Vite binds 127.0.0.1; `VITE_HOST=0.0.0.0` opts in to LAN access)

## Production deployment & operations

The production stack (`compose.yaml`) runs on a single Linux host: Caddy `2.11.9` publishes ports
80/443, manages automatic TLS, attaches security headers, overwrites `X-Confab-Client-Ip` with
`{client_ip}`, writes JSON access logs, health-checks `/api/health`, and proxies HTTP and
WebSockets to a hardened `cloudflare/workerd:1.20261217.1` container (UID/GID `65532`, read-only
root filesystem, `cap_drop: ALL`, named `/data` volume, `0640` read-only env file).

```sh
scripts/setup.sh chat.example.com you@example.com   # writes env/production.env and links .env to it
docker compose up -d                              # pulls the release's image; add --build to run your own changes
docker compose logs workerd | grep "first-run setup required"
pnpm smoke:production                              # optional local TLS + cross-feature smoke
```

### Backups, restore, and upgrades

Backups are host-side and **quiesced**: `scripts/backup.mjs` stops `workerd` (`SIGTERM`, 30s
grace), copies the entire `/data` volume (Workspace SQLite + local R2 Attachment bytes together)
and deployment config, restarts `workerd`, promotes weekly snapshots, and retains **7 nightly + 4
weekly** snapshots. Operations scripts use only Node 26 built-ins plus `docker`/`docker compose`
(no `pnpm install` required on the host).

```sh
sudo CONFAB_BACKUP_DIR=/var/backups/confab node scripts/backup.mjs
sudo env CONFAB_BACKUP_DIR=/var/backups/confab node scripts/restore.mjs --list
sudo env CONFAB_BACKUP_DIR=/var/backups/confab \
  CONFAB_HEALTH_URL=https://chat.example.com/api/health \
  node scripts/restore.mjs --snapshot nightly-2026-12-13
```

`scripts/restore.mjs` verifies manifest checksums, allowlisted config entry names and exact
canonical repository paths, strict Compose `projectName` grammar, safe non-setuid file modes, and a
strict in-memory two-container Compose allowlist before touching disk, restores `/data` with
`65532:65532` ownership, validates health and image identity, and rolls back modified and newly
created files on failure. Systemd templates live in `deploy/systemd/` and
`env/backup.env.example`.

To keep an encrypted copy off the host, list backup destinations (an S3-compatible bucket, Backblaze
B2, Azure, Google Cloud Storage, a restic REST server, or a local path) in `env/backup.env`. The
backup then uploads each snapshot with restic, verifies it, and applies per-destination retention,
without giving the chat server any network route or bucket key. See
[Backup destinations](docs/deployment.md#backup-destinations).

Admins can see on the Workspace settings page when the last backup succeeded and what failed, once
the host is given a status token: [Backup status for Admins](docs/deployment.md#backup-status-for-admins).

See [docs/deployment.md](docs/deployment.md) for the complete deployment, TLS, hardening,
scheduling, restore, and upgrade runbooks.

## Architecture

- **Single-node topology:** Caddy (TLS/edge headers) → workerd Worker (`src/worker/`) → singleton
  Workspace Durable Object (`confab`, SQLite + hibernatable WebSockets) and local R2 `FILES`
  binding (`<data-dir>/r2/`). Worker-first routes are `/api`, `/api/*`, `/ws`, `/ws/*`, and
  `/assets/*`; all other paths serve the built SPA (`dist/web`) with SPA fallback.
- **Persistence:** Versioned SQLite migrations (`1`–`16`, next is `17`) apply automatically inside
  one `transactionSync` at Workspace DO startup. Workspace SQLite (`<data-dir>/confab-Workspace/`)
  and local R2 bytes (`<data-dir>/r2/`) form one indivisible backup unit.
- **ADRs and terminology:** See [GLOSSARY.md](GLOSSARY.md) for canonical domain terms and
  [docs/adr/](docs/adr/) for architectural decisions (`0001`–`0010`: workerd runtime,
  single-Workspace DO, private Conversation isolation, invite-only local auth, local R2 Attachment
  storage, in-DO FTS5 Message search, ephemeral WebSocket Presence, optional outbound email,
  restic backup destinations, and published release images).

### Project layout

```text
src/
  shared/                  Pure types, validation, Markdown/Mention parsing, routes, and protocol helpers
    api.ts                 Shared HTTP API response DTOs and capability derivation
    attachments.ts         Attachment limits, upload/download headers, expiry math
    avatar.ts              Deterministic initials + Handle-derived colors
    dm.ts                  DM participants: canonical pairs and groups, and how a DM is named
    markdown.ts            Linear-time O(N) safe Markdown subset parser & @handle tokenizer
    mentions.ts            Direct @handle rules, autocomplete helpers, Mentions pagination
    messages.ts            Cursor pagination (before/after/around), sequence slicing, idempotency
    one-time-token-link.ts Shared Invite & password-reset fragment link builders/parsers
    reactions.ts           Unicode emoji validation, 50-distinct-emoji cap, Reaction aggregation
    read-state.ts          Shared Mention unread rule, read-advance math, label formatters
    realtime.ts            Realtime frame schemas (incl. Presence, Pins, Notification prefs), backoff
    routes.ts              Unified SPA route constants, builders, jump-to-message params, parser
    search.ts              Safe FTS5 query parser, inline filters, highlight ranges, cursor helpers
    threads.ts             Thread summary helpers and ?thread= deep-link helpers
    validation.ts          Field and payload validators across all endpoints
  worker/                  Worker + Workspace Durable Object (TypeScript)
    index.ts, app.ts       Worker entrypoint and declarative Worker-first dispatcher
    router.ts              Declarative route table with central Origin/method/auth gates
    http.ts, http-body.ts  Streaming byte-capped JSON reader, session/Admin guards, canonical errors
    http-security.ts       Centralized baseline security headers and response-kind CSP policy
    config.ts, env.ts      Authoritative Abuse-Control policy table, IPv6 /64 canonicalizer, quotas
    logging.ts             Allowlist-only JSON stdout logger (requests, health, Workspace DO, setup)
    migrations.ts          Versioned SQLite migrations (1–16) and migration planner
    do-effects.ts          Unified DO SQLite transaction and post-commit side-effect runner
    static-assets.ts       /assets/* immutable 200-only caching, SPA HTML CSP, SVG sandbox CSP
    workspace.ts           Workspace DO RPCs, maintenance alarm, and WebSocket hibernation hooks
    auth/                  Interval-rolled session cookies, one-time-token lifecycle, DTO builders
    security/              PBKDF2-HMAC-SHA-256 password hashing and 256-bit random/SHA-256 tokens
    storage/attachments.ts Single local R2 containment module (put/get/delete/head probe/cleanup)
    realtime/              Single-pass upgrade & memoized fanout hub, ephemeral Presence, 1008 close
    routes/                Declarative HTTP and /ws route handlers
    domain/                Transactional SQLite domain modules (auth, avatars, channels,
                           conversation-access, conversations, dms, invites, local-r2, members,
                           mentions, mention-view, message-relations, messages, password-resets,
                           pins, rate-limit, reactions, read-state, search, search-index, setup,
                           sql-batch, threads, workspace)
  web/                     Self-contained React + Vite SPA
    App.tsx, AppShell.tsx  Top-level router, navigation shell, sidebar badges, Quick Switcher
    opened-conversations.ts  The Conversations this tab keeps in memory
    conversation-sync.ts   Anchored-window Conversation/Thread sync engine, Jump to latest, retry
    sidebar-sync.ts        Sidebar store with Notification preference folding & alertUnreadCount
    presence-store.ts, user-identity-store.ts, browser-alerts.ts, browser-alerts-dom.ts
    MessageStream.tsx, ConversationTimeline.tsx, ThreadPanel.tsx, ConversationPinsPanel.tsx
    MessageItem.tsx, MarkdownBody.tsx, ImageLightbox.tsx, ChannelTopicDialog.tsx
    NotificationPreferencePicker.tsx, SearchPage.tsx, QuickSwitcher.tsx, AvatarCropper.tsx
    MentionAutocomplete.tsx, MessageAttachments.tsx, AttachmentComposer.tsx, composer-media.ts
    ReactionBar.tsx, EmojiPicker.tsx, UserAvatar.tsx, MemberPicker.tsx, ProfileDialog.tsx
    SetupPage.tsx, SignInPage.tsx, InvitePage.tsx, ResetPage.tsx, MentionsPage.tsx
    ChannelDirectoryPage.tsx, ChannelPage.tsx, ChannelMembersPanel.tsx, DirectMessagePage.tsx, NewDirectMessagePage.tsx
    AdminInvitesPage.tsx, AdminMembersPage.tsx, AdminWorkspacePage.tsx
    api.ts, realtime.tsx, router.ts, transport.ts, use-attachment-drafts.ts, use-conversation-pins.ts, use-read-marker.ts
scripts/                   Build, dev-stack check, production smoke, quiesced backup/restore & drill
docker/                    dev.Dockerfile, production.Dockerfile, Caddyfile
env/                       development.env, production.env.example, backup.env.example
deploy/systemd/            Daily quiesced backup service and timer templates
test/                      Black-box workerd harness, unit tests, integration tests, Playwright E2E
docs/                      Deployment runbook, V1 feature reference, test inventory, release notes, ADRs
```

## Security hardening

- **Authentication & interval-rolled sessions:** PBKDF2-HMAC-SHA-256 (`600,000` iterations,
  16-byte random salt, 32-byte key) with dummy verification on unknown emails; 256-bit random
  setup, session, Invite, and password-reset tokens stored as SHA-256 hashes only;
  `HttpOnly; SameSite=Lax` session cookies that last 30 days without use and at most 90 days (`Secure` in production/HTTPS) whose server-side
  `last_used_at`/`expires_at` roll forward at most once per hour (`SESSION_ROLL_INTERVAL_MS`),
  avoiding SQLite write churn on every read; single-pass `/ws` upgrade authentication + quota/rate
  checks in one DO transaction; password changes rotate the current session cookie while revoking
  all prior sessions and stale WebSockets.
- **Centralized HTTP security headers & tight CSP:** Central `Origin` enforcement on every
  non-safe HTTP method (`POST`, `PATCH`, `PUT`, `DELETE`) and `/ws` against `APP_URL`; incremental
  streaming JSON body byte-capping (`413 payload_too_large` before buffering chunked payloads);
  centralized `src/worker/http-security.ts` matching `docker/Caddyfile` (`Strict-Transport-Security`
  on HTTPS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`, strict SPA `Content-Security-Policy` with
  `connect-src` narrowed to `'self'` plus the exact `APP_URL`-derived `ws:`/`wss:` origin and
  `img-src 'self' blob: data:`, `Content-Security-Policy: default-src 'none'; sandbox` on static SVGs,
  `/api/attachments/*`, and `/api/avatars/*` downloads, and 200-only immutable caching on
  `/assets/*`).
- **Uniform DO access, ADR-0003 opacity & WebSocket discipline:** Private Channels and DMs are
  invisible to non-members (including Admins) across timelines, Search, Pins, Channel topics, and
  Read positions. Message edit/delete, Reaction, and Pin routes return byte-identical
  `404 message_not_found` for nonexistent IDs and inaccessible private Conversation Messages; Search
  filters against current Conversation membership in SQL before pagination and returns empty results
  for inaccessible `in:#slug` / `from:@handle` filters. Deactivated DM participants are blocked from
  posting or mutating Pins (`409 member_not_active`) while keeping history and existing Pins
  readable. `/ws` is strictly server-push (unsolicited client frames immediately close the socket
  with WebSocket code `1008`). Pending password-reset summaries expose `createdBy` so peer Admins
  can audit reset-link issuance.
- **Abuse control (Migration 15) & unified local-R2 quotas:** Caddy overwrites
  `X-Confab-Client-Ip` with `{client_ip}` (trusted only when `TRUST_PROXY_CLIENT_IP=true`);
  IPv4-mapped IPv6 addresses normalize to IPv4 and native IPv6 addresses canonicalize to their
  expanded `/64` prefix. Sign-in uses three isolated buckets: per-`(client IP, email)` (cleared on
  matching success so another IP cannot lock out a legitimate User), per-IP, and a high-threshold
  global per-email emergency cap (`100 / 900s`). Admin mutations (`adminInvite`, `adminMember`,
  `adminWorkspace`) enforce `resetOnSuccess: false`. Per-Member throttles guard Channel creation,
  Attachment/Avatar uploads, Message sends/edits, Reaction toggles (plus a Migration 15 storage-layer
  50-distinct-emoji Reaction cap per Message), Display name updates, `/ws` upgrades (per-User and
  per-IP), Search queries, Channel topic updates, and Pin mutations. Avatar uploads reserve pending
  slots before reading request bodies and share a unified Workspace-wide local-R2 byte quota
  (`ATTACHMENT_WORKSPACE_MAX_BYTES`) with Attachments, bounded by per-Member pending caps. Inline
  Markdown and Mention scanning runs in linear `O(N)` time, and the DO maintenance alarm sweeps
  expired pending Attachments/Avatars, retried R2 deletes, expired/revoked sessions, and indexed
  expired `rate_limit_buckets` in bounded batches.
- **Safe logging & verified restores:** Application logs write allowlist-only JSON lines to stdout
  (never headers, cookies, query strings, passwords, tokens, raw error messages, or Message bodies;
  the first-run setup token while setup is required is the sole deliberate exception). Snapshot
  restores validate allowlisted config names, exact canonical repository paths, Compose
  `projectName` grammar, non-setuid file modes, and a strict in-memory two-container Compose
  allowlist before writing to disk.

## Configuration reference

`workerd` reads bindings from the `--env-file` (`env/development.env` in dev, `env/production.env`
in production; it does not read `.env` or `.dev.vars`). Invalid numeric values fall back to
defaults. The one exception is the email settings (`SMTP_*`, `MAIL_FROM`): a partial or invalid
combination makes every request, the health check included, answer `503 configuration_error`, and
the logs name the setting, because sending nothing silently would be worse.

| Binding | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_URL` | Yes | none | Public origin (`scheme://host[:port]`) for absolute links, `Origin` checks, and SPA CSP `connect-src`. |
| `ENVIRONMENT` | No | none | `production` marks session cookies `Secure` by default. |
| `SESSION_COOKIE_SECURE` | No | derived | Explicit `true`/`false` override for the session cookie `Secure` flag. |
| `TRUST_PROXY_CLIENT_IP` | No | `false` | Opt-in (`true` behind Caddy) to partition unauthenticated rate limits by canonicalized `X-Confab-Client-Ip` (IPv6 `/64`). |
| `SETUP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Setup attempts per client IP. |
| `SIGN_IN_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Sign-in attempts per `(client IP, email)` (cleared on matching success). |
| `SIGN_IN_IP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `50` / `900` | Sign-in attempts per client IP (not cleared on success). |
| `SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `100` / `900` | High-threshold global per-email sign-in circuit breaker (not cleared on success). |
| `PASSWORD_CHANGE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-change attempts per User (cleared on success). |
| `TWO_FACTOR_CODE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `3600` | Wrong authenticator-app codes per User, from all IPs together (cleared on success). |
| `TURN_OFF_TWO_FACTOR_FOR` | No | none | Handle of a Member who lost their authenticator app and recovery codes. Turns off their two-factor sign-in at the next start, once; see [docs/deployment.md](docs/deployment.md#turning-off-someones-two-factor-sign-in). |
| `INVITE_INSPECT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Invite inspection attempts per client IP. |
| `INVITE_ACCEPT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Invite acceptance attempts per client IP. |
| `ADMIN_INVITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Invite create/revoke attempts per Admin (`resetOnSuccess: false`). |
| `ADMIN_INVITE_RESEND_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Invite resend attempts per Admin; each can send an email, so it has its own budget (`resetOnSuccess: false`). |
| `ADMIN_EMAIL_TEST_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `5` / `900` | Admin "Send test email" attempts per Admin (`resetOnSuccess: false`). |
| `PASSWORD_RESET_REQUEST_IP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `5` / `3600` | "Forgot password?" requests per client IP; the only limit the caller can see (`429`). |
| `PASSWORD_RESET_REQUEST_EMAIL_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `3` / `3600` | Reset mails per target address (stored hashed; only active Members count). |
| `PASSWORD_RESET_REQUEST_GLOBAL_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `30` / `3600` | Reset mails for the whole Workspace (only active Members count). |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-reset inspection attempts per client IP. |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-reset acceptance attempts per client IP. |
| `ADMIN_MEMBER_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Member update and reset-link creation and cancellation attempts per Admin (`resetOnSuccess: false`). |
| `ADMIN_WORKSPACE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Workspace rename attempts per Admin (`resetOnSuccess: false`). |
| `CHANNEL_CREATE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Channel creation and rename attempts per Member, counted together (`resetOnSuccess: false`). |
| `ATTACHMENT_UPLOAD_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | Attachment upload attempts per Member. |
| `ATTACHMENT_PREVIEW_UPLOAD_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | Previews that browsers add to uploaded photos, per Member. |
| `AVATAR_UPLOAD_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | User Avatar upload and removal attempts per Member. |
| `CUSTOM_EMOJI_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | Custom emoji added or removed, per Member. |
| `AVATAR_PENDING_TTL_SECONDS` | No | `900` | Pending Avatar upload reservation lifetime before alarm expiry (15 minutes). |
| `AVATAR_PENDING_MAX_COUNT` | No | `2` | Per-Member cap on concurrent in-flight pending Avatar reservations. |
| `MESSAGE_SEND_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `120` / `60` | Message and Thread Reply creation attempts per Member. |
| `MESSAGE_EDIT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Message editing attempts per Member. |
| `REACTION_TOGGLE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `120` / `60` | Reaction add/remove attempts per Member (hard 50-distinct-emoji cap per Message). |
| `PROFILE_UPDATE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `20` / `900` | Profile change attempts per Member, such as a new Display name, Custom status, Quiet hours, or a pause. |
| `SESSION_END_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | Devices a Member signs out from "Where you're signed in". |
| `ADMIN_RESET_CANCEL_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `20` / `900` | Attempts per Member to cancel a reset link that an Admin made for them. |
| `REALTIME_UPGRADE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | `/ws` WebSocket upgrade attempts per authenticated User. |
| `REALTIME_UPGRADE_IP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Unauthenticated `/ws` WebSocket upgrade attempts per client IP. |
| `SEARCH_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Full-text Message search queries per Member (`GET /api/search`). |
| `CHANNEL_TOPIC_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `20` / `900` | Channel topic update, archive, and restore attempts per Member, counted together. |
| `PIN_TOGGLE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Conversation Pin add/remove attempts per Member (hard 25-Pin cap per Conversation). |
| `PROJECT_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `120` / `60` | Project and Task create, change, and delete attempts per Member. |
| `WHITEBOARD_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `300` / `60` | Whiteboard changes per Member. An open Whiteboard saves about twice a second while someone draws. |
| `NOTE_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `300` / `60` | Note changes per Member. An open Note saves about twice a second while someone types. |
| `SLACK_IMPORT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `1200` / `60` | Requests of a Slack import, per Admin. Each brings up to 200 Messages. |
| `WEBHOOK_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `30` / `900` | Webhooks added, deleted, or given a new address, per Member. |
| `WEBHOOK_POST_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Messages that one webhook posts. |
| `WEBHOOK_UNKNOWN_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Posts to webhook addresses that lead nowhere, per client IP. |
| `BOT_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `30` / `900` | Bots made, stopped, given a new key, or switched in what they read, per Member. |
| `BOT_POST_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Messages that one bot posts. |
| `BOT_READ_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `300` / `60` | How often one bot asks for new Messages or a Thread. |
| `LATER_WRITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `120` / `60` | Adding a Message to the Later list or taking it off, per Member. |
| `LATER_READ_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `300` / `60` | Reading the Later list, per Member, across their devices. The app reads it by itself, so keep this high. |
| `THREAD_LIST_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `300` / `60` | Reading the Threads view, per Member, across their devices. The app reads it by itself, so keep this high. |
| `CHANNEL_MEMBERSHIP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Channel joins, leaves, and adding or removing a member, together, per Member. |
| `READ_MARK_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `1200` / `60` | Conversation and Thread read marks per Member, across their devices. The app marks as read by itself, so keep this high. |
| `NOTIFICATION_PREFERENCE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Conversation Notification preference changes per Member. |
| `MESSAGE_DELETE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Message deletion attempts per Member. |
| `PUSH_SUBSCRIPTION_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `60` | Turning push on or off for a device, per Member. A device with push on registers again on each page load. |
| `ATTACHMENT_PENDING_TTL_SECONDS` | No | `86400` | Unclaimed pending Attachment lifetime before alarm expiry. |
| `ATTACHMENT_CLEANUP_SWEEP_SECONDS` | No | `60` | Workspace DO maintenance alarm cadence (Attachments, Avatars, sessions, rate limits). |
| `ATTACHMENT_R2_DELETE_GRACE_SECONDS` | No | `21600` | Time a deleted file's bytes stay in `r2/` after its last reference is removed (6 hours; at most 604800, 7 days). Those bytes count toward the storage quota until deleted. Keep the default. |
| `SEARCH_INDEX_REBUILD_UNIT_MESSAGES` | No | `10000` | Most Messages one maintenance alarm indexes while Migration 18 rebuilds the Search index. Tests lower it; keep the default in production. |
| `ATTACHMENT_PENDING_MAX_COUNT` | No | `20` | Per-Member cap on unclaimed pending Attachment count. |
| `ATTACHMENT_PENDING_MAX_BYTES` | No | `262144000` | Per-Member cap on unclaimed pending Attachment bytes (250 MB). |
| `ATTACHMENT_WORKSPACE_MAX_BYTES` | No | `5368709120` | Unified Workspace-wide local-R2 byte quota across Attachments and Avatars (5 GB), counting files deleted within the R2 delete grace until they are removed. |
| `MAX_WEBSOCKETS_PER_USER` | No | `16` | Maximum concurrent `/ws` connections per User (`429 rate_limited` above cap). |
| `PUSH_NOTIFICATIONS` | No | off | `true` turns on phone and desktop push notifications. Needs the `compose.email.yaml` override for a route out; see [docs/deployment.md](docs/deployment.md#push-notifications-in-production). |
| `PUSH_EXTRA_HOSTS` | No | none | Extra push service hosts to accept (`host` or `host:port`, comma separated). |
| `LINK_PREVIEWS` | No | off | `true` lets the server fetch the web pages that Messages link to, for Link previews. Needs the `compose.email.yaml` override for a route out; see [docs/deployment.md](docs/deployment.md#link-previews-in-production). |
| `LINK_PREVIEW_EXTRA_HOSTS` | No | none | Extra hosts whose pages it may fetch (`host` or `host:port`, comma separated), for a public website on another port. |
| `SMTP_HOST` | No | none | Outbound email: public DNS name of the SMTP submission server. Email is on only when this and `MAIL_FROM` are both set; one without the other makes every request answer `503 configuration_error`. |
| `SMTP_PORT` | No | `587` (`465` for `tls`) | Submission port. `465` with `starttls`, or `587` with `tls`, is a startup error. |
| `SMTP_SECURITY` | No | `starttls` | `starttls` or `tls` (implicit TLS). There is no plaintext mode. |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | No | none | SMTP credentials. Set both or neither. Never logged or returned by the API. Double-quote `SMTP_PASSWORD` in the env file (`SMTP_PASSWORD="p#ss word"`): workerd cuts an unquoted value at `#` and trims surrounding spaces. Write each `$` as `\$` inside the quotes, because workerd and Compose both expand `$`. |
| `MAIL_FROM` | No | none | Sender: `ops@example.com` or `Confab <ops@example.com>`. Double-quote it when it has a display name. |

Email needs more than these settings: workerd has no route out in the default stack, so add
`COMPOSE_FILE=compose.yaml:compose.email.yaml` to `env/production.env` and run
`docker compose up -d`, and set SPF and DKIM and turn off click tracking at your mail provider. A mailbox then protects each account, because a reset
link goes to it. See [Outbound email](docs/deployment.md#outbound-email-in-production).

Caddy and Compose production variables (`CONFAB_DOMAIN`, `CONFAB_ACME_EMAIL`, backup paths)
are documented in `env/production.env.example`, `env/backup.env.example`, and
[docs/deployment.md](docs/deployment.md).

## Build and tests

Tests run against the **production-style built bundle** (`dist/web` + `dist/worker/index.js`) under
the pinned `workerd` binary: never mocks of SQLite or HTTP:

```sh
pnpm install
pnpm exec playwright install chromium webkit   # one-time install for browser tests

pnpm build                 # dist/web (SPA) + dist/worker/index.js (prebundled Worker)
pnpm typecheck             # worker, web, node/test, and browser tsconfigs
pnpm test                  # Vitest: unit tests, harness self-tests, and running-app integration
pnpm test:unit             # fast pure-function unit tests only (no build required)
pnpm test:e2e              # Playwright Chromium tests against built SPA served by workerd
pnpm test:all              # Vitest + Playwright
pnpm smoke:production      # Docker production stack smoke (Docker + free loopback 80/443)
pnpm test:backup-restore   # Real backup/restore/retention/rollback drill (Docker + free 80/443)
```

Set `CONFAB_SKIP_BUILD=1` to reuse an existing `dist/` build when iterating on tests.

## Documentation

- [GLOSSARY.md](GLOSSARY.md): canonical domain vocabulary
- [docs/adr/](docs/adr/): Architecture Decision Records (`0001`–`0010`)
- [docs/deployment.md](docs/deployment.md): production deployment, TLS, hardening, logging, backups, restore, and upgrade runbooks
- [docs/v1-feature-reference.md](docs/v1-feature-reference.md): detailed HTTP API contracts, realtime events, feature specifications, and schema migrations (`1`–`16`) through `v0.2`
- [docs/test-inventory.md](docs/test-inventory.md): black-box harness design and historical test-suite inventory
- [docs/release-notes.md](docs/release-notes.md): release notes through `v0.1.0-beta.2` and `v0.2`, verification evidence, known limitations, and out-of-scope boundaries
