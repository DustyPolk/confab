# Team Chat

A self-hosted, single-Workspace, Slack-style team chat for a small team, built on open-source
[workerd](https://github.com/cloudflare/workerd) with a SQLite-backed Workspace Durable Object,
local R2 Attachment storage, Caddy TLS ingress, and a React + Vite single-page app. There is no
Postgres, MinIO, S3, SMTP, or external CDN; the entire application runs as one Worker, one Durable
Object, and static assets served by workerd.

**Core capabilities:** token-gated first-run setup; email/password sign-in and profile/password
management; single-use 7-day Invite and password-reset links; Admin Member and Workspace
administration; public and private Channels (`#general` default) and fixed 1:1 DMs; root Messages,
one-level Threads and Replies, inline edits, Tombstones, Unicode Reactions, streamed Attachments,
safe Markdown formatting, and structured `@handle` Mentions; derived Conversation, Thread, and
Mention unread indicators with a `/mentions` view; real-time WebSocket delivery; and host-side
quiesced backups, verified restores, and upgrades.

## Pinned toolchain

| Component | Version |
| --- | --- |
| workerd | `1.20261214.1` (npm binary for tests, `cloudflare/workerd` image in production) |
| Caddy | `2.11.9` (production ingress; certificate/ACME state is reissuable and excluded from backups) |
| Node | `26.12.1` Debian trixie slim in containers; host Node 26+ for build/tests |
| pnpm | `12.29.0` (`packageManager` field; `allowBuilds` in `pnpm-workspace.yaml`) |
| React / Vite | `19.3.1` / `8.4.4` |
| TypeScript / Vitest | `7.0.2` / `5.1.2` |
| Playwright (Chromium) | `1.66.0` |
| esbuild | `0.28.2` |

All dependency versions are exact in `package.json` and locked in `pnpm-lock.yaml`.

## Quick start (development)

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
- Run directly on a host with Node 26+ and `pnpm install`: `pnpm dev:worker` and `pnpm dev:web`

## Production deployment & operations

The production stack (`compose.yaml`) runs on a single Linux host: Caddy `2.11.9` publishes ports
80/443, manages automatic TLS, attaches security headers, overwrites `X-Team-Chat-Client-Ip` with
`{remote_host}`, writes JSON access logs, health-checks `/api/health`, and proxies HTTP and
WebSockets to a hardened `cloudflare/workerd:1.20261214.1` container (UID/GID `65532`, read-only
root filesystem, `cap_drop: ALL`, named `/data` volume, `0640` read-only env file).

```sh
cp env/production.env.example env/production.env   # edit APP_URL, TEAM_CHAT_DOMAIN, TEAM_CHAT_ACME_EMAIL
chmod 0640 env/production.env
docker compose up -d --build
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
sudo TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat node scripts/backup.mjs
sudo env TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat node scripts/restore.mjs --list
sudo env TEAM_CHAT_BACKUP_DIR=/var/backups/team-chat \
  TEAM_CHAT_HEALTH_URL=https://chat.example.com/api/health \
  node scripts/restore.mjs --snapshot nightly-2026-12-13
```

`scripts/restore.mjs` verifies manifest checksums, allowlisted config entry names, safe non-setuid
file modes, and two-container Compose structure in memory before touching disk, restores `/data`
with `65532:65532` ownership, validates health and image identity, and rolls back modified and
newly created files on failure. Systemd templates live in `deploy/systemd/` and
`env/backup.env.example`.

See [docs/deployment.md](docs/deployment.md) for the complete deployment, TLS, hardening,
scheduling, restore, and upgrade runbooks.

## Architecture

- **Single-node topology:** Caddy (TLS/edge headers) → workerd Worker (`src/worker/`) → singleton
  Workspace Durable Object (`team-chat`, SQLite + hibernatable WebSockets) and local R2 `FILES`
  binding (`<data-dir>/r2/`). Worker-first routes are `/api`, `/api/*`, `/ws`, `/ws/*`, and
  `/assets/*`; all other paths serve the built SPA (`dist/web`) with SPA fallback.
- **Persistence:** Versioned SQLite migrations (`1`–`12`, next is `13`) apply automatically inside
  one `transactionSync` at Workspace DO startup. Workspace SQLite (`<data-dir>/team-chat-Workspace/`)
  and local R2 bytes (`<data-dir>/r2/`) form one indivisible backup unit.
- **ADRs and terminology:** See [GLOSSARY.md](GLOSSARY.md) for canonical domain terms and
  [docs/adr/](docs/adr/) for architectural decisions (workerd runtime, single-Workspace DO,
  private Conversation isolation, Admin boundaries, and local R2 Attachment storage).

### Project layout

```text
src/
  shared/                  Pure types, validation, Markdown/Mention parsing, routes, and protocol helpers
    api.ts                 Shared HTTP API response DTOs and capability derivation
    attachments.ts         Attachment limits, upload/download headers, expiry math
    avatar.ts              Deterministic initials + Handle-derived colors
    dm.ts                  Canonical unordered DM participant pairs
    markdown.ts            Linear-time O(N) safe Markdown subset parser & @handle tokenizer
    mentions.ts            Direct @handle rules, autocomplete helpers, Mentions pagination
    messages.ts            Cursor pagination, sequence slicing, idempotency compatibility
    one-time-token-link.ts Shared Invite & password-reset fragment link builders/parsers
    reactions.ts           Unicode emoji validation and Reaction summary aggregation
    read-state.ts          Shared Mention unread rule, read-advance math, label formatters
    realtime.ts            Realtime frame schemas, close codes/reasons, reconnect backoff
    routes.ts              Unified SPA route constants, builders, and parseAppRoute
    threads.ts             Thread summary helpers and ?thread= deep-link helpers
    validation.ts          Field and payload validators across all endpoints
  worker/                  Worker + Workspace Durable Object (TypeScript)
    index.ts, app.ts       Worker entrypoint and Worker-first dispatcher (central Origin guard)
    http.ts                Streaming byte-capped JSON reader, session/Admin guards, canonical errors
    config.ts, env.ts      Typed rate-limit policy table, Attachment/WS quotas, APP_URL & Env bindings
    logging.ts             Allowlist-only JSON stdout logger (requests, health, Workspace DO, setup)
    migrations.ts          Versioned SQLite migrations (1–12) and migration planner
    static-assets.ts       /assets/* immutable caching and baseline security headers
    workspace.ts           Workspace DO RPCs, maintenance alarm, and WebSocket hibernation hooks
    auth/                  Session cookies, shared one-time-token lifecycle, session DTO presentation
    security/              PBKDF2-HMAC-SHA-256 password hashing and 256-bit random/SHA-256 tokens
    storage/attachments.ts Single local R2 containment module (put/get/delete/head probe/cleanup)
    realtime/              Single-pass memoized fanout hub, per-User WS quotas, upgrade validation
    routes/                Narrow declarative HTTP and /ws route handlers
    domain/                Transactional SQLite domain modules (auth, channels, dms, messages,
                           threads, reactions, mentions, mention-view, read-state, attachments,
                           invites, password-resets, members, setup, workspace, rate-limit, sql-batch)
  web/                     Self-contained React + Vite SPA
    App.tsx, AppShell.tsx  Top-level router, navigation shell, sidebar badges
    MessageStream.tsx      Unified Conversation & Thread stream controller, composer, optimistic retry
    ConversationTimeline.tsx, ThreadPanel.tsx, MessageItem.tsx, MarkdownBody.tsx
    MentionAutocomplete.tsx, MessageAttachments.tsx, AttachmentComposer.tsx, ReactionBar.tsx, EmojiPicker.tsx
    SetupPage.tsx, SignInPage.tsx, InvitePage.tsx, ResetPage.tsx, MentionsPage.tsx
    ChannelDirectoryPage.tsx, ChannelPage.tsx, ChannelMembersPanel.tsx, DirectMessagePage.tsx, NewDirectMessagePage.tsx
    AdminInvitesPage.tsx, AdminMembersPage.tsx, AdminWorkspacePage.tsx, ProfileDialog.tsx, MemberPicker.tsx
    api.ts, realtime.tsx, router.ts, use-fragment-token-inspection.ts, use-attachment-drafts.ts, use-read-marker.ts
scripts/                   Build, dev-stack check, production smoke, quiesced backup/restore & drill
docker/                    dev.Dockerfile, production.Dockerfile, Caddyfile
env/                       development.env, production.env.example, backup.env.example
deploy/systemd/            Daily quiesced backup service and timer templates
test/                      Black-box workerd harness, unit tests, integration tests, Playwright E2E
docs/                      Deployment runbook, V1 feature reference, test inventory, release notes, ADRs
```

## Security hardening

- **Authentication & credentials:** PBKDF2-HMAC-SHA-256 (`600,000` iterations, 16-byte random salt,
  32-byte key) with dummy verification on unknown emails; 256-bit random setup, session, Invite,
  and password-reset tokens stored as SHA-256 hashes only; `HttpOnly; SameSite=Lax` rolling 30-day
  session cookies (`Secure` in production/HTTPS); password changes rotate the current session
  cookie while revoking all prior sessions and stale WebSockets.
- **HTTP request & edge defense-in-depth:** Central `Origin` enforcement on every non-safe HTTP
  method (`POST`, `PATCH`, `PUT`, `DELETE`) and `/ws` against `APP_URL`; incremental streaming JSON
  body byte-capping (`413 payload_too_large` before buffering chunked payloads); Caddy and Worker
  baseline security headers (`Strict-Transport-Security` on HTTPS, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, strict
  SPA `Content-Security-Policy`) while preserving `Content-Security-Policy: default-src 'none'; sandbox`
  on `/api/attachments/*` downloads.
- **Private Conversation opacity (ADR-0003):** Private Channels and DMs are invisible to
  non-members (including Admins). Message edit/delete and Reaction routes return byte-identical
  `404 message_not_found` for nonexistent IDs and inaccessible private Conversation Messages.
  Pending password-reset summaries expose `createdBy` so peer Admins can audit reset-link issuance.
- **Partitioned rate limiting & resource quotas:** Caddy overwrites `X-Team-Chat-Client-Ip` with
  `{remote_host}` (trusted only when `TRUST_PROXY_CLIENT_IP=true`). Unauthenticated endpoints
  partition by client IP (and normalized target email for sign-in, resetting only the matching
  email bucket on success). Per-Member limits guard Channel creation and Attachment uploads;
  per-Member pending Attachment caps, a Workspace total Attachment byte quota, and a per-User `/ws`
  socket cap prevent single-node exhaustion. Inline Markdown and Mention scanning runs in linear
  `O(N)` time. The DO maintenance alarm sweeps expired pending Attachments, retried R2 deletes,
  expired/revoked sessions, and expired rate-limit buckets.
- **Safe logging & verified restores:** Application logs write allowlist-only JSON lines to stdout
  (never headers, cookies, query strings, passwords, tokens, raw error messages, or Message bodies;
  the first-run setup token while setup is required is the sole deliberate exception). Snapshot
  restores validate allowlisted config names, non-setuid file modes, and two-container Compose
  definitions in memory before writing to disk.

## Configuration reference

`workerd` reads bindings from the `--env-file` (`env/development.env` in dev, `env/production.env`
in production; it does not read `.env` or `.dev.vars`). Invalid numeric values fall back to
defaults.

| Binding | Required | Default | Purpose |
| --- | --- | --- | --- |
| `APP_URL` | Yes | — | Public origin (`scheme://host[:port]`) for absolute links and `Origin` checks. |
| `ENVIRONMENT` | No | — | `production` marks session cookies `Secure` by default. |
| `SESSION_COOKIE_SECURE` | No | derived | Explicit `true`/`false` override for the session cookie `Secure` flag. |
| `TRUST_PROXY_CLIENT_IP` | No | `false` | Opt-in (`true` behind Caddy) to partition unauthenticated rate limits by `X-Team-Chat-Client-Ip`. |
| `SETUP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Setup attempts per client IP. |
| `SIGN_IN_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Sign-in attempts per target email (cleared on matching success). |
| `SIGN_IN_IP_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `50` / `900` | Sign-in attempts per client IP (not cleared on success). |
| `PASSWORD_CHANGE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-change attempts per User. |
| `INVITE_INSPECT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Invite inspection attempts per client IP. |
| `INVITE_ACCEPT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Invite acceptance attempts per client IP. |
| `ADMIN_INVITE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Invite create/revoke attempts per Admin. |
| `PASSWORD_RESET_INSPECT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-reset inspection attempts per client IP. |
| `PASSWORD_RESET_ACCEPT_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Password-reset acceptance attempts per client IP. |
| `ADMIN_MEMBER_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Member update & reset-link creation attempts per Admin. |
| `ADMIN_WORKSPACE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Admin Workspace rename attempts per Admin (not cleared on success). |
| `CHANNEL_CREATE_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `10` / `900` | Channel creation attempts per Member (not cleared on success). |
| `ATTACHMENT_UPLOAD_RATE_LIMIT_MAX` / `*_WINDOW_SECONDS` | No | `60` / `900` | Attachment upload attempts per Member. |
| `ATTACHMENT_PENDING_TTL_SECONDS` | No | `86400` | Unclaimed pending Attachment lifetime before alarm expiry. |
| `ATTACHMENT_CLEANUP_SWEEP_SECONDS` | No | `60` | Workspace DO maintenance alarm cadence (Attachments, sessions, rate limits). |
| `ATTACHMENT_PENDING_MAX_COUNT` | No | `20` | Per-Member cap on unclaimed pending Attachment count. |
| `ATTACHMENT_PENDING_MAX_BYTES` | No | `262144000` | Per-Member cap on unclaimed pending Attachment bytes (250 MB). |
| `ATTACHMENT_WORKSPACE_MAX_BYTES` | No | `5368709120` | Workspace-wide total Attachment byte quota (5 GB). |
| `MAX_WEBSOCKETS_PER_USER` | No | `16` | Maximum concurrent `/ws` connections per User (`429 rate_limited` above cap). |

Caddy and Compose production variables (`TEAM_CHAT_DOMAIN`, `TEAM_CHAT_ACME_EMAIL`, backup paths)
are documented in `env/production.env.example`, `env/backup.env.example`, and
[docs/deployment.md](docs/deployment.md).

## Build and tests

Tests run against the **production-style built bundle** (`dist/web` + `dist/worker/index.js`) under
the pinned `workerd` binary — never mocks of SQLite or HTTP:

```sh
pnpm install
pnpm exec playwright install chromium   # one-time Chromium install for browser tests

pnpm build                 # dist/web (SPA) + dist/worker/index.js (prebundled Worker)
pnpm typecheck             # worker, web, node/test, and browser tsconfigs
pnpm test                  # Vitest: unit tests, harness self-tests, and running-app integration
pnpm test:unit             # fast pure-function unit tests only (no build required)
pnpm test:e2e              # Playwright Chromium tests against built SPA served by workerd
pnpm test:all              # Vitest + Playwright
pnpm smoke:production      # Docker production stack smoke (Docker + free loopback 80/443)
pnpm test:backup-restore   # Real backup/restore/retention/rollback drill (Docker + free 80/443)
```

Set `TEAM_CHAT_SKIP_BUILD=1` to reuse an existing `dist/` build when iterating on tests.

## Documentation

- [GLOSSARY.md](GLOSSARY.md) — canonical domain vocabulary
- [docs/adr/](docs/adr/) — Architecture Decision Records (`0001`–`0005`)
- [docs/deployment.md](docs/deployment.md) — production deployment, TLS, hardening, logging, backups, restore, and upgrade runbooks
- [docs/v1-feature-reference.md](docs/v1-feature-reference.md) — detailed V1 HTTP API contracts, feature specifications, schema migrations (`1`–`12`), and V1 ticket-by-ticket history
- [docs/test-inventory.md](docs/test-inventory.md) — black-box harness design and historical test-suite inventory
- [docs/release-notes.md](docs/release-notes.md) — V1 release verification evidence, known limitations, and deferred scope
