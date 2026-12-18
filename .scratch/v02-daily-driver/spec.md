# Team Chat v0.2 — Daily-Driver Features & Beta Release Polish

Status: ready-for-agent

## Problem Statement

While Team Chat `v0.1.0-beta.2` delivers secure core messaging, Threads, Mentions, Reactions, Attachments, Avatars, and backup/restore operations, four everyday gaps still create friction for a small team adopting it as a daily-driver Slack replacement:

1. **No way to find past Messages or jump into deep history.** Members can navigate between Channels and DMs via Quick Switcher, but cannot search past Message bodies, Reply bodies, or Attachment filenames—nor jump directly to an older Message buried hundreds of sequences back in a Conversation.
2. **No background-tab awareness or noise control.** Unread counts only appear when looking directly at the sidebar: there is no tab-title unread count, no desktop notification or optional sound chime for DMs and Mentions, and no way to mute noisy Channels or adjust per-Conversation notification levels across devices.
3. **Missing everyday team-chat polish.** Members cannot tell at a glance who is currently online, cannot set a Channel topic to communicate a Channel's purpose, cannot Pin key Messages for quick reference in a Conversation, cannot paste screenshots or drag-and-drop files straight into composers, and cannot open inline image Attachments in a full-size Lightbox.
4. **Release documentation and operational scripts lag behind recent milestones.** Release notes, the feature reference, and the README need updates for Migration 15 (security hardening) plus `v0.2`'s new migrations and controls, and the production smoke and backup/restore verification scripts need coverage for the new persistent state.

## Solution

Deliver a cohesive `v0.2` daily-driver release on top of the existing single-node `workerd` + singleton Workspace Durable Object + local R2 architecture (respecting ADRs 0001–0007):

1. **In-DO Full-Text Search & Anchored Jump-to-Message**: Index live Message bodies, Reply bodies, and Attachment filenames in an SQLite FTS5 virtual table inside the Workspace DO (ADR-0006), expose a rate-limited, ADR-0003-scoped search endpoint with safe query parsing and `in:#slug` / `from:@handle` / `has:attachment` filters, add `/search` wired into the top bar and Quick Switcher, and add `around=`/`after=` pagination with an anchored window mode ("Jump to latest") so clicking any Search result, Pin, or Mention lands directly on the target Message in context.
2. **Server-Persisted Notification Preferences & Browser Alerts**: Persist per-`(Membership, Conversation)` Notification preferences (`all`, `mentions`, `muted`) in Workspace SQLite synced live across tabs, dim muted Conversations in the sidebar, render live tab-title unread counts and favicon indicators, and trigger optional per-device desktop notifications and synthesized Web Audio chimes when backgrounded or viewing another Conversation.
3. **Ephemeral Presence, Channel Topics, Pins & Composer Media QoL**: Derive `online`/`offline` Presence from hibernatable Workspace DO WebSocket `user:<id>` tags (`presence.snapshot` on connect + synchronous `presence.updated` diffs, ADR-0007); add editable Channel topics (Admin-only on `#general`) and Conversation Pins (any live Message, cap 25, auto-unpin on Tombstone, docked Pins pane); and add clipboard image paste, drag-and-drop Attachment uploads across all composers, and a keyboard-accessible image Lightbox modal.
4. **Release Docs & Operational Verification**: Refresh release notes, feature reference, and README through `v0.2` (including Migration 15 and Migration 16), and extend the shared stack client, production smoke script, and backup/restore drill to verify Search, Pins, Channel topics, and Notification preferences survive restarts and quiesced backups/restores.

## User Stories

### Full-Text Search & Jump-to-Message

1. As a Member, I want to search live Message bodies, Reply bodies, and Attachment filenames across the Channels and DMs I belong to, so that I can quickly find past decisions, links, and files.
2. As a Member, I want to open Search from the top bar, via keyboard shortcut, or from Quick Switcher, so that finding a Message is as fast as switching Conversations.
3. As a Member, I want to filter Search results with `in:#channel`, `from:@handle`, and `has:attachment` (including filter-only queries with no free-text term), so that I can narrow results by Conversation, author, or files.
4. As a Member, I want Search to support plain prefix word matching and quoted `"exact phrases"` while safely escaping arbitrary punctuation or operators, so that searching for code snippets or symbols never causes an error.
5. As a Member, I want Search results ordered newest-first with cursor pagination and highlighted matching snippets showing Conversation and Thread context, so that I can scan recent matches and load older ones without gaps or duplicates.
6. As a Member, I want edited Messages to reflect their updated body in Search immediately and Tombstoned Messages to disappear from Search immediately, so that deleted or outdated text is never returned.
7. As a Member of a private Channel or DM, I want Search never to return Messages from private Channels, DMs, or unjoined public Channels I do not belong to—and to return zero results rather than an error if someone filters by an inaccessible or unknown Channel or Handle—so that ADR-0003 privacy boundaries hold completely.
8. As a Workspace operator, I want Search queries to be rate-limited per Member via the Abuse-Control module, so that rapid search floods cannot saturate the single Workspace Durable Object.
9. As a Member clicking a Search result, Pin, or Mention for an older Message, I want the Conversation to jump directly to a window centered around that Message, highlight it briefly, let me scroll both older and newer, and show a "Jump to latest" button to return to the live bottom, so that I can read historical context effortlessly.
10. As a Member clicking a Search result or Pin that points to a Thread Reply, I want the Conversation to open the parent root Message's Thread panel directly and highlight that Reply, so that I land right on the answer inside its Thread.

### Notifications, Conversation Muting & Tab Awareness

11. As a Member, I want each Conversation to have a Notification preference (`all`, `mentions`, or `muted`), defaulting to `all` for DMs and `mentions` for Channels, so that direct messages alert me by default while busy Channels only alert me when I am mentioned.
12. As a Member, I want my per-Conversation Notification preferences persisted on the server and synced live across my open tabs and devices, so that muting a noisy Channel on one device silences it everywhere.
13. As a Member, I want a muted Conversation to appear dimmed in the sidebar and to silence desktop notifications, sound chimes, tab-title unread counts, and regular unread badges (showing only a subtle silent sidebar `@` badge if I am directly mentioned), so that muted Channels never distract me.
14. As a Member, I want Channels set to `mentions` to keep showing regular unread counts in the sidebar while triggering desktop notifications, sound chimes, and tab-title unread counts only for direct Mentions and unread Replies in Threads I participate in, so that my alerts stay high-signal.
15. As a Member, I want Conversations set to `all` to trigger desktop notifications, sound chimes, and tab-title unread counts for every new Message or Reply from someone else in that Conversation, so that I never miss important DMs or critical Channels.
16. As a Member, I want my browser tab title (e.g., `(3) #general — Workspace`) and favicon indicator to reflect my alert-eligible unread count live and clear automatically as I read Messages, so that I can see unread activity from another tab.
17. As a Member, I want per-device toggles in my profile/notification settings to enable desktop notifications (requesting browser permission cleanly) and to enable or disable notification sound chimes, persisted in browser storage, so that each device matches my environment.
18. As a Member, I want desktop notifications and chimes to fire only when my browser tab is hidden or when a Message arrives in a different Conversation than the one I am currently viewing—and never for my own Messages—so that I am never double-notified while actively chatting.
19. As a Member clicking a desktop notification, I want the browser window to focus and navigate directly to that Conversation (or Thread for a Reply), so that I can respond immediately.

### Online Presence

20. As a Member, I want to see a live green Presence dot on Avatars of currently online active Members in DM sidebar rows, DM headers, Member pickers, and the Channel Members panel, so that I know who is currently connected to the Workspace.
21. As a Member opening the app, I want an immediate initial Presence snapshot pushed on WebSocket connect followed by live `online`/`offline` updates as Members connect their first tab or close their last tab, so that Presence updates instantly without polling.
22. As a Member with multiple browser tabs open, I want to remain `online` as long as at least one active session tab is connected and transition to `offline` immediately when my last tab closes, signs out, or is revoked, so that Presence stays accurate across multi-tab usage.
23. As a Member, I want deactivated Users never to display an `online` Presence indicator and to transition immediately to `offline` upon Deactivation, so that Presence reflects current active Memberships.
24. As a Workspace operator, I want Presence to require zero SQLite tables, zero database writes, and zero in-memory timers while keeping `/ws` strictly server-push (preserving `1008` closure on unsolicited client frames), so that Presence adds negligible load to the single Workspace Durable Object.

### Channel Topics & Pinned Messages

25. As an active Channel member, I want to view the Channel topic in the Channel header and edit or clear it (up to 250 characters), so that teammates understand what belongs in the Channel.
26. As an Admin, I want editing `#general`'s Channel topic to be restricted to Admins while other Channels allow any active Channel member to edit their topic, so that the Workspace-wide default Channel stays curated without bottlenecking team Channels.
27. As a Member, I want Channel topic updates to broadcast live to all connected Channel members without reloading or inserting system clutter into the timeline, so that everyone sees the latest topic immediately.
28. As an active Channel member or active DM participant, I want to pin or unpin any live Message (root Message or Reply) in that Conversation—up to 25 Pins per Conversation—so that important links, runbooks, and decisions stay easy to find.
29. As a Member, I want a docked Pins pane in the Conversation header (mutually exclusive with the Thread and Members panes) showing pinned Messages newest-pinned-first with who pinned them, an unpin action, and click-to-jump navigation to that Message or Thread, so that pinned context is always one click away.
30. As a Member, I want a pinned Message to be automatically unpinned if it becomes a Tombstone and to show its updated body if edited, so that the Pins pane never displays deleted or stale content.
31. As a Member in a private Channel or DM, I want Pins and Channel topics to strictly enforce Conversation membership with no Admin override (ADR-0003) and to reject new Pin mutations in a DM with a deactivated DM participant (`409 member_not_active`) while keeping existing Pins readable, so that privacy and Deactivation rules remain completely uniform.
32. As a Workspace operator, I want Channel topic edits and Pin mutations to be rate-limited per Member via the Abuse-Control module, so that a Member cannot spam topic or pin broadcasts.

### Composer Paste, Drag-and-Drop & Image Lightbox

33. As a Member, I want to paste an image directly from my clipboard (`Ctrl/Cmd+V`) into any Channel, DM, or Thread Reply composer, automatically naming and uploading it through the existing Attachment pipeline, so that sharing screenshots takes one keystroke.
34. As a Member, I want to drag and drop one or more files onto any Channel, DM, or Thread Reply composer area (with a clear visual drop-target cue), reusing the existing 25 MB / 10-file Attachment validation and upload flow, so that sharing files feels effortless.
35. As a Member clicking any inline raster image Attachment in a timeline or Thread, I want it to open in a keyboard-accessible Lightbox modal (`Esc` to close, left/right arrow navigation across that Message's image Attachments, filename/metadata caption, and Download link), so that I can inspect screenshots clearly without leaving the Conversation.

### Release Docs & Operational Verification

36. As a Workspace operator, I want the README, release notes, and feature reference updated through `v0.2` (documenting Migration 15 security hardening and Migration 16 `v0.2` features, routes, realtime events, and environment knobs), so that documentation matches the running system.
37. As a Workspace operator running production smoke or backup/restore verification on my host, I want the operational smoke and backup/restore scripts to verify Search, Pins, Channel topics, and Notification preferences across restarts and quiesced backups/restores, so that I have confidence upgrading and recovering `v0.2` deployments.

## Implementation Decisions

### 1. Additive Schema Migration 16 (`v02_search_topics_pins_notifications`)
- Introduce one additive, idempotent SQLite **Migration 16** executed atomically on Workspace DO startup:
  - **FTS5 Search virtual table** (`message_search_fts`, standalone FTS5 table using `unicode61` tokenizer storing `message_id UNINDEXED`, `conversation_id UNINDEXED`, `body`, and `attachment_names`) backfilled in Migration 16 from all existing live (`deleted_at IS NULL`) Messages and their ordered Attachment filenames.
  - **Channel topic column**: `ALTER TABLE channels ADD COLUMN topic TEXT DEFAULT NULL CHECK (topic IS NULL OR (length(topic) BETWEEN 1 AND 250))`.
  - **Conversation Pins table** (`conversation_pins`: `conversation_id`, `message_id`, `pinned_by`, `pinned_at`, `PRIMARY KEY (conversation_id, message_id)` with index on `(conversation_id, pinned_at DESC, message_id DESC)`), backed by SQLite triggers enforcing: (a) `message_id` must exist as a live (`deleted_at IS NULL`) Message belonging to `conversation_id`, (b) at most 25 Pins per Conversation (`BEFORE INSERT` cap trigger), and (c) rows are immutable (`BEFORE UPDATE` abort; unpin deletes the row).
  - **Conversation Notification preferences table** (`conversation_notification_preferences`: `user_id`, `conversation_id`, `level TEXT NOT NULL CHECK (level IN ('all', 'mentions', 'muted'))`, `updated_at`, `PRIMARY KEY (user_id, conversation_id)`). Absence of a row resolves to the Conversation kind's default (`all` for DMs, `mentions` for Channels), requiring zero backfill rows for existing Conversations.

### 2. In-DO FTS5 Search & Anchored Message Windowing
- **Atomic FTS5 index maintenance**: Maintain `message_search_fts` inside the same SQLite transaction as Message creation (`sendMessage`, `sendDirectMessage`, `sendReply`, indexing body + claimed Attachment filenames), Message editing (`editMessage`, replacing the indexed body while preserving Attachment filenames), and Message deletion (`removeMessageRelations` on Tombstone, deleting the FTS5 row so Tombstones vanish from Search immediately).
- **Safe Search query parser (pure shared/worker module)**:
  - Extract inline filters `in:#slug` (or `in:slug`), `from:@handle` (or `from:handle`), and `has:attachment` (case-insensitive filter keys; duplicate conflicting filters or malformed tokens handled deterministically).
  - Parse remaining text into quoted `"exact phrases"` and whitespace-separated terms; wrap every token/phrase cleanly with escaped double-quotes (and `*` suffix on plain prefix terms of length >= 2) so raw FTS5 syntax (`NEAR`, `NOT`, `AND`, `:`, `^`, `*`, unbalanced quotes) never causes an SQLite FTS5 error.
  - Reject empty queries (neither search text nor any filter) with `422 validation_failed`.
  - Support filter-only queries (e.g., `in:#general has:attachment`) directly against `messages` without requiring an FTS5 `MATCH` clause.
- **HTTP contract (`GET /api/search`)**:
  - Authenticated `member` route, rate-limited per Member (`search`, default `60 / 60s` via the Abuse-Control module, documented in the production env template).
  - Query params: `q` (max 256 chars), `limit` (default 25, max 50), `before` (opaque cursor `(createdAt, messageId)`).
  - Access filtering runs strictly in SQL *before* pagination: join against the caller's joined `channel_members` and `dm_conversations` (checking active Membership inside the DO transaction). If `in:#slug` names an unknown or unjoined Channel, or `from:@handle` names an unknown User, return `200` with `results: []` and `nextCursor: null` (zero existence leakage).
  - Return newest-first results carrying canonical viewer-specific `Message` DTOs, `conversation` context (Channel summary or email-free DM counterpart), `thread` context for Replies (root ID, author, excerpt, Tombstone flag), and a plain-text match highlight metadata list (never raw unescaped HTML) so the frontend highlights matches safely via React text nodes.
- **Anchored pagination (`GET /api/conversations/:conversationId/messages`)**:
  - Extend existing Message listing route with optional mutually exclusive cursor params: `before=<seq>` (existing), `after=<seq>` (load newer roots ascending/returned newest-first with `hasNewer` / `nextAfterCursor`), and `around=<seq>` (return a balanced window of roots around `<seq>`—up to half before and half after—plus `hasOlder`, `hasNewer`, `nextBeforeCursor`, `nextAfterCursor`, preserving backward compatibility with `nextCursor` and `latestSequence`).
  - When a Reply's root Message is targeted, `/channels/:slug?message=<rootSeq>&thread=<rootId>&reply=<replyId>` (or `/dm/:id?...`) jumps to the root window AND opens the Thread panel scrolled/highlighted to the Reply.
- **Web Search UI & Anchored `ConversationSyncEngine`**:
  - Add `/search` route, top-bar Search button/shortcut (`Cmd/Ctrl+Shift+F`), and "Search messages for …" action inside Quick Switcher when typing a query.
  - Extend `ConversationSyncEngine` with anchored window state (`anchoredSequence`, `hasNewer`, `loadNewer()`, `jumpToLatest()`, `jumpToSequence(seq)`): while `hasNewer` is true, live tail `message.created` events update `latestSequence` (and show a subtle new-messages hint on the "Jump to latest" pill) without jumping the user's scroll position, while edits/deletes/Reactions/Thread updates on visible anchored Messages still apply live.

### 3. Notification Preferences, Mute Semantics & Browser Alerts
- **HTTP & Realtime contract**:
  - `PUT /api/conversations/:conversationId/notifications` (authenticated `member` route, same-origin CSRF, body `{ "level": "all" | "mentions" | "muted" }`, requires current Conversation access inside the DO transaction; persists to `conversation_notification_preferences` and publishes targeted `notification-preference.updated` to the acting Member's other open tabs).
  - Include `notificationPreference: "all" | "mentions" | "muted"` on every `ConversationSummary` returned by `GET /api/conversations` (resolving missing rows to `"all"` for DMs and `"mentions"` for Channels).
- **Web Sidebar & Browser Alert Module**:
  - Extend `SidebarSyncStore` to track and fold `notificationPreference` on every Conversation summary and expose `alertUnreadCount` (sum of alert-eligible unread items respecting `all` / `mentions` / `muted`).
  - Dim `muted` Conversations in the sidebar, hide regular unread counts on `muted` rows, and retain only a subtle silent `@` badge when directly mentioned.
  - Update `document.title` (`(<count>) <view> — <workspace>`) and toggle a subtle unread indicator on the page favicon whenever `alertUnreadCount > 0`.
  - Introduce a thin, testable **Browser Alert Adapter** seam (default browser implementation wrapping `window.Notification` + synthesized two-tone Web Audio API chime with zero external media files so strict CSP stays unchanged; in-memory spy adapter in unit tests):
    - Evaluates incoming realtime `message.created` events against the Conversation's `notificationPreference`, authorship (never self), direct Mention / Thread participation, and active view/visibility (`document.hidden || activeConversationId !== message.conversationId`).
    - Reads per-device `desktopEnabled` and `soundEnabled` toggles from `localStorage`, configurable in ProfileDialog (with browser permission request button + permission status indicator) and quick per-Conversation notification picker in each Conversation header.
    - Clicking a desktop notification focuses the window and navigates directly to the Conversation (or Thread for a Reply).

### 4. Ephemeral Online Presence (ADR-0007)
- **Zero-storage DO Presence**:
  - Compute online User IDs strictly from `state.getWebSockets()` tag inspection (`user:<id>` tags, filtering out any revoked or deactivated sockets) inside the Workspace DO realtime hub.
  - Immediately after accepting a `/ws` upgrade in `acceptRealtimeUpgrade`, send a `presence.snapshot` JSON frame (`{ type: "presence.snapshot", onlineUserIds: string[] }`) to the newly connected socket.
  - If the newly accepted socket is that Member's *first* active socket (count transitions `0 → 1`), broadcast `{ type: "presence.updated", userId, status: "online" }` to all other authorized active sockets in the Workspace.
  - On `webSocketClose`, `webSocketError`, and post-commit socket revocation (`revokeSocketsForSession` / `revokeSocketsForUser` — including logout and Deactivation), check remaining active sockets for that `userId`; when count transitions `1 → 0` (no active sockets left), broadcast `{ type: "presence.updated", userId, status: "offline" }` to all remaining authorized active sockets.
- **Web Presence Store**:
  - Create a lightweight presentation-free `PresenceStore` fed by `presence.snapshot` and `presence.updated` realtime events (clearing cleanly on sign-out and refreshing on reconnect via the fresh `presence.snapshot` frame).
  - Render a crisp green online dot on `UserAvatar` (opt-in `presence` prop) across DM sidebar rows, DM headers, Member pickers, and the Channel Members panel—never on deactivated Users.

### 5. Channel Topics & Conversation Pins
- **Channel topics**:
  - Add `PATCH /api/channels/:channelId/topic` (authenticated `member`, body `{ "topic": string | null }`, trimmed; empty string normalized to `null`; max 250 Unicode code points; `#general` requires active `Admin` Membership returning `403 forbidden` for non-Admins; other Channels require active Channel membership returning `403 channel_member_required` for unjoined public Channels and `404 channel_not_found` for inaccessible private Channels; rate-limited via Abuse-Control `channelTopic`, default `20 / 900s`).
  - Return `topic: string | null` on `ChannelSummary` across `GET /api/channels`, `GET /api/conversations`, and `conversation.updated` realtime payloads.
  - Display the Channel topic cleanly in the Channel header (falling back to the default subtitle when `null`) with an inline Edit Topic modal/popover for authorized members.
- **Conversation Pins**:
  - Add routes:
    - `GET /api/conversations/:conversationId/pins` — returns pinned Messages newest-pinned-first (`{ pins: [{ message, pinnedBy, pinnedAt }] }`), strictly access-checked via `checkConversationAccess` (ADR-0003).
    - `POST /api/conversations/:conversationId/pins` — body `{ "messageId": string }`, requires `checkConversationPostAccess` (so deactivated DMs return `409 member_not_active`), rate-limited via Abuse-Control `pinToggle` (default `60 / 60s`), idempotent if already pinned (`200`), returns `201` on new Pin, rejects Tombstones (`409 message_deleted`), Messages from other Conversations (`404 message_not_found`), and exceeding 25 Pins (`422 pin_limit_reached`, backed by Migration 16's trigger).
    - `DELETE /api/conversations/:conversationId/pins/:messageId` — requires `checkConversationPostAccess`, rate-limited via `pinToggle`, idempotent, removes the Pin and returns `200`.
  - Automatically delete matching `conversation_pins` rows inside `removeMessageRelations` when a Message becomes a Tombstone, broadcasting `pin.updated` alongside `message.deleted`.
  - Broadcast `{ type: "pin.updated", conversationId, action: "pinned" | "unpinned", messageId, pinCount }` to authorized Conversation members.
  - Include `pinCount: number` on Conversation header metadata (or loaded on open) and add a **Pins** button + docked `ConversationPinsPanel` (mutually exclusive with Thread and Channel Members panes) plus Pin/Unpin action in each Message's hover action bar.

### 6. Composer Media QoL & Image Lightbox
- **Clipboard image paste & Drag-and-Drop**:
  - Extend `MessageComposer` / `useAttachmentDrafts` to handle `onPaste` (extracting clipboard image `File` items, generating deterministic filenames `pasted-image-YYYYMMDD-HHMMSS.<ext>` when clipboard items lack a meaningful name) and `onDragEnter`/`onDragOver`/`onDragLeave`/`onDrop` across Channel, DM, and Thread Reply composers with a clear visual drop-zone overlay.
  - Route pasted and dropped files straight through the existing Attachment candidate validator and upload seam (identical 25 MB / 10-file limits, error display, and pending draft cards).
- **Image Lightbox Modal**:
  - Add a keyboard-accessible `ImageLightbox` modal opened when clicking any loaded inline raster image Attachment in `MessageAttachments`.
  - Supports `Escape` / backdrop click / Close button to dismiss, `ArrowLeft` / `ArrowRight` and prev/next controls when a Message has multiple inline images, filename/dimensions/size metadata, and a direct `Download` button using the existing authenticated `/api/attachments/:id` URL (zero CSP changes needed).

### 7. Release Documentation & Operational Script Coverage
- Update README, release notes, and feature reference to reflect Migration 15 (security hardening controls, IPv6 `/64`, dual-IP sign-in, Reaction cap, interval-rolled sessions, single-pass `/ws`, Compose allowlist) and Migration 16 (`v0.2` Search, anchored pagination, Notification preferences, Presence, Channel topics, Pins, composer paste/drop, Lightbox, and new rate-limit env knobs in the production env template).
- Extend the shared `StackClient` with typed helpers for Search, Channel topics, Pins, and Notification preferences, and add end-to-end checks in both the production smoke script and backup/restore verification script proving FTS5 Search results, Pins, Channel topics, and Notification preferences persist across restarts, quiesced backups, restores, and rollbacks.

## Testing Decisions

A good test asserts observable external behavior through the highest practical seam—HTTP responses, structured error codes, WebSocket frames, rendered DOM state, and post-restart SQLite persistence—without asserting private implementation internals.

### Modules Under Test & Seams

1. **In-DO FTS5 Search & Anchored Windowing (Live `workerd` HTTP Seam + `node:sqlite` Domain Seam + Playwright E2E)**
   - Unit (`node:sqlite`): Migration 16 upgrade & FTS5 backfill from existing Messages/Attachments, safe FTS5 query parser (punctuation escaping, quoted phrases, filter extraction, filter-only queries), Tombstone index removal, and `around=`/`after=` boundary math.
   - Integration (`workerd`): `GET /api/search` across Channels, DMs, Threads, edits, Tombstones, Attachment filenames, `in:`/`from:`/`has:attachment` filters, zero-leak privacy on unjoined public/private Channels and non-participant DMs (including Admins), cursor pagination, rate limiting, and `GET /api/conversations/:id/messages?around=&after=`.
   - Unit (client): `ConversationSyncEngine` anchored mode (`hasNewer`, bidirectional paging, tail-append suppression while anchored, "Jump to latest").
   - Playwright E2E: searching via `/search` and Quick Switcher, applying filters, jumping to an older Message with highlight + "Jump to latest", and jumping directly to a Thread Reply.
   - Prior art: existing mentions, messages, threads, and conversation-sync test suites.

2. **Notification Preferences, Mute & Browser Alerts (Live `workerd` Seam + In-Memory Web Seam + Playwright E2E)**
   - Integration (`workerd`): `PUT /api/conversations/:id/notifications`, default levels (`all` for DMs, `mentions` for Channels), access checks, cross-tab `notification-preference.updated` fanout, and restart persistence.
   - Unit (client): `SidebarSyncStore` mute/preference folding + `alertUnreadCount` computation, and Browser Alert module tests using an in-memory spy adapter proving `all`/`mentions`/`muted` gating, self-message suppression, active-Conversation suppression, and click-to-navigate.
   - Playwright E2E: switching a Channel to `muted` and `all`, observing dimmed sidebar state and live `document.title` unread badge updates across contexts.
   - Prior art: existing read-state, sidebar-sync, and read-state Playwright suites.

3. **Ephemeral Online Presence (Live `workerd` WS Seam + Unit Store Seam + Playwright E2E)**
   - Integration (`workerd`): `presence.snapshot` on connect, `presence.updated` (`online` on first socket, stays online with 2 sockets when 1 closes, `offline` on last socket close, logout, or Deactivation), and exclusion of deactivated Users.
   - Unit (client): `PresenceStore` snapshot, diff folding, reconnect reset, and sign-out clear.
   - Playwright E2E: multi-context live online dot appearing when a second Member signs in and clearing when they close/sign out.
   - Prior art: existing realtime integration, user-identity unit, and realtime Playwright suites.

4. **Channel Topics & Conversation Pins (Live `workerd` Seam + `node:sqlite` Seam + Playwright E2E)**
   - Unit (`node:sqlite`): Migration 16 `channels.topic` check constraint and `conversation_pins` 25-pin cap + live-Message/immutability triggers.
   - Integration (`workerd`): `PATCH /api/channels/:id/topic` (Admin-only on `#general`, member-allowed on other Channels, clear to `null`, ADR-0003 privacy, rate limit, `conversation.updated`), and `GET/POST/DELETE` Pins (root + Reply, 25-pin cap `422 pin_limit_reached`, Tombstone auto-unpin, ADR-0003 non-member/Admin denial, deactivated-DM `409`, rate limit, `pin.updated`).
   - Playwright E2E: editing and clearing a Channel topic live across contexts, pinning/unpinning a Message into the docked Pins pane, and clicking a Pin to jump to the Message.
   - Prior art: existing channels, reactions, and edits-and-deletes suites.

5. **Composer Paste, Drag-and-Drop & Image Lightbox (Playwright E2E + Unit Validation)**
   - Unit: pasted clipboard filename generation and media validation reuse.
   - Playwright E2E: pasting an image via synthetic `ClipboardEvent`, dragging/dropping a file onto the composer to send an Attachment, and opening an inline image Attachment in the Lightbox (`Esc`, arrow-key navigation across multiple images, Download link).
   - Prior art: existing attachments Playwright suite.

6. **Release Docs & Operational Stack Scripts (Unit + Integration + Syntax Check)**
   - `node --check` on operational scripts, `StackClient` unit tests, and live `workerd` restart tests verifying Search, Pins, Channel topics, and Notification preferences via `StackClient`.
   - Prior art: existing `stack-client` unit and integration suites.

## Out of Scope

- Typing indicators or any client-to-server WebSocket message protocol (governed by ADR-0007).
- External search engines such as Meilisearch, Typesense, or Elasticsearch (governed by ADR-0006 and ADR-0001).
- Mobile push notifications via VAPID/Web Push Service Workers, email digests, or native mobile apps (browser `Notification` API while a tab is open covers `v0.2`; Service Worker Web Push is a separate later milestone).
- Custom user status strings/emoji (e.g., "In a meeting"), manual "Appear offline" / "Away" modes, or Do Not Disturb schedules.
- Unfurling external URLs (link previews) or server-side outbound HTTP fetches (avoids SSRF surface on the single-node host).
- Saved/private personal bookmarks separate from Conversation-level Pins.

## Further Notes

- All schema additions consolidate into a single additive **Migration 16** (`LATEST_SCHEMA_VERSION = 16`) so existing `v0.1.0-beta.2` databases upgrade cleanly on boot.
- Respects all seven ADRs (`0001`–`0007`) and uses canonical `GLOSSARY.md` terms (**Presence**, **Channel topic**, **Pin**, **Notification preference**) throughout code, DTOs, and docs.
- Full host Docker Compose execution of `smoke-production.mjs` and `test-backup-restore.mjs` can be run on the host immediately after `v0.2` merges to `main`.
