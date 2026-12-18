# 05: Notification Preferences, Conversation Muting & Browser Alerts

**What to build:** Persist per-Conversation Notification preferences (`all`, `mentions`, `muted`) on the server with live cross-tab sync, surface muted state and alert-eligible unread counts in the sidebar, browser tab title, and favicon, and deliver per-device desktop notifications and synthesized Web Audio chimes when backgrounded or viewing another Conversation.

**Blocked by:** 01 (Migration 16, FTS5 Full-Text Search & `/search` View)

**Status:** done

- [x] `GET /api/conversations` includes `notificationPreference` (`"all" | "mentions" | "muted"`) on every `ConversationSummary`, defaulting to `"all"` for DMs and `"mentions"` for Channels when no explicit preference row exists.
- [x] `PUT /api/conversations/:conversationId/notifications` validates `{ "level": "all" | "mentions" | "muted" }`, enforces active Conversation access inside the Workspace DO transaction (ADR-0003), persists the preference, and broadcasts targeted `notification-preference.updated` to the acting Member's open tabs.
- [x] `SidebarSyncStore` folds `notification-preference.updated` live and computes alert-eligible unread counts: `"all"` counts all unread Messages/Replies from others; `"mentions"` counts direct Mentions and unread Replies in participated Threads while keeping sidebar unread counts visible; `"muted"` dims the sidebar row and suppresses desktop alerts, chimes, tab-title counts, and regular unread badges (showing only a subtle silent sidebar `@` badge if directly mentioned).
- [x] The browser tab title (`(<count>) <view> — <workspace>`) and favicon unread indicator update live from alert-eligible unread counts and clear automatically as Messages are read.
- [x] A testable browser-alert module (wrapping browser `Notification` API + synthesized Web Audio two-tone chime with zero external media requests, behind a clean adapter seam) reads per-device desktop-notification and sound toggles from `localStorage`, fires only when `document.hidden` or the incoming Message is in a different Conversation than the active view (never for own Messages), and focuses/navigates directly to the Conversation or Thread when clicked.
- [x] Members can change per-Conversation Notification preference from each Conversation header and configure per-device desktop notification permission and sound chime toggles in the profile dialog.
- [x] Unit tests (SidebarSyncStore mute/alert counts + browser-alert spy adapter), live `workerd` integration tests (defaults, updates, access checks, cross-tab realtime, restart persistence), and Playwright E2E tests pass.

## Comments

- Implemented on `ticket/v02-05` (`98d19da`), merged into `integration/v02-daily-driver` via `7ef74b0`, and fixed synchronous `sidebarStore` alert reads + reload-persistent `unreadThreadReplyCount` + live `"all"` Thread Reply alert counts in `432ecab`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
