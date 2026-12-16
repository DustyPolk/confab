# Team Chat

A self-hosted, single-Workspace, Slack-style team chat for a small team, built on open-source
[workerd](https://github.com/cloudflare/workerd) with a SQLite-backed Workspace Durable Object and a
React + Vite single-page app. There is no Postgres, MinIO, S3, SMTP, or external CDN; the whole
application is one Worker, one Durable Object, and static assets served by workerd.

> **Current state: ticket 01, walking skeleton.** The containerized development stack, pinned
> workerd runtime with the Workspace Durable Object and schema migration foundation, `/api/health`,
> built SPA serving with fallback, and the black-box test harness are in place. First-run setup,
> accounts, Channels, Messages, and realtime WebSockets arrive in later tickets. Until then `/ws`
> returns a structured `501 not_implemented` JSON response, and the SPA is a status page.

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

# In another terminal, check the running stack through the Vite port
node scripts/check-dev-stack.mjs   # or: pnpm dev:check
```

Open <http://localhost:5173>. The Vite port is published only on the host loopback interface, and
workerd is not published at all. Source under `src/`, `env/`, and the runtime configs is
bind-mounted, so editing a file does not require a container restart:

- Edit `src/web/**` — Vite hot-replaces the module in the browser (HMR) without a page reload.
- Edit `src/worker/**` — workerd notices the change, rebundles, and restarts the Worker; the Vite
  proxy briefly returns errors while it reloads.
- Edit `env/development.env` — workerd `--watch` reloads with the new bindings.

Things to know:

- **Dependencies are baked into the image.** Re-run `docker compose -f compose.dev.yaml up --build`
  after changing `package.json` or `pnpm-lock.yaml`.
- **Development data** lives in the `dev-data` Docker volume. Reset it with
  `docker compose -f compose.dev.yaml down -v`.
- **Stop** the stack with `docker compose -f compose.dev.yaml down` (SIGTERM, graceful workerd exit).
- The development image is not the hardened production image; the multi-stage production build,
  Caddy ingress, and production Compose belong to ticket 02.
- Host scripts `pnpm dev:worker` and `pnpm dev:web` exist for running both processes directly on a
  host with Node 26+ and `pnpm install` done, but Docker is the normal workflow.

`scripts/check-dev-stack.mjs` verifies the running stack end-to-end through the Vite port: health
(reaching the Workspace DO), the Vite SPA shell with its HMR client, Worker-first JSON routing for
unknown `/api` paths, and that `/ws` upgrades are proxied to workerd.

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
```

Vitest and Playwright build the app in their global setup before running; set
`TEAM_CHAT_SKIP_BUILD=1` to reuse an existing `dist/` (useful when iterating on tests).

### Test seams and the black-box harness

Only two seams are tested:

1. **The running application boundary.** `test/harness/` builds the app, launches the pinned native
   workerd binary on an OS-assigned random port with a fresh temporary data directory, an env file,
   and captured stdout/stderr, waits for `/api/health`, and cleans up process, port, and temporary
   directory afterwards. It provides a cookie-jar HTTP client (`HttpClient`/`CookieJar`), a WebSocket
   client (`connectWebSocket`/`AppWebSocket`), unique identifier helpers, and bounded polling
   (`pollUntil`). Tests interact only through HTTP, WebSocket upgrades, the browser, startup logs,
   and process/data-directory lifecycle. There are no storage or network mocks and no direct
   Durable Object, SQLite, or R2 state assertions.
2. **Narrow pure functions.** `test/unit/` covers deterministic, dependency-free helpers. Today that
   is the migration planner (`planMigrations`), which validates the migration sequence, selects
   pending migrations, and refuses to run an older app against newer data.

`test/harness/*.test.ts` also self-tests the harness against local test servers and processes (cookie
jar round-trips, WebSocket headers/messages, log capture, polling, isolation and cleanup).

Coverage in this ticket:

- `test/unit/migrations.test.ts` — migration planning and definitions.
- `test/integration/health-and-spa.test.ts` — `/api/health` liveness through the real Workspace DO and
  SQLite, no sensitive details in responses, fixed Worker name / SQLite state under the fresh data
  directory, SPA index + fallback, hashed-asset immutable caching and missing-asset 404, Worker-first
  `/api` and `/ws` routing, method handling.
- `test/harness/app.test.ts` — startup on a random port with a fresh data directory, log capture,
  graceful stop and cleanup, concurrent isolation, caller-provided data directory across restarts,
  WebSocket upgrade rejection through real workerd.
- `test/harness/helpers.test.ts`, `test/harness/clients.test.ts` — polling, log capture, ID helpers,
  cookie parsing/jar, HTTP client cookies/Origin/JSON, WebSocket client messaging and timeouts.
- `test/browser/smoke.spec.ts` — Chromium loads the built SPA served by workerd, waits for the live
  health status, makes no third-party requests, renders a client-side route through SPA fallback, and
  renders at a mobile viewport without horizontal overflow.

## Project layout

```
src/
  worker/                    Worker + Workspace Durable Object (TypeScript)
    index.ts                 Worker entry; exports default fetch and Workspace DO class
    app.ts                   Worker-first routing (/api, /ws, /assets)
    routes/health.ts         GET /api/health (Worker, Workspace DO, SQLite)
    static-assets.ts         /assets/*: immutable caching, 404 for missing hashed assets
    workspace.ts             Workspace DO: single writer, SQLite, migration runner, health RPC
    migrations.ts            migration definitions + pure migration planner
    http.ts                  structured JSON responses/errors
    env.ts                   Env bindings + Workspace instance name
  web/                       React + Vite SPA (root for Vite)
    index.html, main.tsx, App.tsx, health.ts, styles.css, public/favicon.svg
test/
  harness/                   black-box app harness (app lifecycle, HTTP, WS, logs, polling, IDs)
  unit/                      pure-function unit tests
  integration/               running-app boundary tests
  browser/                   Playwright Chromium smoke
  global-setup.ts            builds the app before Vitest runs
scripts/
  build.mjs                  Vite SPA build + esbuild Worker bundle
  check-dev-stack.mjs        verifies a running Compose dev stack through the Vite port
docker/dev.Dockerfile        development image (Node 26 + pnpm + pinned workerd + esbuild)
compose.dev.yaml             containerized development stack (workerd watch + Vite HMR)
wrangler.jsonc               production-style workerd config (built assets, no_bundle)
wrangler.dev.jsonc           development workerd config (TypeScript main, watch-mode bundling)
env/development.env          development bindings passed to workerd with --env-file
```

## Runtime configuration and routing

- **Worker name:** fixed and stable as `team-chat` in both `wrangler.jsonc` and `wrangler.dev.jsonc`,
  because Durable Object namespace keys include the Worker name. Keep both configs in sync.
- **Configuration:** workerd does not read `.env` or `.dev.vars`; bindings come from the file passed
  with `--env-file`. Development uses `env/development.env` (`APP_URL=http://localhost:5173`,
  `ENVIRONMENT=development`). The test harness writes a per-run env file with
  `APP_URL=http://127.0.0.1:<random port>` and `ENVIRONMENT=test`. Public links will use `APP_URL`
  only, never the request `Host` header.
- **Production-style config (`wrangler.jsonc`):** `no_bundle: true` with the prebundled
  `dist/worker/index.js`, and experimental static assets from `dist/web` with
  `not_found_handling: "single-page-application"`. Worker-first routes are `/api`, `/api/*`, `/ws`,
  `/ws/*`, and `/assets/*`. Unknown `/api` and `/ws` paths never fall through to SPA HTML.
- **Static caching:** `/assets/*` is Worker-first so hashed Vite assets get
  `Cache-Control: public, max-age=31536000, immutable` and a missing asset returns 404 instead of the
  SPA fallback HTML. `index.html` and SPA fallback responses are served by workerd with revalidation
  (`Cache-Control: public, max-age=0, must-revalidate`).
- **Migrations:** the Workspace DO creates `schema_migrations`, reads the highest applied version,
  and applies pending migrations from `MIGRATIONS` inside one `transactionSync` when it starts. The
  baseline migration creates `app_meta`; later tickets add migrations to this list. Health checks the
  SQLite store is readable and migrated to the latest version. workerd never migrates stored state
  itself, and the database refuses to run if its schema is newer than the application.
- **Self-contained SPA:** React, styles, and the SVG favicon are bundled or served from the same
  origin. There are no third-party fonts, scripts, CDNs, analytics, or runtime external requests.
- **Data directory:** workerd stores the Workspace DO's SQLite database under
  `<data-dir>/team-chat-Workspace/` and local R2 objects under `<data-dir>/r2/` once attachments
  land. Backups and restores copy the whole data directory while workerd is stopped.

## Development status and next tickets

In scope for ticket 01 and done here: containerized Vite HMR + workerd watch development stack,
pinned workerd with fixed Worker name and SQLite Workspace DO, migration runner foundation, built
SPA served by workerd with SPA fallback, `/api/health`, black-box test harness, Vitest and Playwright
configuration with unit/integration/browser smoke tests.

Deliberately not implemented yet:

- Ticket 02: multi-stage production image, Caddy/TLS ingress, production Compose, JSON application
  logging, backup/restore.
- Ticket 03+: setup, sessions, `#general`, invites, Channels, Messages, DMs, Attachments, realtime
  WebSocket events. `/ws` stays Worker-first and returns `501 not_implemented` until ticket 10.
