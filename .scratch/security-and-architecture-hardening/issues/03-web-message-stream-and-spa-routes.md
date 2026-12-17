# 03: Deepen Web Message stream and consolidate SPA route registry

**What to build:** Eliminate ~600+ lines of duplicated timeline, mutation, realtime reconciliation, pagination, and composer logic between the Conversation timeline and Thread panel by introducing one deep Web Message-stream and composer module, delete the single-caller `ChannelTimeline` pass-through, consolidate the 6 scattered SPA route files and 5 copy-pasted modifier-click guards into one shared route registry and SPA link helper, and remove the unused `fetchWorkspace` client export.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `ChannelTimeline` is deleted and its 4 Channel-specific props are passed directly from the Channel page.
- [x] One deep Web Message-stream controller and shared composer/older-pagination module backs both Conversation timelines (Channels and DMs) and Thread panels, encapsulating optimistic send/retry, edit/delete/Reaction mutations (including `409 message_deleted` refetch), sequence-gap resync, reconnect reload, Read-position advancement scheduling, Attachment drafts, and `@handle` Mention autocomplete.
- [x] All SPA route constants, path builders, and a discriminated-union `parseAppRoute(pathname, search)` parser live in one shared SPA routes module (replacing the scattered admin/channel/DM route files), consumed by both the top-level router and navigation shell.
- [x] One shared SPA link / modified-click helper replaces all 5 duplicated `isModifiedClick` checks across pages and the shell; unused `fetchWorkspace` is removed from the Web HTTP client.
- [x] Pure-function unit tests cover the consolidated SPA route parser/builders, and existing unit, integration, and Playwright browser smoke tests pass cleanly across Channels, DMs, Threads, and SPA navigation.

## Comments

- Merged `ticket/03-web-message-stream` (`ca36a1b`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `6bb796da505c113790711f5f7f960ea9bba47ecf`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `TEAM_CHAT_SKIP_BUILD=1 ./node_modules/.bin/vitest run test/unit`: passed (32/32 test files, 514/514 tests passed, including `test/unit/routes.test.ts`).
