# 02: Anchored Message Windowing (`around=`/`after=`) & Jump-to-Message

**What to build:** Add bidirectional cursor pagination (`around=<sequence>` and `after=<sequence>`) to Conversation Message listing and an anchored window mode in the Web Conversation sync engine so clicking any Search result, Pin, or Mention jumps straight to historical Messages in context, highlights the target, lets the Member page both older and newer without live tail scroll-jumping, and returns to the live bottom in one click.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `GET /api/conversations/:conversationId/messages` supports mutually exclusive `before=<seq>`, `after=<seq>`, and `around=<seq>` cursors (rejecting conflicting or malformed cursor combinations with `422 validation_failed`) and returns `hasOlder`, `hasNewer`, `nextBeforeCursor`, and `nextAfterCursor` while preserving backward compatibility for `nextCursor` and `latestSequence`.
- [x] `around=<seq>` returns a balanced window of root Messages centered around `<seq>` (respecting Conversation access rules identically to `before=`, including ADR-0003 private Channels and DMs).
- [x] `ConversationSyncEngine` supports an anchored window mode when `hasNewer` is true: loads around a requested sequence, allows loading older and newer pages cleanly, keeps live tail `message.created` events from hijacking scroll position while still applying edits, Tombstones, Reactions, and Thread updates to visible anchored Messages, and provides a one-click `jumpToLatest()` transition back to live tail mode.
- [x] Navigating to `/channels/:slug?message=<seq>` or `/dm/:id?message=<seq>` (optionally combined with `?thread=<rootId>&reply=<replyId>`) scrolls to and briefly highlights the targeted root Message (or opens the Thread panel and highlights the targeted Reply) and displays a "Jump to latest" bar whenever newer Messages exist below the window.
- [x] Existing Mention deep links and Search result links navigate cleanly into the anchored window when targeting older Messages.
- [x] Unit tests (`node:sqlite` windowing + `ConversationSyncEngine` anchored mode), live `workerd` integration tests (`around=`/`after=`/validation/access), and Playwright E2E tests (jump to older Message, highlight, "Jump to latest", and Thread Reply jump) pass.

## Comments

- Implemented on `ticket/v02-02` (`085cbfc`), merged into `integration/v02-daily-driver` via `d0ad09f`, shared `HIGHLIGHT_DURATION_MS` in `432ecab`, and aligned `release-smoke.spec.ts` Mention deep-link URL assertions.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
