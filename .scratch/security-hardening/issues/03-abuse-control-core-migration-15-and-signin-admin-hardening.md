# 03: Abuse-Control Core, Migration 15 & Sign-In/Admin Hardening

**What to build:** Deepen the rate-limit and client-IP modules into a policy-driven Workspace Abuse-Control module backed by additive SQLite Migration 15, eliminating single-IP global sign-in lockout, closing IPv6 throttle evasion, bounding bucket maintenance pruning, and stopping Admin Invite, password-reset, and Membership mutations from resetting their own rate-limit buckets on success.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Additive SQLite Migration 15 adds an indexed `expires_at` column to `rate_limit_buckets` and a `BEFORE INSERT` trigger on `message_reactions` capping distinct Reaction emoji per Message at 50 (still allowing additional Members to react with an emoji already present on that Message).
- [ ] Client-IP resolution normalizes IPv4-mapped IPv6 addresses to IPv4 and canonicalizes native IPv6 addresses (compressed, full, or zone-qualified) to their `/64` prefix before bucket keying, falling back safely on unparseable values.
- [ ] The Abuse-Control policy table declaratively encodes each action's default limits, window, environment variable names, partition kind, and `resetOnSuccess` boolean, including new policies for global sign-in circuit breaker, Message send/edit, Reaction toggle, Display name update, and WebSocket upgrades (per-User and per-IP).
- [ ] Sign-in atomically enforces three buckets—per-IP spraying (`signInIp`), per-`(clientIp, email)` targeted attempts (`signIn`, reset on successful sign-in for that pair), and a high-threshold global per-email circuit breaker (`signInEmailGlobal`, default 100 / 900s)—so failed attempts from one IP cannot lock a User out from their legitimate IP, while preserving dummy password work and uniform `401 invalid_credentials`.
- [ ] Admin Invite creation, Invite revocation, password-reset issuance, and Membership updates no longer reset their rate-limit buckets upon success (`resetOnSuccess: false`), preventing unbounded growth of append-only audit tables.
- [ ] Bucket maintenance pruning deletes expired rows in indexed bounded batches (e.g., `LIMIT 500`), safely handles legacy pre-migration rows with `expires_at IS NULL`, and keeps the maintenance alarm scheduled when additional expired rows remain.
- [ ] New abuse-control environment variables and defaults are documented in the production environment template.
- [ ] In-process `node:sqlite` unit tests (with controllable `nowMs`) and live `workerd` integration tests (with trusted proxy IP forwarding) prove dual-IP sign-in isolation, global emergency cap behavior, IPv6 `/64` bucket sharing, Admin rate-limit enforcement across consecutive successes, bounded pruning, and Migration 15 schema/trigger enforcement.
