# 06: Channel Topics & Conversation Pins

**What to build:** Add editable Channel topics displayed in Channel headers (Admin-only on `#general`, any active Channel member on other Channels) and Conversation-level Pinned Messages (any live root Message or Reply, capped at 25 per Conversation, auto-unpinned on Tombstone) with live realtime sync and a docked Pins pane that jumps directly to pinned Messages or Threads.

**Blocked by:** 01 (Migration 16, FTS5 Full-Text Search & `/search` View), 02 (Anchored Message Windowing & Jump-to-Message)

**Status:** done

- [x] `PATCH /api/channels/:channelId/topic` accepts `{ "topic": string | null }` (trimmed, empty normalized to `null`, max 250 code points), enforces `Admin` authority on `#general` (`403 forbidden` for ordinary Members) and active Channel membership on all other Channels (`403 channel_member_required` / `404 channel_not_found`), enforces the `channelTopic` per-Member rate limit, updates `channels.topic`, and broadcasts `conversation.updated` with the updated `topic` (also returned on `GET /api/channels` and `GET /api/conversations`).
- [x] `GET /api/conversations/:conversationId/pins` returns pinned Messages newest-pinned-first (`{ pins: [{ message, pinnedBy, pinnedAt }] }`) with strict ADR-0003 Conversation access enforcement.
- [x] `POST /api/conversations/:conversationId/pins` (`{ "messageId" }`) and `DELETE /api/conversations/:conversationId/pins/:messageId` enforce `checkConversationPostAccess` (so deactivated DMs return `409 member_not_active` while reads stay allowed), enforce the `pinToggle` per-Member rate limit, reject Tombstones (`409 message_deleted`) and foreign Messages (`404 message_not_found`), enforce the 25-pin cap (`422 pin_limit_reached`, backed by Migration 16's SQLite trigger), behave idempotently on repeated pin/unpin, and broadcast `pin.updated` to authorized Conversation members.
- [x] Deleting a pinned Message into a Tombstone atomically removes its Pin row in the same transaction and broadcasts `pin.updated` alongside `message.deleted`.
- [x] The Web UI displays the Channel topic in the Channel header with an Edit Topic control for authorized members, adds Pin/Unpin controls to Message hover actions, and adds a docked Pins pane (mutually exclusive with Thread and Channel Members panes) with unpin controls and click-to-jump navigation to the pinned Message or Thread.
- [x] Unit (`node:sqlite` triggers & domain rules), live `workerd` integration (topic auth/clear/rate-limit, pin/unpin/cap/Tombstone/ADR-0003/deactivated-DM/realtime), and Playwright E2E tests pass.

## Comments

- Implemented on `ticket/v02-06` (`27b2d9f`), merged into `integration/v02-daily-driver` via `29897f8`, and cleaned dead `MESSAGE_SELECT` + Tombstone error wording in `432ecab`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
