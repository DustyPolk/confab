# 08: Consolidate Mention/Read-state modules, delete shadow-spec code, and finish codebase hygiene

**What to build:** Remove the 6 zero-caller pure-JS shadow-spec Unread functions and their duplicate unit tests so Unread verification runs exclusively through the real SQL/HTTP seam; consolidate Mention participation into the Mention/Read-state domain; tighten internal-only exports across domain, validation, logging, and password modules; replace the hand-mirrored integration test API types with shared API types; and trim the monolithic README into crisp operational docs.

**Blocked by:** 05: Deepen Realtime Hub with per-User socket quotas and single-pass memoized fanout; 06: Unify Message ingestion, batched hydration, linear-time Markdown, and Attachment quotas; 07: Unify one-time token links and surface password-reset issuer to Admins

**Status:** ready-for-agent

- [ ] The 6 zero-caller shadow-spec Unread functions (`countUnreadConversationMessages`, `countUnreadThreadReplies`, `countUnreadConversationMentionsForViewer`, `countUnreadThreadMentionsForViewer`, `initialRootParticipantReadSequence`, `initialReplyParticipantReadSequence`) and their redundant unit tests are deleted while all real SQL/HTTP Unread and Mention integration tests remain green.
- [ ] Mention participation logic is consolidated into the Mention/Read-state domain module so Mention extraction, Thread participation, and Unread derivation live together with clear locality.
- [ ] Internal-only helpers are unexported across Read-state, Mention, Member, Setup, Workspace, validation (`normalizeChannelSlug`), logging, and password-hashing modules, with logging and password unit tests exercising their public interfaces (`withRequestLogging`, `hashPassword`/`verifyPassword`).
- [ ] Hand-mirrored integration test response types (`test/integration/api-types.ts`) import directly from the shared API types module instead of duplicating 400+ lines of DTO definitions.
- [ ] The root README is trimmed to concise quick-start, architecture, configuration, and day-to-day operational commands, with verbose historical V1 specs and exhaustive test inventories moved cleanly into `docs/`.
- [ ] Full `typecheck`, `test` (unit + integration), and `test:e2e` (Chromium Playwright) pass cleanly.
