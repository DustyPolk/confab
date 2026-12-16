# Team Chat

A self-hosted, single-Workspace, Slack-style team chat for a small team, built on open-source
[workerd](https://github.com/cloudflare/workerd) with a SQLite-backed Workspace Durable Object and a
React + Vite single-page app. There is no Postgres, MinIO, S3, SMTP, or external CDN; the whole
application is one Worker, one Durable Object, and static assets served by workerd.

> **Current state: tickets 01–03.** The containerized development stack, pinned workerd runtime with
> the Workspace Durable Object and versioned schema migrations, `/api/health`, built SPA serving with
> fallback, black-box test harness, multi-stage production image, hardened production Compose stack
> with Caddy TLS ingress, and safe JSON application logging come from tickets 01–02. Ticket 03 adds
> first-run setup state and token rotation, the token-gated setup API and page, salted password
> hashing, server-side sessions with an HttpOnly/SameSite cookie, the authenticated application shell
> showing the Workspace, Admin identity, and `#general` sidebar, and the identity/session/Channel
> schema foundation. Sign-in, invitations, Members, Channels beyond `#general`, Messages, DMs,
> Attachments, and realtime WebSockets arrive in later tickets: `/signin` is a placeholder, `/ws`
> returns a structured `501 not_implemented` JSON response, and the shell has no composer yet.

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

### Setup and session API

The API is same-origin JSON under `/api`. Errors are structured as
`{ "error": { "code": "machine_code", "message": "Human readable message", "fields"?: { … } } }`.
Invalid input is `422` (`validation_failed` with per-field messages) or `400` (`invalid_json`);
missing/invalid sessions are `401` (`unauthenticated`); disallowed origins are `403`
(`origin_not_allowed`); wrong or stale setup tokens are `403` (`invalid_setup_token`); closed setup
is `409`; throttling is `429` with `Retry-After`; oversized JSON bodies are `413`. No CORS headers
are ever sent.

| Method and path | Access | Behavior |
| --- | --- | --- |
| `GET /api/setup` | Public | Reports `{ "setupRequired": boolean }`; reveals no token or Workspace/user data. |
| `POST /api/setup` | Public while unconfigured | Requires a same-origin `Origin`; is throttled; accepts `setupToken`, `workspaceName`, `email`, `handle`, `displayName`, `password`; creates the Workspace, Admin, session, and `#general` atomically; returns `201` with the session state and `Set-Cookie`. |
| `GET /api/auth/me` | Active session | Returns the signed-in User, Membership (role/status), Workspace, joined `#general` Channel summary, and effective capabilities; refreshes the rolling session cookie. |
| `GET /api/health` | Public | Lightweight liveness check of Worker, Workspace DO, and SQLite storage; no sensitive details. |
| `GET /ws` | Public (placeholder) | Returns `501 not_implemented` until the realtime ticket. |

`POST /api/setup` and `GET /api/auth/me` share this session response shape:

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

Notes for later tickets:

- Role values are lowercase JSON enums `"admin"` and `"member"`; Membership status is `"active"` or
  `"deactivated"`. Channel visibility is `"public"` or `"private"`. Timestamps are UTC ISO 8601.
- A Channel's ID is its Conversation ID (`cnv_…`).
- `generalChannel` is included in the session response so the ticket 03 shell can render the sidebar
  before the Channel directory and Conversation summary endpoints land in later tickets. Later
  tickets may keep it or switch the shell to the directory/conversation endpoints.
- `/api/auth/me` is `GET` only here; the sign-in ticket extends auth endpoints (`POST /api/auth/login`,
  `POST /api/auth/logout`, `PATCH /api/auth/me`, `POST /api/auth/me/password`) on top of the session
  helpers and `sessions` table.

## Security parameters and behavior

- **Password hashing:** PBKDF2-HMAC-SHA-256 via Web Crypto, **600,000 iterations** (OWASP 2023
  recommendation), a 16-byte random salt per password, and a 32-byte derived key, stored as
  `pbkdf2-sha256$600000$<salt base64url>$<hash base64url>`. Verification reads the stored parameters
  and compares in constant time, so parameters can be raised later without a schema change. Raw
  passwords are never logged, returned, or passed to the Durable Object; only the encoded hash is.
- **Tokens and IDs:** setup and session tokens are 256-bit random values (`setup_…`, `sess_…`
  base64url); entity IDs are 96-bit random values with prefixes (`wsp_`, `usr_`, `ses_`, `cnv_`).
  Only SHA-256 hashes of setup and session tokens are stored; setup-token hashes are compared in
  constant time.
- **Session cookie:** `team_chat_session`; `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`
  (30 days), plus `Secure` when `ENVIRONMENT=production`, when `APP_URL` is `https`, or when
  `SESSION_COOKIE_SECURE=true`; `SESSION_COOKIE_SECURE=false` overrides it for local HTTP
  production-like setups. Sessions are server-side records with `created_at`, `last_used_at`,
  `expires_at`, and `revoked_at`. Every authenticated request rolls `last_used_at`/`expires_at`
  30 days forward and re-issues the cookie; expired, revoked, unknown, or deactivated-Membership
  sessions receive `401 unauthenticated`. The raw session token is accepted only from the cookie,
  never from an `Authorization` header.
- **CSRF / cross-origin:** state-changing endpoints require an `Origin` header exactly matching the
  `APP_URL` origin; missing, `null`, malformed, or cross-origin values are rejected with
  `403 origin_not_allowed`. No CORS is enabled and `Host` is never trusted.
- **Setup throttling:** fixed-window attempts stored in SQLite (`rate_limit_buckets`), keyed per
  deployment, configured by `SETUP_RATE_LIMIT_MAX` (default `10`) and
  `SETUP_RATE_LIMIT_WINDOW_SECONDS` (default `900`). Rejected origins do not consume attempts;
  denied attempts get `429` with `Retry-After`. Setup checks the token before hashing the password
  so invalid guesses stay cheap.
- **Request bounds:** JSON API bodies are capped at 16 KiB (`413 payload_too_large`).
- **Secrets in responses:** responses never include password hashes, token hashes, raw setup or
  session tokens (except the one-time startup setup log), or another User's email. `/api/auth/me`
  returns the caller's own email only.
- **Avatars:** derived deterministically from Handle (color palette) and display name (initials);
  no image is uploaded or stored.
- **Logs:** application logs are JSON lines on stdout with `ts`, `level`, `event`, `msg`, and
  allowlisted context. Passwords, session tokens, request bodies, and raw error messages are never
  logged; the setup token is logged only while setup is required, and `workspace setup completed`
  logs IDs only. Workerd's own runtime logs stay plain text on stderr.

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
  `ENVIRONMENT=development`, and the default setup throttling values. The test harness writes a
  per-run env file with `APP_URL=http://127.0.0.1:<random port>`, `ENVIRONMENT=test`, and any
  per-test overrides. `env/production.env.example` is the production template; see
  [docs/deployment.md](docs/deployment.md) for Caddy/Compose variables.
- **Environment bindings:**

  | Binding | Required | Default | Purpose |
  | --- | --- | --- | --- |
  | `APP_URL` | Yes for setup, links, and Origin checks | — | Sole source of absolute links (setup URL) and the allowed Origin. `scheme://host[:port]` only. |
  | `ENVIRONMENT` | No | — | `production` marks session cookies `Secure` by default. |
  | `SESSION_COOKIE_SECURE` | No | derived | `true`/`false` override for the session cookie `Secure` flag. |
  | `SETUP_RATE_LIMIT_MAX` | No | `10` | Setup attempts allowed per window (positive integer). |
  | `SETUP_RATE_LIMIT_WINDOW_SECONDS` | No | `900` | Setup throttling window length in seconds. |

  Invalid throttling values fall back to the defaults. If `APP_URL` is missing, origin checks fail
  closed and the setup log line has `"setupUrl": null` alongside a JSON error log event.
- **Production-style config (`wrangler.jsonc`):** `no_bundle: true` with the prebundled
  `dist/worker/index.js`, and experimental static assets from `dist/web` with
  `not_found_handling: "single-page-application"`. Worker-first routes are `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Unknown `/api` and `/ws` paths never fall through to SPA HTML.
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

  Later tickets append migrations 3+ to `MIGRATIONS`; the `schema_migrations` runner, downgrade
  refusal, and health storage-version check stay unchanged. workerd never migrates stored state
  itself.
- **Self-contained SPA:** React, styles, and the SVG favicon are bundled or served from the same
  origin. There are no third-party fonts, scripts, CDNs, analytics, or runtime external requests.
  The setup page, shell, and sign-in placeholder use semantic landmarks (`header`, `nav`, `main`),
  labelled controls, visible focus, `aria-invalid`/described field errors, and a responsive layout
  for desktop and mobile widths.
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
  Message/Attachment content; the setup token is the sole deliberate exception while setup is
  required. workerd runtime logs stay plain text on stderr; Caddy access/runtime logs are JSON with
  request and response headers stripped.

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
   the startup log line, and `completeFirstRunSetup` drives the real setup API. Tests interact only
   through HTTP, WebSocket upgrades, the browser, startup logs, and process/data-directory lifecycle.
   There are no storage or network mocks and no direct Durable Object, SQLite, or R2 state access.
2. **Narrow pure functions.** `test/unit/` covers deterministic, dependency-free helpers: validation
   rules, Avatar derivation, capabilities, config resolution, token/ID/encoding helpers, PBKDF2
   known vectors and hash-encoding, session-expiry/cookie helpers with injected time, fixed-window
   rate-limit arithmetic with injected time, the migration planner, and the safe logging event
   builders/sanitizers in `src/worker/logging.ts`.

`test/harness/*.test.ts` also self-tests the harness against local test servers and processes (cookie
jar round-trips, WebSocket headers/messages, log capture, polling, isolation and cleanup).

Coverage in these tickets:

- `test/unit/migrations.test.ts` — migration planning, definitions, and downgrade refusal.
- `test/unit/validation.test.ts` — Workspace/display name, email, Handle, password rules and
  boundaries, and setup-form validation without echoing submitted secrets.
- `test/unit/password.test.ts` — PBKDF2-HMAC-SHA-256 published vectors, hash encoding/decoding,
  random salting, verification, and recorded parameters.
- `test/unit/tokens.test.ts` — base64url, token/ID formats, SHA-256 vectors, constant-time compare.
- `test/unit/session.test.ts` — 30-day rolling expiry, revocation/expiry checks with injected time,
  cookie attributes, cookie parsing.
- `test/unit/rate-limit.test.ts` — fixed-window allow/deny, Retry-After rounding, window reset, and
  invalid-limit rejection with injected time.
- `test/unit/config.test.ts` — `APP_URL` origin/URL resolution, Origin allowlist, cookie `Secure`
  resolution, and setup throttling config defaults/overrides.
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
  method handling, and no secret or Workspace leakage.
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
- `scripts/smoke-production.mjs` — production image, Compose/container hardening, Caddy TLS/ingress,
  compression, JSON logs and header stripping, active health checks and failover, and data
  persistence (run with `pnpm smoke:production`).

## Project layout

```
src/
  shared/                    pure helpers shared by worker, web, and tests
    validation.ts            Workspace/Admin field rules and setup validation
    avatar.ts                deterministic initials + handle-derived color
    api.ts                   API response types and capability derivation
  worker/                    Worker + Workspace Durable Object (TypeScript)
    index.ts                 Worker entry; exports default fetch and Workspace DO class
    app.ts                   Worker-first routing (/api, /ws, /assets)
    routes/health.ts         GET /api/health (Worker, Workspace DO, SQLite)
    routes/setup.ts          GET/POST /api/setup
    routes/auth.ts           GET /api/auth/me
    config.ts                APP_URL origin/links, cookie Secure, setup rate-limit config
    rate-limit.ts            pure fixed-window rate-limit arithmetic
    security/tokens.ts       opaque tokens/IDs, base64url, SHA-256 hashing, constant-time compare
    security/password.ts     PBKDF2-HMAC-SHA-256 hashing/verification and parameter encoding
    auth/session.ts          session expiry/rolling helpers and cookie build/parse
    auth/origin.ts           same-origin guard for state-changing requests
    auth/request.ts          cookie session authentication for protected routes
    auth/presentation.ts     identity → public session response mapping
    domain/setup.ts          setup state, attempt gate, atomic completion transaction
    domain/auth.ts           session validation, rolling update, identity + #general read
    domain/rate-limit.ts     persisted fixed-window buckets
    static-assets.ts         /assets/*: immutable caching, 404 for missing hashed assets
    workspace.ts             Workspace DO: single writer, SQLite, migrations, setup/auth RPCs
    migrations.ts            versioned migration definitions + pure migration planner
    http.ts                  structured JSON responses/errors, bounded JSON body parsing
    env.ts                   Env bindings + Workspace instance name
    logging.ts               safe JSON application logging + request/error wiring
  web/                       React + Vite SPA (root for Vite)
    index.html, main.tsx, App.tsx, router.ts, api.ts
    SetupPage.tsx, AppShell.tsx, SignInPage.tsx, styles.css, public/favicon.svg
test/
  harness/                   black-box app harness (app lifecycle, HTTP, WS, logs, polling, IDs, setup)
  unit/                      pure-function unit tests
  integration/               running-app boundary tests (+ api-types, data-dir scan helpers)
  browser/                   Playwright Chromium smoke and setup/shell tests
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

In scope for tickets 01–03 and done here: containerized Vite HMR + workerd watch development stack,
pinned workerd with fixed Worker name and SQLite Workspace DO, migration runner foundation, built
SPA served by workerd with SPA fallback, `/api/health`, black-box test harness, Vitest and Playwright
configuration with unit/integration/browser smoke tests, multi-stage production image, hardened
production Compose stack with Caddy TLS ingress and active health checks, safe JSON application
logging, a production-like Docker smoke, first-run setup state, startup setup URL/token logging,
restart token rotation, token-gated setup API and page, Workspace/Admin/session/`#general` atomic
creation, setup closure and replay refusal, PBKDF2-SHA-256 password hashing, server-side sessions
with rolling HttpOnly/SameSite cookies, `/api/auth/me`, Origin checks and setup throttling, the
identity/session/Channel schema migration, authenticated shell with sidebar, placeholder sign-in
routing, and its black-box plus browser tests.

Deliberately not implemented yet:

- Ticket 04: sign-in/logout/profile endpoints and UI, session revocation UI, password changes. The
  session helpers, `sessions` table, cookie helpers, `authenticateRequest`, and `verifyPassword`
  are ready for it to extend; `/signin` is a placeholder.
- Ticket 05+: invitations, Admin member management, Channels beyond `#general`, Messages, DMs,
  Attachments, and realtime WebSocket events. `/ws` stays Worker-first and returns
  `501 not_implemented` until ticket 10.
- Ticket 10: live WebSocket verification through Caddy.
- Ticket 18: backup/restore script, timer, restore drill, and upgrade procedure.
- Ticket 19: full cross-feature Playwright smoke and release verification.
