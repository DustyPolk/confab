# 07: Interval-Rolled Session Auth & Single-Pass WebSocket Upgrade

**What to build:** Eliminate per-read SQLite write and alarm-scan amplification on the single Workspace Durable Object by rolling session expiry on a coarse 1-hour interval (automatically refreshing `Set-Cookie` on any authenticated response that rolls), and collapse `/ws` authentication to a single authoritative Workspace Durable Object check with per-User and per-IP upgrade rate limiting.

**Blocked by:** 03 (Abuse-Control Core, Migration 15 & Sign-In/Admin Hardening)

**Status:** done

- [x] `authenticateSession` always verifies session existence, `revoked_at IS NULL`, `nowMs < expires_at`, and active Membership synchronously, but only writes `UPDATE sessions` and returns `rolled: true` when at least `SESSION_ROLL_INTERVAL_MS` (1 hour) has elapsed since `last_used_at` (or when `last_used_at` is unparseable).
- [x] Unrolled authenticated reads execute zero SQLite writes and skip scheduling the post-commit maintenance alarm scan; rolled sessions schedule maintenance as before.
- [x] Whenever an authenticated HTTP request rolls the session (`rolled === true`), the central HTTP router response path refreshes the session `Set-Cookie` header automatically (unless the route handler explicitly set or cleared `Set-Cookie`, such as logout or password rotation), keeping browser cookie `Max-Age` aligned with server rolling expiry across long-lived tabs.
- [x] The Worker `/ws` route validates HTTP method, `Upgrade: websocket`, exact `Origin`, and session cookie presence at the edge without calling `authenticateSession` first, delegating the single authoritative session verification and upgrade handling to the Workspace Durable Object.
- [x] WebSocket upgrade handling enforces per-IP unauthenticated upgrade throttling and per-User upgrade throttling (returning `429 rate_limited` with `Retry-After`) alongside the existing concurrent-socket cap, invoking maintenance alarm scheduling only when session or rate-limit state changed.
- [x] Unit tests (`node:sqlite` with controllable `nowMs`) and live `workerd` integration tests prove read-only auth inside the 1-hour interval, instant rejection of revoked/deactivated sessions without waiting for the interval, `Set-Cookie` refresh upon rolling, single-pass `/ws` upgrade, and `/ws` upgrade rate limiting.

## Comments

- Implemented on `ticket/sec-07` (`7e7fb3e`), merged into `integration/security-hardening` via `d1660b5`, and hardened in `c266077` so rolled `/ws` `101` upgrades emit `Set-Cookie` and `429`/socket-capped upgrades never roll `sessions`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 623/623 unit+harness tests, 290/290 integration tests, and 70/70 Playwright E2E tests.
