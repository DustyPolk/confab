# 01: Walking skeleton and black-box test harness

**What to build:** A developer can start the application with one containerized development command and see a real React/Vite SPA served by pinned workerd, a live health endpoint backed by the Workspace Durable Object, and a repeatable black-box test harness that launches the built app with a fresh data directory. This is the walking skeleton every later ticket builds on.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A single containerized development workflow runs Vite with HMR and workerd in watch mode, with source bind-mounted, dependencies containerized, and the SPA reachable through the Vite port while API and WebSocket traffic is proxied to workerd.
- [x] The app builds and runs against the pinned workerd version with its fixed Worker name, a Workspace Durable Object using SQLite storage, a migration runner initialized for future schema migrations, and the built SPA served by workerd with SPA fallback.
- [x] A health endpoint reports Worker and Workspace DO liveness without exposing sensitive details; binding checks are extended when bindings are introduced.
- [x] A black-box test harness starts the production-style built app under pinned workerd on a random port with a fresh temporary data directory, captures stdout/stderr for later setup-token use, and provides cookie-jar HTTP and WebSocket clients, unique identifier helpers, and bounded polling utilities.
- [x] The harness runs at least one integration smoke test through the running app boundary and one narrow pure-function unit test; test processes, ports, and temporary data directories are cleaned up afterward.
- [x] Vitest is configured for unit and integration tests and Playwright is configured for Chromium browser tests; a basic browser smoke can load the served SPA.
- [x] No host Node installation is required for the normal development workflow, and no third-party CDN or external runtime service is required to load the SPA.

## Comments

- **Merge:** `ticket/01-walking-skeleton` (`6197328`, `4fff57d`) merged into `integration/team-chat-v1` in merge commit `0aa1801` (clean `--no-ff` merge, no conflicts; branch was based on the then-current integration tip `0cac32d`).
- **Verification (2026-12-16, main checkout on the merged integration branch):**
  - `pnpm install --frozen-lockfile` — lockfile up to date; 56 packages reused.
  - `pnpm typecheck` — passed (worker, web, node/test, and browser projects).
  - `pnpm test` — 5 files, 39 tests passed: `test/unit/migrations.test.ts` (9), `test/harness/clients.test.ts` (8), `test/harness/helpers.test.ts` (8), `test/integration/health-and-spa.test.ts` (10), `test/harness/app.test.ts` (4).
  - `pnpm test:e2e` — 3 Chromium Playwright tests passed (SPA load with live health, SPA fallback client route, mobile viewport); the smoke asserts no third-party requests, failed requests, or console errors.
  - `pnpm build` — produced `dist/web` (SPA) and `dist/worker/index.js`; `pnpm exec workerd --version` reports `workerd 2026-12-14` (pinned `1.20261214.1`).
  - Docker dev stack — `docker compose -f compose.dev.yaml build` succeeded; `docker compose -f compose.dev.yaml up -d --wait` started workerd in `--watch` mode and Vite with HMR; `node scripts/check-dev-stack.mjs` passed all four checks through the Vite port (API proxy and health with DO/storage `ok`, Vite SPA shell with HMR client, Worker-first `/api` JSON 404, `/ws` upgrade proxied to workerd returning `501` JSON); stack stopped cleanly with `docker compose -f compose.dev.yaml down`. Live edit HMR/watch reload was verified by the implementer and documented in README; not repeated during merge.
  - Cleanup checks after the suites: no leftover `workerd` processes or `/tmp/team-chat-app-*` temporary data directories; working tree clean.
- **Acceptance status:** all seven criteria verified and ticked. `/ws` stays Worker-first and returns structured `501 not_implemented` JSON until ticket 10; production image, Caddy, auth, and backups remain deferred to later tickets.
- **Deviations / implementation notes:**
  - Worker-first routing is extended beyond `/api`, `/api/*`, and `/ws` to also cover `/ws/*` and `/assets/*` (documented in `wrangler.jsonc`, `src/worker/app.ts`, and README). `/assets/*` is Worker-first so hashed assets receive immutable cache headers and a missing asset returns 404 instead of SPA HTML; `/ws/*` keeps unknown WebSocket paths from falling through to the SPA.
  - The development image bakes `node_modules` into the image rather than mounting named volumes (a wording difference from the spec's Implementation Decisions); dependencies are still containerized and no host Node is needed, but the image must be rebuilt after `package.json` or `pnpm-lock.yaml` changes (documented in README).
  - Integration tests inspect the workerd data-directory layout (`team-chat-Workspace/*.sqlite`) via `readdirSync` to confirm SQLite-backed Workspace DO storage; they do not open SQLite or access DO internals, and there are no storage or network mocks in application tests.
  - `test/harness/clients.test.ts` self-tests the harness HTTP/WebSocket clients against local throwaway test servers; all application-level tests run against the real pinned workerd app boundary.
