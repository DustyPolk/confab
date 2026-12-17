# 05: Deepen Realtime Hub with per-User socket quotas and single-pass memoized fanout

**What to build:** Cap concurrent WebSocket connections per User in the Realtime Hub, collapse the 5 duplicated fanout loops and 2–3 separate post-commit Workspace DO transactions into one single-pass memoized snapshot delivery engine, move Mention/Read-position delivery targeting out of the Workspace Durable Object into the Realtime Hub, absorb socket-tag helpers internally, and unify Workspace DO logging onto the central allowlist-only Worker logging module.

**Blocked by:** 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s; 04: Partition rate limiting, rotate sessions on password change, and prune lifecycle state

**Status:** done

- [x] WebSocket upgrade acceptance enforces a configurable per-User concurrent socket cap (default `16`), rejecting excess connections with `429 rate_limited` without disrupting existing active sockets.
- [x] One internal `deliverToSockets` engine replaces all 5 duplicated socket-iteration loops in the Realtime Hub and memoizes session/Membership revocation checks per `(sessionId, userId)` and Conversation access per `(conversationId, userId)` within a single post-commit `transactionSync`.
- [x] High-level Realtime Hub publishers own Mention, self-Mention, Thread-participation, and Read-position recipient targeting (moved out of the Workspace Durable Object) and emit both Conversation/Message frames and affected-User `read-state.updated` frames in a single pass per mutation.
- [x] Socket-tag serialization is absorbed into the Realtime Hub, the unused `REALTIME_CLOSE_CODES` import is removed from the Workspace Durable Object, and Workspace Durable Object startup/setup/maintenance logging routes through the central Worker logging module (preserving `SAFE_ERROR_NAME` sanitization).
- [x] Integration tests verify the per-User WebSocket cap (`429` over limit, active tabs unaffected) and confirm all realtime Message, Edit, Delete, Reply, Reaction, Mention, Read-position, and revocation behaviors pass across multi-tab and multi-User sessions.

## Comments

- Merged `ticket/05-realtime-hub` (`693b630`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `9693ac6ebef786dfc390b65e75695a9b7bcc1b5c`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/unit/config.test.ts test/unit/logging.test.ts test/unit/realtime.test.ts test/integration/realtime.test.ts test/integration/mentions-realtime.test.ts test/integration/read-state-realtime.test.ts test/integration/logging.test.ts`: passed (7/7 test files, 104/104 tests passed).
