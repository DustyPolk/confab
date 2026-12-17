# 06: Unified Workspace Durable Object transaction-and-effect runner

**What to build:** Deepen the Workspace Durable Object by routing its SQLite transactions and post-commit side effects (maintenance alarm scheduling, awaited cleanup sweeps, WebSocket session/User closures, and Realtime Hub fanout) through one uniform internal runner so side effects cannot drift across RPC methods while preserving PBKDF2 and R2 isolation outside DO transactions.

**Blocked by:** 01 (Live User identity projection and `user.updated` realtime broadcast), 02 (Unified local-R2 object store, Avatar rate limiting, and orphan-safe Avatar lifecycle)

**Status:** done

- [x] One internal Workspace Durable Object transaction-and-effect runner executes synchronous SQLite transactions and dispatches declared post-commit effects (alarm scheduling, awaited maintenance cleanup, socket revocation/closure, and Realtime Hub fanout) in a single deterministic order after commit.
- [x] All Workspace Durable Object RPC methods are audited and migrated onto the uniform runner, ensuring rolling session expiry updates, Avatar mutations, Attachment deletions, Member deactivations, and Message/Reaction/Read-state mutations schedule maintenance alarms and execute post-commit effects consistently.
- [x] PBKDF2 password hashing/verification and local R2 streaming remain strictly in the stateless Worker outside Workspace Durable Object SQLite transactions (preserving ADR-0001 and ADR-0005).
- [x] All four TypeScript project checks and the full unit, integration, and Playwright test suites pass without regression.

## Comments

- Merged `ticket/beta-06` (`b3f5df5`) into `integration/beta-release-readiness` via `--no-ff` merge commit `25266a5`.
