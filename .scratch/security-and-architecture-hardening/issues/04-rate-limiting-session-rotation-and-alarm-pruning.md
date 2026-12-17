# 04: Partition rate limiting, rotate sessions on password change, and prune lifecycle state

**What to build:** Replace global unauthenticated rate-limit buckets and global reset-on-success behavior with trusted client-IP and target-email partitioned buckets; collapse the 10 copy-pasted rate-limit config resolvers into a typed policy table; add per-Member Channel-creation throttling; rotate the current session token on password change; and prune expired/revoked sessions and expired rate-limit buckets during Workspace Durable Object maintenance alarms.

**Blocked by:** 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s

**Status:** done

- [x] Caddy production ingress overwrites a dedicated trusted client-IP header with Caddy's verified `{remote_host}` on every proxied request (stripping any client-supplied value); Worker code trusts that header only when an explicit trusted-proxy configuration flag is enabled (enabled in production Compose and configurable in integration tests).
- [x] Unauthenticated rate limits are partitioned by `(endpoint, clientIp)` for setup, Invite inspect/accept, and password-reset inspect/accept, and by dual `(sign_in_ip, clientIp)` + `(sign_in_email, normalizedEmail)` buckets for sign-in; successful sign-in resets only the matching email/pair bucket and never resets a global or IP-wide bucket, and Invite/reset inspect never clears unrelated failed-guess budgets.
- [x] Per-Member Channel creation (`POST /api/channels`) is rate-limited (`429 rate_limited`) via the shared policy table.
- [x] Rate-limit configuration uses one typed policy table and single `resolveRateLimit(env, policy)` function preserving all existing environment variable names and defaults, with Worker `Env` extending `ConfigEnv` and fixed-window math folded cleanly into the rate-limit module.
- [x] `POST /api/auth/me/password` mints a fresh session ID/token, returns the rotated `Set-Cookie` header, revokes all prior sessions for that User (including the previous current session), and closes stale WebSockets bound to revoked sessions.
- [x] The Workspace Durable Object maintenance alarm prunes expired/revoked `sessions` rows and expired `rate_limit_buckets` rows without disturbing active sessions or active windows.
- [x] Integration tests prove no cross-IP/cross-User login lockout DoS, no reset-on-success brute-force bypass, Channel-creation throttling, password-change session cookie rotation, and alarm pruning; unit tests cover the policy table and window math.

## Comments

- Merged `ticket/04-rate-limiting` (`0a6286c`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `a3590683c481e06baa13b09754569577151701b1`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/unit/config.test.ts test/unit/rate-limit.test.ts test/unit/backup.test.ts test/integration/auth.test.ts test/integration/channels.test.ts test/integration/profile.test.ts test/integration/invites.test.ts test/integration/password-resets.test.ts test/integration/setup.test.ts test/integration/realtime.test.ts`: passed (10/10 test files, 190/190 tests passed).
