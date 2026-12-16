# 02: Self-hosted production stack and ingress

**What to build:** A self-hoster can build and start the production stack with one Compose command on a single Linux host, reach the app through Caddy over HTTPS, and trust the hardened workerd container, health checks, and logs.

**Blocked by:** 01 — Walking skeleton and black-box test harness

**Status:** done

- [x] A multi-stage production build compiles the SPA and prebundles the Worker into an image based on the pinned workerd image, requiring no build tools or shell at runtime.
- [x] The production app runs as a non-root user with a read-only root filesystem, a named data volume, read-only environment configuration, dropped capabilities, and a 30-second stop grace period.
- [x] Production Compose runs workerd on a private network with Caddy publishing ports 80/443, automatically managing TLS for a configured domain, proxying HTTP and WebSockets, compressing responses, writing JSON access logs, and actively checking the health endpoint. Live WebSocket verification through Caddy lands with ticket 10.
- [x] The app emits JSON log lines to stdout and never logs passwords, session tokens, invite/reset tokens, Attachment bytes, or message bodies; workerd runtime logs remain plain text and Caddy access logs are JSON.
- [x] A production-like smoke verifies the SPA, health endpoint, HTTPS/ingress behavior or a documented local-CA/HTTP equivalent, and log output; the deployment configuration, required environment variables, and TLS requirements are documented.
- [x] No external object store, database, SMTP, CDN, or managed service is required or introduced by the production stack.

## Comments

- **Merge:** `ticket/02-production-stack` (`a73949a`, `149c294`, `9b00005`) merged into `integration/team-chat-v1` in merge commit `3d048d2` (`3d048d205045ace2a8afbf058f6d064865be4faf`); clean `--no-ff` merge, no conflicts; branch was based on the then-current integration tip `10b9ce9`.
- **Verification (2026-12-16, main checkout on the merged integration branch):**
  - `pnpm install --frozen-lockfile` — lockfile up to date; no dependency changes (only the `smoke:production` script was added to `package.json`).
  - `pnpm typecheck` — passed (worker, web, node/test, and browser projects).
  - `pnpm test` — 7 files, 51 tests passed: `test/unit/migrations.test.ts` (9), `test/unit/logging.test.ts` (10), `test/integration/logging.test.ts` (2), `test/harness/helpers.test.ts` (8), `test/harness/clients.test.ts` (8), `test/integration/health-and-spa.test.ts` (10), `test/harness/app.test.ts` (4).
  - `pnpm test:e2e` — 3 Chromium Playwright tests passed (built SPA load with live health, SPA fallback client route, mobile viewport).
  - `pnpm smoke:production` — passed all seven checks on the merged branch:
    - Production image: `team-chat:production` runs pinned workerd `1.20261214.1` (reports `workerd 2026-12-14`), user `65532:65532`, expected serve flags and `org.team-chat.workerd-version` label, and contains no `/bin/sh`, Node, or pnpm.
    - Compose configuration and container hardening: only `caddy` and `workerd`; workerd non-root `65532:65532`, read-only rootfs, `cap_drop: ALL`, `no-new-privileges`, no published host ports, 30s stop grace period, read-only env file bind, named `/data` volume owned by `65532:65532`, and only the private internal `backend` network. Caddy `2.11.9` is read-only with `cap_drop: ALL` plus `NET_BIND_SERVICE` and loopback-published 80/443.
    - TLS and ingress: TLSv1.3 via Caddy's internal CA (`Caddy Local Authority - ECC Intermediate`), HTTP→HTTPS 308 redirect, SPA and SPA fallback served by workerd, hashed-asset immutable caching, gzip and zstd responses decoding to the identity body, Worker-first JSON 404 for unknown API paths, missing-asset 404, `/ws` upgrade proxied through Caddy to workerd's structured `501 not_implemented`, and canary Cookie/Authorization/body values sent.
    - Caddy logs: 13 JSON access entries on stdout and 24 JSON runtime entries on stderr, with TLS metadata, status, and duration present; request/response headers stripped and no canaries in either stream.
    - Application logs and active health checks: JSON request events on stdout (health 200, missing API 404 warn, POST health 405 warn, hashed asset, `/ws` 501), plain-text workerd `Listening on` on stderr, no query strings in logged paths, and no canaries; Caddy's active `/api/health` probes observed with 4999 ms spacing and no client traffic.
    - Failover, recovery, and persistence: graceful SIGTERM stop exited 0 in 227 ms; Caddy returned 503 while workerd was down and recovered to 200 after restart; Workspace SQLite files persisted in the `/data` volume across the restart.
  - Cleanup after the smoke: no leftover smoke containers, volumes, networks, `/tmp/team-chat-production-smoke-*` directories, or listeners on loopback 80/443; working tree clean. The built `team-chat:production` image and cached base images remain as expected.
- **Acceptance status:** all six criteria verified and ticked. Live WebSocket traffic through Caddy is deferred to ticket 10 (the app's `/ws` stays Worker-first and returns structured `501`; the smoke proves the upgrade path is proxied through Caddy to workerd). The backup/restore drill is deferred to ticket 18 (the smoke verifies graceful stop and `/data` persistence across a restart, and `docs/deployment.md` records the prerequisites).
- **Deviations / implementation notes:**
  - **Caddy URI query logging:** Caddy access logs record `request.uri`, which includes any query string sent by a client. The application logger reduces URLs to a bounded pathname and drops query strings and fragments, and `test/integration/logging.test.ts` sends query-string canaries to prove they never reach application logs. Invite and reset tokens are specified to travel in the URL fragment and POST bodies, never query strings, so they will not appear in Caddy access-log URIs (noted in `docker/Caddyfile` and `docs/deployment.md`).
  - **Automatic TLS vs local verification:** `docker/Caddyfile` configures automatic HTTPS/ACME for `TEAM_CHAT_DOMAIN` with `TEAM_CHAT_ACME_EMAIL`, and `docs/deployment.md` documents DNS/port requirements and the local internal-CA and plain-HTTP equivalents. Local smoke verification uses Caddy's internal CA for `localhost`; public ACME issuance is not exercised locally.
  - **Safe logging seam:** `src/worker/logging.ts` accepts only allowlisted metadata (method, pathname, status, duration, safe error name, safe check label, fixed messages). `src/worker/index.ts` wraps the Worker fetch handler with `withRequestLogging` (returning a safe structured 500 on unhandled errors), and `src/worker/routes/health.ts` routes health-failure logging through it. Future endpoints must log through this module; the first-run setup URL/token printed in startup logs by ticket 03 is the sole intentional secret exception, as documented.
  - **Configuration hygiene:** `env/production.env` is gitignored; `env/production.env.example` is committed. The smoke generates a temporary env file with `TEAM_CHAT_DOMAIN=localhost` and removes it on exit, so it needs free loopback ports 80/443 and Docker but no public DNS or checked-in secrets.
