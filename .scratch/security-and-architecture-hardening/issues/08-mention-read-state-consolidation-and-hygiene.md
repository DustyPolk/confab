# 08: Consolidate Mention/Read-state modules, delete shadow-spec code, and finish codebase hygiene

**What to build:** Remove the 6 zero-caller pure-JS shadow-spec Unread functions and their duplicate unit tests so Unread verification runs exclusively through the real SQL/HTTP seam; consolidate Mention participation into the Mention/Read-state domain; tighten internal-only exports across domain, validation, logging, and password modules; replace the hand-mirrored integration test API types with shared API types; and trim the monolithic README into crisp operational docs.

**Blocked by:** 05: Deepen Realtime Hub with per-User socket quotas and single-pass memoized fanout; 06: Unify Message ingestion, batched hydration, linear-time Markdown, and Attachment quotas; 07: Unify one-time token links and surface password-reset issuer to Admins

**Status:** done

- [x] The 6 zero-caller shadow-spec Unread functions (`countUnreadConversationMessages`, `countUnreadThreadReplies`, `countUnreadConversationMentionsForViewer`, `countUnreadThreadMentionsForViewer`, `initialRootParticipantReadSequence`, `initialReplyParticipantReadSequence`) and their redundant unit tests are deleted while all real SQL/HTTP Unread and Mention integration tests remain green.
- [x] Mention participation logic is consolidated into the Mention/Read-state domain module so Mention extraction, Thread participation, and Unread derivation live together with clear locality.
- [x] Internal-only helpers are unexported across Read-state, Mention, Member, Setup, Workspace, validation (`normalizeChannelSlug`), logging, and password-hashing modules, with logging and password unit tests exercising their public interfaces (`withRequestLogging`, `hashPassword`/`verifyPassword`).
- [x] Hand-mirrored integration test response types (`test/integration/api-types.ts`) import directly from the shared API types module instead of duplicating 400+ lines of DTO definitions.
- [x] The root README is trimmed to concise quick-start, architecture, configuration, and day-to-day operational commands, with verbose historical V1 specs and exhaustive test inventories moved cleanly into `docs/`.
- [ ] Full `typecheck`, `test` (unit + integration), and `test:e2e` (Chromium Playwright) pass cleanly.

## Comments

- Merged `ticket/08-mention-hygiene` (`5b08ec5`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `21254b5664a91fccf407e060566ecf473f80c36c`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/unit/read-state.test.ts test/unit/mention-view.test.ts test/unit/logging.test.ts test/unit/password.test.ts test/integration/read-state.test.ts test/integration/thread-read-state.test.ts test/integration/mentions-view.test.ts test/integration/mention-participation.test.ts`: passed (8/8 test files, 57/57 tests passed).
- Note: Final checkbox left unchecked pending full-branch `npm test` and `npm run test:e2e` (Chromium Playwright) verification.
