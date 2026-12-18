# 01: Migration 16, FTS5 Full-Text Search & `/search` View

**What to build:** Ship additive SQLite Migration 16 (supporting Search, Channel topics, Pins, and Notification preferences), add Abuse-Control policies for Search, Channel topics, and Pins, maintain an in-DO SQLite FTS5 index atomically across Message creation, editing, and Tombstoning, expose a safe ADR-0003-scoped full-text search endpoint with inline filters, and wire a `/search` view into the top bar and Quick Switcher.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Additive SQLite Migration 16 (`LATEST_SCHEMA_VERSION = 16`) creates `message_search_fts` (backfilled from all existing live Messages and their Attachment filenames), adds `channels.topic` (`NULL` or 1–250 chars), creates `conversation_pins` with live-Message, Conversation-match, immutability, and 25-pin cap triggers, and creates `conversation_notification_preferences` (`all` | `mentions` | `muted`).
- [x] The Abuse-Control policy table includes configurable per-Member limits for `search` (default 60 / 60s), `channelTopic` (default 20 / 900s), and `pinToggle` (default 60 / 60s), documented in the production environment template.
- [x] `message_search_fts` updates atomically inside the same SQLite transaction as Message creation (root Messages, DMs, Replies, indexing body + claimed Attachment filenames), Message editing (updating indexed body while keeping Attachment filenames), and Tombstoning (deleting the FTS5 row immediately).
- [x] Safe query parsing extracts `in:#slug`, `from:@handle`, and `has:attachment` filters, supports prefix plain terms and quoted `"exact phrases"`, escapes arbitrary punctuation/FTS5 operators so no query causes a syntax error, supports filter-only queries, and rejects empty queries with `422 validation_failed`.
- [x] `GET /api/search` enforces active Membership and `search` rate limiting inside the Workspace DO, filters results strictly to Conversations the caller currently belongs to before cursor pagination (ADR-0003, zero Admin override, zero-leak empty results for unknown or inaccessible `in:`/`from:` filters), returns newest-first results with canonical `Message` DTOs, Conversation/Thread context, and plain-text match highlight metadata (never raw HTML), and supports cursor paging (`limit` default 25, max 50).
- [x] The Web app adds a `/search` route reachable from the top bar (`Cmd/Ctrl+Shift+F`) and from Quick Switcher, displays filter controls and highlighted results with Conversation/Thread context, and links each result to its Conversation (`?message=<seq>`, plus `?thread=<rootId>&reply=<replyId>` for Replies).
- [x] Unit (`node:sqlite` Migration 16 + query parser), live `workerd` integration (indexing, filters, privacy/zero-leak, edits, Tombstones, Attachment filenames, pagination, rate limiting), and Playwright E2E tests pass.

## Comments

- Implemented on `ticket/v02-01` (`8d15e78`), merged into `integration/v02-daily-driver` via `419831e`, and aligned SearchPage glossary wording in `432ecab`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
