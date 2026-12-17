# 04: Uniform Workspace DO Access & WebSocket Frame Discipline

**What to build:** Close three Workspace Durable Object authorization and protocol seam inconsistencies so Member directory reads enforce in-DO active-Membership checks, unsolicited client WebSocket frames close immediately with `1008 Policy Violation`, and posting into a DM with a deactivated DM participant is consistently rejected across every posting route while keeping DM history readable.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] The Workspace Durable Object Member directory read accepts `actingUserId`, re-checks active Membership inside its SQLite transaction, returns a typed forbidden/inactive outcome when the caller is not an active Member, and the HTTP route translates it consistently with all other Member routes.
- [x] All Member- and Admin-scoped Workspace Durable Object RPCs consistently verify active Membership/Admin authority inside their DO transaction.
- [x] The server-push-only WebSocket message handler immediately closes any connection that sends an unsolicited client text or binary frame with WebSocket close code `1008` and reason `"Policy Violation"`.
- [x] Sending a new Message to an existing DM via Conversation-by-ID or sending a Thread Reply inside a DM checks that the other DM participant holds an active Membership, returning the same `409` deactivated-participant error already returned by the DM-by-User route.
- [x] Reading historical Messages, reading Threads, and updating Read positions in a DM with a deactivated DM participant remain fully permitted so the active Member can still read history and clear Unread state.
- [x] Unit tests (`node:sqlite`) and live `workerd` integration tests prove in-DO rejection of inactive callers on Member directory reads, immediate `1008` closure on client-sent WebSocket frames, and consistent `409` rejection + read-only preservation across all DM posting and reading routes.

## Comments

- Implemented on `ticket/sec-04` (`ba6a4ef`), merged into `integration/security-hardening` via `a6572f1`, and aligned legacy DM deactivation test in `test/integration/mentions.test.ts`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 623/623 unit+harness tests, 290/290 integration tests, and 70/70 Playwright E2E tests.
