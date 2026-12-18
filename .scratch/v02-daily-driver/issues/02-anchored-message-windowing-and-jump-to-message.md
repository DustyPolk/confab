# 02: Anchored Message Windowing (`around=`/`after=`) & Jump-to-Message

**What to build:** Add bidirectional cursor pagination (`around=<sequence>` and `after=<sequence>`) to Conversation Message listing and an anchored window mode in the Web Conversation sync engine so clicking any Search result, Pin, or Mention jumps straight to historical Messages in context, highlights the target, lets the Member page both older and newer without live tail scroll-jumping, and returns to the live bottom in one click.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `GET /api/conversations/:conversationId/messages` supports mutually exclusive `before=<seq>`, `after=<seq>`, and `around=<seq>` cursors (rejecting conflicting or malformed cursor combinations with `422 validation_failed`) and returns `hasOlder`, `hasNewer`, `nextBeforeCursor`, and `nextAfterCursor` while preserving backward compatibility for `nextCursor` and `latestSequence`.
- [ ] `around=<seq>` returns a balanced window of root Messages centered around `<seq>` (respecting Conversation access rules identically to `before=`, including ADR-0003 private Channels and DMs).
- [ ] `ConversationSyncEngine` supports an anchored window mode when `hasNewer` is true: loads around a requested sequence, allows loading older and newer pages cleanly, keeps live tail `message.created` events from hijacking scroll position while still applying edits, Tombstones, Reactions, and Thread updates to visible anchored Messages, and provides a one-click `jumpToLatest()` transition back to live tail mode.
- [ ] Navigating to `/channels/:slug?message=<seq>` or `/dm/:id?message=<seq>` (optionally combined with `?thread=<rootId>&reply=<replyId>`) scrolls to and briefly highlights the targeted root Message (or opens the Thread panel and highlights the targeted Reply) and displays a "Jump to latest" bar whenever newer Messages exist below the window.
- [ ] Existing Mention deep links and Search result links navigate cleanly into the anchored window when targeting older Messages.
- [ ] Unit tests (`node:sqlite` windowing + `ConversationSyncEngine` anchored mode), live `workerd` integration tests (`around=`/`after=`/validation/access), and Playwright E2E tests (jump to older Message, highlight, "Jump to latest", and Thread Reply jump) pass.
