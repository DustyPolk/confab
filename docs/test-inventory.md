# Confab Test Seams & Historical Test Inventory

Detailed breakdown of the black-box test harness and V1 unit, integration, and browser test
suites. For test commands and day-to-day workflows, see [README.md](../README.md#build-and-tests).

> **V1.1 updates:** V1.1 removes the 6 zero-caller shadow-spec Unread functions from
> `src/shared/read-state.ts` (Unread behavior is verified through the running-app SQL/HTTP
> integration suite), updates `test/unit/logging.test.ts` and `test/unit/password.test.ts` to
> exercise only public module interfaces, and adds regression suites for HTTP hardening, partitioned
> rate limits, snapshot restore verification, per-User WebSocket quotas, Attachment quotas, and
> linear-time Markdown parsing.

## Test seams and the black-box harness

Only two seams are tested:

1. **The running application boundary.** `test/harness/` builds the app, launches the pinned native
   workerd binary on an OS-assigned random port with a fresh temporary data directory, an env file,
   and captured stdout/stderr, waits for `/api/health`, and cleans up process, port, and temporary
   directory afterwards. It provides a cookie-jar HTTP client (`HttpClient`/`CookieJar`), a WebSocket
   client (`connectWebSocket`/`AppWebSocket`), unique identifier helpers, bounded polling
   (`pollUntil`), and first-run setup helpers: `waitForSetupInfo` parses the setup URL and token from
   the startup log line, and `completeFirstRunSetup` drives the real setup API. Invite helpers
   (`createInvite`, `acceptInvite`, `extractInviteToken`, `joinViaInvite`) and password-reset
   helpers (`createPasswordReset`, `inspectPasswordReset`, `acceptPasswordReset`,
   `extractResetToken`) drive the real Admin and public APIs and read raw tokens only from the
   returned URL fragments. `createChannel` creates Channels through the real API for fixtures and
   later suites; `postMessage`/`sendMessage` and `uniqueClientMessageId` drive the real Message API
   for fixtures, seeding, and negative retry/conflict cases. DM helpers (`dmMessagePath`,
   `postDirectMessage`, `sendDirectMessage`) drive the real DM send API for fixtures, replays, and
   negative cases. Thread helpers (`threadPath`, `repliesPath`, `threadQuery`, `postReply`,
   `sendReply`, `parseReplyResponse`, `fetchThread`) drive the real Thread/Reply APIs for fixtures,
   pagination, replay/conflict, and negative cases. Edit/delete helpers (`messageItemPath`,
   `patchMessage`, `editMessage`, `requestDeleteMessage`, `deleteMessage`) drive the real
   `PATCH`/`DELETE /api/messages/:messageId` endpoints and validate the canonical Message/Tombstone
   and `rootThread` response shapes. Attachment helpers (`uploadAttachment`,
   `uploadPendingAttachment`, `downloadAttachment`, `attachmentPath`, `attachmentBytes`,
   `tinyPngBytes`, `bytesEqual`) upload raw streams, download bytes/headers, and assert Attachment
   metadata; Message/Reply/DM fixture helpers accept `attachmentIds`. Reaction helpers
   (`messageReactionsPath`, `messageReactionPath`, `postReaction`, `addReaction`,
   `requestDeleteReaction`, `removeReaction`) drive the real add/remove endpoints and validate the
   canonical Message with its `reactions`/`reactionsVersion` summary. Read-state helpers
   (`conversationReadPath`, `threadReadPath`, `postConversationRead`, `postThreadRead`,
   `markConversationRead`, `markThreadRead`, `assertConversationReadState`,
   `assertThreadReadState`) drive the real read endpoints and validate their structured
   `readState`/`threadState` shapes (and `fetchThread` validates `threadState`). Mention
   validation lives in `assertMessageSummary`/`assertMentionSummary`: every Message fixture
   validates the `mentions` list shape (exact email-free fields, unique Member references, `[]`
   on Tombstones).
   Mentions helpers (`mentionsPath`, `requestMentions`, `fetchMentions`, `assertMentionItem`)
   drive `GET /api/mentions` and validate the exact Mention item shape (canonical viewer-specific
   Message, Conversation/Thread context, Mention timestamp, derived unread flag, email-free
   references, `nextCursor`). `test/integration/mention-fixtures.ts` shares setup/Channel/root-list
   helpers between the Mention participation and Mentions view suites.
   Realtime helpers (`connectRealtime`, `waitForRealtimeEvent`,
   `realtimeEventsOfType`, `realtimeEvents`, `waitForSessionRevoked`) open authenticated `/ws`
   sockets and wait for typed events without fixed sleeps; `startApp({ port, dataDir })` restarts
   workerd on the same origin for reconnect coverage. `test/browser/support.ts` provides the shared
   Playwright `monitorPage`/`withApp`/`horizontalOverflow`/`signInThroughUi`/
   `waitForRealtimeConnected` helpers. Tests interact only through HTTP, WebSocket upgrades, the
   browser, startup logs, and process/data-directory lifecycle. There are no storage or network
   mocks in the running-app harness; browser tests use Playwright route interception only for
   controlled failures, a held upload response for progress, and silencing live `/ws` events to
   exercise fallback paths. No test reads Durable Object, SQLite, or R2 application state directly;
   the SQLite use is `test/unit/read-state-migration.test.ts` and
   `test/unit/mention-participation-migration.test.ts`, which run the real migration SQL against
   synthetic in-memory datasets to prove migration 10's and migration 12's backfills and triggers
   (state the running-app boundary cannot construct).
2. **Narrow pure functions.** `test/unit/` covers deterministic, dependency-free helpers: validation
   rules (including sign-in, profile-update, password-change, invite create/accept, Workspace
   rename, member role/status update, Channel slug/create/add-member, Message body/client-key/send,
   Message edit body/immutable-field validation, Reply body/client-key/unsupported-field
   validation, DM pair/routes/group-field/body validation,
   and reset token/accept validation), the Reaction emoji validation rule, free-entry trimming
   helper, and add-body validation/picker invariants, Reaction summary aggregation/ordering/formatting and strict
   summary shape validation (email-free reactors, counts, duplicate rejection), Message
   pagination-cursor/limit parsing and sequence pagination, Thread summary formatting/validation and
   versioned merging, idempotent-replay compatibility
   helpers, read/unread arithmetic and read-position advance with explicit sequences/authors/
   Tombstones, Thread-participant initial positions (including mention-created participants),
   Mention cursor/page-query/root-excerpt helpers, Mention unread derivation/counts and
   unread-mention label formatting, live read-state application to loaded Mentions, read-state
   ordering and unread label/badge formatting (including the combined read-state builder),
   Conversation-Thread deep-link path/query helpers, the viewer Thread-indicator overlay
   (including live participant release/re-mention),
   Channel and DM SPA path helpers, DM participant-pair helpers, Avatar derivation,
   capabilities, config resolution
   (including setup, sign-in, password-change, invite,
   password-reset, Admin member, and Admin Workspace throttling plus invite/reset URL fragment
   links), token/ID/encoding helpers, invite and password-reset expiry/status helpers and
   fragment parsing with injected time, PBKDF2 known vectors and hash-encoding, session
   expiry/rolling/cookie helpers with injected time, fixed-window rate-limit arithmetic with
   injected time, Attachment protocol helpers (limits, filename/header encoding, media-type
   validation, inline-preview classification, Content-Disposition encoding, byte-size formatting,
   expiry arithmetic, and client candidate validation), the deterministic R2 cleanup-delete seam,
   the safe Markdown parser/sanitizer and `@handle` Mention token/composer helpers
   (`src/shared/markdown.ts`, `src/shared/mentions.ts`), the migration planner, the safe logging
   event builders/sanitizers in
   `src/worker/logging.ts`, and realtime helpers: event builders/parser and close codes,
   bounded exponential-backoff/jitter reconnect delays with injected randomness, same-origin
   WebSocket URL derivation and upgrade detection, hibernatable socket tag encoding/parsing,
   timeline merge/reconcile state (including frontier-based gap detection and non-contiguous
   root/Reply sequences, and Reaction summary merging by `reactionsVersion`), and sidebar
   Conversation ordering/event application.

`test/harness/*.test.ts` also self-tests the harness against local test servers and processes (cookie
jar round-trips, WebSocket headers/messages, log capture, polling, isolation and cleanup).

**Accepted test-seam exceptions (review reconciliation).** The running application boundary remains
the primary seam and the bulk of API, authorization, realtime, and persistence coverage runs there
with real workerd, real local R2, and real cookies. Two narrow, accepted exceptions are recorded so
this README matches the actual suite: (1) migration SQL/backfill tests
(`test/unit/read-state-migration.test.ts`, `test/unit/mention-participation-migration.test.ts`) run
the real migration SQL against synthetic in-memory `node:sqlite` datasets to prove migration 10/12
backfills and triggers that the running-app boundary cannot construct; no running-app or browser
test reads Durable Object, SQLite, or R2 application state directly. (2) A small number of
failure-path/fallback browser tests use Playwright `page.route`/`routeWebSocket` interception for
controlled failures, a held upload response for progress, and silencing live `/ws` events to
exercise fallback paths; the running-app harness itself has no storage or network mocks. The
Chromium Playwright suite is broader than a thin smoke (it covers user-visible journeys, boundary
failures, and reconnect behavior across 17 spec files), while the running-app black-box seam remains
primary.

Coverage in these tickets:

- `test/unit/migrations.test.ts` — migration planning, definitions, downgrade refusal, migration
  8's Attachment/pending-cleanup schema presence, migration 9's Reaction column, table,
  indexes, and trigger presence, migration 10's read-state/Thread-participant schema presence,
  and migration 11's `message_mentions` table, indexes,
  live-Message/Conversation-match/active-Member/immutable triggers, migration 12's Mention
  ordering index and mention-participant backfill, and planned versions.
- `test/unit/read-state-migration.test.ts` — runs the real migration SQL against synthetic
  schema-9 datasets in an in-memory SQLite database: migration 10 applies cleanly to an empty
  schema-9 database; existing Channel memberships and DM participants backfill at the newest
  sequence; existing Threads backfill root authors at the root and Reply authors at their earliest
  own Reply (a root author who also replied keeps the root; a non-member root author is still
  recorded); and storage-level triggers reject backward/over-cap read positions, non-root or
  foreign-Conversation participant targets, and accept mention-created participants (initial
  position immediately before the mentioning Message, including sequence 0).
- `test/unit/mention-participation-migration.test.ts` — runs migration 12 against a synthetic
  schema-11 dataset with pre-existing T15 participant rows and T16 Mention rows: applies cleanly to
  an empty database, adds `message_mentions_user_created_idx`, backfills one mention-created
  participant per (Thread root, Member) at the earliest mentioning Message minus one (including 0
  for a root Mention), skips Tombstoned Messages, preserves root/Reply-author and advanced
  positions with their original source, and leaves no duplicate rows.
- `test/unit/validation.test.ts` — Workspace/display name, email, Handle, password rules and
  boundaries, setup-form validation, sign-in input validation (no creation-length rule on sign-in,
  no value echo), profile-update validation (immutable Handle/email/password rejection, display-name
  rules), password-change validation (current password required, new password 12–256), and invite
  create/token/accept validation (email override rejection, required token, Handle/display-name/
  password rules), Workspace rename validation, member role/status validation (identity/password
  override rejection, empty-update rejection), reset token/accept validation (required token,
  password boundaries, email/Handle/display-name override rejection), Channel slug rules
  (normalization, 1–50 `[a-z0-9-]` boundaries, reserved `general`), Channel creation validation
  (public/private visibility, explicit rejection of name/isGeneral/topic/description/owner/archive
  controls), Channel member-add validation (userId required, `role` rejection), Attachment ID
  validation (absent/empty/1–10 unique opaque IDs, too-many/duplicate/malformed/non-string
  rejection without value echo), Message composition validation (text-only non-empty rule,
  empty/whitespace/omitted bodies with Attachments, 10,000-code-point ASCII and astral-emoji
  boundaries, preserved raw source text), Message send validation (client-key format/length
  bounds, `rootMessageId` rejection, 0–10 Attachment IDs, attachment-only Messages, no value
  echo), Message edit validation (empty/whitespace edits syntactically accepted for the DO's
  Attachment-aware rule, missing/non-string/overlong body rejection, 10,000-code-point
  boundaries, explicit rejection of every field other than `body` including `attachmentIds`, no
  value echo), and read-position validation (omitted/`null` sequence means advance-to-newest,
  non-negative safe integers accepted, negative/fractional/non-numeric/unsafe values rejected with
  a `sequence` field error, and every other field rejected so a caller cannot address another
  User or Conversation), all without echoing submitted secrets.
- `test/unit/messages.test.ts` — Message pagination query parsing (default 50, cap 100, malformed/
  non-positive cursor and limit rejection, safe-integer bounds), sequence-cursor format/parse,
  newest-first slicing with lookahead cursor and exact/empty bounds, idempotent
  target/body/root/ordered-Attachment-list compatibility, and generated client-idempotency-key
  format.
- `test/unit/markdown.test.ts` — safe Markdown parsing: plain text/newlines and multiple
  paragraphs, bold/italic/strikethrough/inline code, nested emphasis, triple emphasis, intraword
  underscores staying literal, backtick-run matching, backslash escapes and malformed/unclosed
  markup, fenced code blocks (backtick and tilde fences, safe language labels, raw content,
  unclosed-fence fallback), nested blockquotes and quotes containing code, bullet and
  numbered lists with nesting, non-subset headings/tables staying literal, safe link parsing with inline labels and balanced parentheses,
  acceptance of `http:`/`https:`/`mailto:` only, rejection of unsafe/deceptive/scheme-less/
  relative/control/whitespace/backslash URLs (`javascript:`, `data:`, `vbscript:`, `file:`,
  `blob:`, `about:`, protocol-relative, relative, and malformed links), unsafe destinations
  falling back to label text, inert raw HTML tags/comments/scripts/iframes/images rendered as
  literal tokens with no link or mention parsing inside tags, and Markdown image syntax staying
  literal text.
- `test/unit/mentions.test.ts` — direct `@handle` extraction in first-occurrence order with
  deduplication and lowercase normalization; email/`a@b`/`user@ada.example`/`foo-@`/`foo.@`/
  `@@ada`/`@ada@example.test` boundaries; allowed punctuation, line-start, blockquote, bold, and
  code-adjacent tokens; 2–32 character bounds and unicode-adjacent rejection; reserved
  `@channel`/`@here`/`@everyone` never resolving to a Member, and which Channel-wide Mention a body
  asks for; exclusion from
  inline code, fenced code, link labels/destinations, backslash escapes, and raw HTML tags;
  composer query detection at the caret (including empty query, punctuation, nested contexts,
  email/mid-token/escaped/overlong rejection); candidate filtering by Handle/display-name prefix/
  substring with reserved and non-member entries excluded; and `@handle ` insertion preserving
  surrounding text, reusing existing whitespace, and restoring the caret.
- `test/unit/channel-mentions.test.ts` — whom `@channel` and `@here` alert (current members, never the
  author, only online members for `@here`), plain text in Replies and DMs, unread counts and the
  Mentions view, edits that end one but never start one, deletion, and no Thread participation.
- `test/unit/channel-rename.test.ts` — who may rename and archive a Channel, old names and who sees
  them, another Channel taking a name, the limit of 20, and the rate limit.
- `test/unit/channel-names.test.ts` — which Channel an address leads to, and that an open one stays open
  while it is renamed.
- `test/unit/channel-alert.test.ts` — when the composer asks before a Channel-wide Mention, and how
  many people it says are alerted.
- `test/unit/mention-view.test.ts` — pure Mentions-view helpers: opaque Mention cursor
  format/parse round-trips and malformed/empty/ambiguous cursor rejection, `before`/`limit` query
  parsing (default 50, cap 100, field errors), single-line root-excerpt normalization/truncation by
  Unicode code point, Mention unread derivation (root vs Conversation read, Reply vs Thread read,
  Tombstone, self-Mention, missing-participation fallback), unread Conversation/Thread Mention
  counts, and singular/plural unread-mention labels.
- `test/unit/mention-list-state.test.ts` — applying live `read-state.updated` updates to loaded
  Mentions: root Mentions clear only at/before the matching Conversation read position, Reply
  Mentions only at/before a participant Thread read position, non-participant and Conversation
  reads leave Replies unread, combined updates apply atomically, read items never become unread,
  and no-op updates return the same array.
- `test/unit/reactions.test.ts` — the Unicode Reaction emoji rule (accepted single-codepoint,
   presentation-selected, skin-tone, ZWJ family/kiss/gender/rainbow sequences, regional-indicator
   flags, keycaps, and tag-sequence flags; rejected missing/non-string/empty/whitespace/control/
   invisible/text/ASCII/multiple-emoji/malformed/lone-modifier/lone-regional/overlong values; no
   value echo; the 16-code-point cap), the picker free-entry helper (surrounding whitespace trimmed,
   emoji sequence not normalized so `❤`/`❤️` stay distinct, blank/text/multiple-emoji rejection with
   shared messages), the built-in picker list (unique, valid, multi-codepoint coverage), add-body
   validation (exact `emoji` field, explicit extra-field rejection without
   value echo), Reaction summary aggregation (grouping, counts, deterministic group ordering by
   count then code point, reactor ordering by reaction time then User ID, viewer-specific
   `reactedByMe`, multiple distinct emoji, email-free derived-Avatar reactors, input
   immutability, per-Message grouping), reactor formatting, and strict summary/list validation
   (count mismatch, non-emoji, malformed/duplicate reactors, email-bearing reactor objects,
   duplicate emoji groups, unknown fields).
- `test/unit/threads.test.ts` — Thread summary construction, singular/plural reply-count labels,
  versioned summary merging (higher `version` wins even when a Reply deletion lowers the count,
  incoming preferred on ties, null handling, empty summary at a non-zero version after deletions),
  strict root summary shape validation (including required non-negative integer `version`), Thread
  reply cursor pagination across non-contiguous sequences with no gaps/duplicates, and Reply send
  validation (shared body/Attachment-ID/client-key rules, Attachment-only Replies, unsupported
  body `rootMessageId` rejection, no value echo).
- `test/unit/channel-routes.test.ts` — `/channels` and `/channels/:slug` SPA path building and
  parsing (only one valid slug segment; nested paths and malformed values return null; Threads are
  an inline panel, not an SPA route).
- `test/unit/dm.test.ts` — canonical unordered DM participant pairs (order-independent, self-DM
  rejected, participant/counterpart derivation), `/dm/new` and `/dm/:conversationId` SPA path
  building/parsing (malformed, nested, encoded `new`, and non-DM paths return null), DM send
  validation (shared Message body/Attachment-ID/client-key rules, Attachment-only first Messages,
  explicit Reply and group-DM field rejection without echoing values), and DM idempotent-replay
  compatibility including the ordered Attachment list.
- `test/unit/group-dm.test.ts` — the same people always getting the same group DM, who may be in one, that
  nobody can be added or removed, and posting while others are deactivated.
- `test/unit/webhook-formats.test.ts` — what scripts, Alertmanager, Grafana, Uptime Kuma, and GitHub send,
  as the text of a Message, and which GitHub events are ignored.
- `test/unit/bots-migration.test.ts` — what the database itself holds for bots: in a Channel only while
  their maker is, stopped with them for good, keys ended by a password change, and nothing that is only for
  people.
- `test/unit/bot-alert.test.ts` — the alert for a bot's Message.
- `test/unit/password.test.ts` — PBKDF2-HMAC-SHA-256 published vectors, hash encoding/decoding,
  random salting, verification, and recorded parameters.
- `test/unit/tokens.test.ts` — base64url, token/ID formats, SHA-256 vectors, constant-time compare.
- `test/unit/invites.test.ts` — invite token generation and SHA-256 hashing, 7-day expiry and
  status derivation with injected time (pending/used/revoked/expired precedence), use/pending
  checks, `/invite` + `/admin/invites` paths, and fragment link building/parsing.
- `test/unit/reset.test.ts` — reset token generation and SHA-256 hashing, 7-day expiry and status
  derivation with injected time (pending/used/revoked/expired precedence, terminal used/revoked),
  use/pending checks, `/reset`, `/admin/members`, and `/admin/workspace` paths, and fragment link
  building/parsing.
- `test/unit/session-device.test.ts` — browser and system names read from real `User-Agent` headers, and
  nothing kept from an unrecognized one.
- `test/unit/session.test.ts` — 30-day rolling expiry, the 90-day limit and its cookie `Max-Age`, revocation/expiry checks with injected time,
  cookie attributes, cookie parsing, and cookie-clearing header.
- `test/unit/rate-limit.test.ts` — fixed-window allow/deny, Retry-After rounding, window reset, and
  invalid-limit rejection with injected time.
- `test/unit/config.test.ts` — `APP_URL` origin/URL resolution, Origin allowlist, cookie `Secure`
  resolution, invite and reset URL fragment links, and setup, sign-in, password-change, invite
  (inspect/accept/Admin), password-reset (inspect/accept), Admin member, and Admin Workspace
  throttling config defaults, overrides, independence, and invalid-value fallback, plus the
  Attachment pending TTL and cleanup sweep defaults, overrides, and invalid-value fallback.
- `test/unit/avatar.test.ts`, `test/unit/capabilities.test.ts` — deterministic Avatar initials/color
  and role capabilities.
- `test/unit/logging.test.ts` — JSON log event shapes, path/query/method sanitization, error
  message exclusion, status-to-level mapping, and safe handling of handler/log-sink failures.
- `test/unit/realtime.test.ts` — `message.created`, `message.updated`, `message.deleted`,
  `reaction.updated`, `conversation.updated` (summary + removal), `read-state.updated`
  (Conversation state, participant and non-participant Thread states, combined state, and rejection
  of empty/mismatched/out-of-range/negative/malformed payloads), and `session.revoked` builders
  and strict parser
  round-trips/rejections (contradictory routing fields, malformed Conversation summaries, root
  `thread`/`rootThread` shape and consistency for root vs Reply events, viewer-specific
  `threadParticipant`/`unreadReplyCount` consistency for roots and Replies, Attachment metadata on
  Message events including Attachment-only Messages and malformed/Tombstone attachment-list
  rejection, edited non-Tombstone vs content-free Tombstone invariants for updated/deleted,
  viewer-specific Reaction summaries on roots/Replies, `reaction.updated` routing consistency and
  Tombstone rejection, malformed or email-bearing Reaction groups, structured Mentions on
  created/updated/Reply/reaction events, malformed/email-bearing/extra-field/reserved/uppercase/
  duplicate Mention lists and Tombstones carrying Mentions rejected, Tombstones carrying Reactions
  rejected, unknown reasons, unknown/future event types, malformed JSON),
  application close codes/reasons, bounded exponential reconnect delay math (growth, ±25% jitter,
  cap, invalid inputs), `ws:`/`wss:` origin URL derivation, WebSocket upgrade-header detection,
  and hibernatable socket tag round-trips/malformed-tag rejection.
- `test/unit/timeline-state.test.ts` — timeline normalization/deduplication, local optimistic
  patch/replace by client idempotency key, duplicate-safe reconciliation by Message ID (root and
  Reply), no removal of another author's colliding key, edited/Tombstone reconciliation in place,
  conservative content merging (Tombstones terminal; stale fetches never resurrect or overwrite a
  newer edit), versioned root Thread metadata merging on reconciliation, snapshot reconciliation,
  Reaction summary reconciliation (newer `reactionsVersion` wins, stale fetches/late events never
  regress a summary, empty summary after last removal, content/Reaction freshness composition,
  Tombstone clearing and resurrection rejection, snapshot/page/Thread-metadata preservation),
  Mention reconciliation (newer edits replace the structured list, older snapshots never regress
  it, content/Reaction freshness composes with Mentions from the newer content snapshot,
  Tombstone clearing and dirty-Tombstone normalization, optimistic-entry replacement through the
  root snapshot helper), and `applyRootThreadUpdate` (deletions lowering counts), Conversation-frontier gap detection
  (Replies included, non-contiguous roots never false-positive), and newest-page merge/replacement
  rules for
  non-contiguous root and Reply sequences (initial load, reconnect overlap/cursor adoption,
  live-before-load race, stale partial `needsRefetch`, resync replacing a suspected gap while
  retaining newer live entries and locals, lost-response reconciliation, empty pages, complete-page
  handling).
- `test/unit/conversation-state.test.ts` — sidebar ordering matching `GET /api/conversations`
  (`#general` first, slugs, DM newest-activity with Handle/ID tie-breaks), direct application of
  `conversation.updated` summaries/removals, `message.created` last-activity/DM reordering,
  `read-state.updated` Conversation unread/mention updates (matched, unmatched, thread-only
  ignored, replay ordering), and `message.created` last-activity without mutating inputs.
- `test/unit/thread-viewer-state.test.ts` — the timeline's viewer Thread-indicator overlay: seeding
  roots from fetched/newly created Messages without overwriting live state, ignoring Replies,
  fallback to Message fields, monotonic application of ordered `ThreadReadState` updates (stale
  frontier/read positions ignored), participant and non-participant states, authoritative
  non-participant release at a frontier not older than the known one (clearing a released
  mention-created participant) and re-mention restoring participation at the same frontier, and
  replacement on fresh pages.
- `test/unit/read-state.test.ts` — pure unread arithmetic with explicit sequence/author/Tombstone
  inputs: Conversation unread counts only roots after the read position excluding own Messages and
  Tombstones, Thread unread counts only that root's Replies excluding own/Tombstoned Replies,
  monotonic capped read advancement (omitted sequence = newest; older/equal submissions no-ops;
  defensive normalization), root/Reply/mention participant initial positions, Mention unread
  derivation and unread Conversation/Thread Mention counts, `(latestSequence, readSequence)`
  read-state ordering, and singular/plural unread label/mention/badge formatting.
- `test/unit/attachments.test.ts` — Attachment limits (10 per Message, 25 MB, 24-hour TTL),
  media-type normalization and inline classification (PNG/JPEG/GIF/WebP inline; SVG/HTML/others
  download), upload filename validation and percent-encoded header round-trips,
  malformed/path-like/control/overlong rejection without echo, Content-Disposition
  inline-vs-attachment with RFC 5987 encoding and header-injection sanitization, opaque download
  paths, byte-size formatting, pending expiry/maintenance arithmetic with injected time, and
  client-side candidate count/size/empty/filename validation.
- `test/unit/attachment-cleanup.test.ts` — deterministic R2 cleanup-retry seam: all-success
  deletion, a failed key retained and retried on the next sweep while other keys succeed, repeated
  failures across sweeps, non-Error rejection handling, and empty queues. This is the unit seam for
  failed-R2-cleanup retry because R2 state is not asserted directly at the running-app boundary.
- `test/unit/backup.test.ts` — backup date/ISO-week/weekday math (including year boundaries and
  week 53), snapshot naming/parsing (`nightly-YYYY-MM-DD`, `weekly-YYYY-Www`), weekly promotion
  planning and weekday parsing, retention planning to 7 nightly + 4 weekly (ordering, protection,
  custom limits, invalid inputs), snapshot path safety and SHA-256 checks, JSONC parsing for
  `wrangler.jsonc`, Worker state-layout extraction (`confab`/`Workspace`/sqlite/`FILES`/`r2/`),
  manifest validation (schema, identity, quiescence, data/R2/SQLite presence, config scopes/modes,
  image/pinned metadata, excluded Caddy volumes), and weekly promotion manifest generation.
- `test/integration/setup.test.ts` — fresh-start setup token logging, token rotation and stale-token
  rejection across restarts, hash-only storage (data-directory scan), Origin/CORS rejection,
  throttle defaults/config/recovery, missing/invalid/oversized bodies, field validation, atomic
  setup completion (including a concurrent-request race), `#general` creation and Admin membership,
  closed-setup replay refusal, restart persistence, boundary/unicode values, production `Secure`
  cookie and override, and no secret leakage in logs or storage.
- `test/integration/auth.test.ts` — unauthenticated/invalid-session rejection, `/api/auth/me`
  identity payload and rolling cookie refresh, cookie-only authentication (no bearer header),
  method handling (`GET, PATCH`), sign-in for an active Membership with a fresh session cookie,
  email case/whitespace normalization, rotation of a presented session cookie, identical generic
  failures for wrong passwords and unknown emails (including no-cookie/no-session behavior and
  comparable PBKDF2 timing), pre-setup generic failure, sign-in input/JSON/method validation,
  Origin/CORS rejection without consuming throttling, configured sign-in throttling with
  `Retry-After` and reset on success, production `Secure` cookies for sign-in and sign-out,
  sign-out revocation/cookie clearing/replay rejection/multi-session isolation, and no secret,
  email, or Workspace leakage in responses or logs.
- `test/integration/sessions.test.ts` — rule S7: the list of a Member's own sessions, what is stored
  about a device, ending one with its WebSocket and push notifications, the same 404 for another
  Member's session as for an unknown one, the rate limit, and the 90-day end of a session in use
  across HTTP, WebSocket, push, and cookie, counted from sign-in through a password change.
- `test/integration/profile.test.ts` — display-name updates with refreshed session/Avatar and
  immutable Handle/email rejection, boundary/unicode names, restart persistence, display-name
  validation, session/Origin/JSON bounds, password change with current-password verification,
  retained current session and immediate revocation of other sessions, old-vs-new credential
  behavior, hash-only storage and restart persistence, wrong-current-password no-op, password
  validation, session/Origin/JSON bounds, and configured per-User password-change throttling with
  `Retry-After` and reset on success.
- `test/integration/invites.test.ts` — Admin invite create/list/revoke (one-time fragment link,
  newest-first metadata, no raw tokens/hashes on list, email normalization and existing-User
  rejection, validation/JSON/method bounds, Admin-only 401/403, Origin checks, per-Admin throttling
  with reset and 429); public inspect/accept (bound email + Workspace for valid pending invites;
  byte-identical generic failure for unknown/malformed/used/revoked invites with no email leak;
  Origin checks; inspection and acceptance throttling defaults/config/reset; input validation,
  JSON/method bounds, email-override rejection, Handle/email conflicts, atomic same-invite,
  same-Handle, and same-email races; used/revoked/forged rejection with no account or session;
  no self-signup path; pre-setup rejection; session cookie/role/capabilities, `#general`
  auto-join, session rotation, and production `Secure` cookie; token absence from GET paths,
  query strings, logs, and the data directory with hash-only storage and restart persistence).
- `test/integration/member-administration.test.ts` — Admin member list (all Members oldest-first
  with emails, roles, statuses, timestamps, Avatars, reset metadata; no token/password/email
  leakage to Members or unauthenticated callers); promote/demote with immediate authorization for
  existing sessions and last-active-Admin protection (including combined updates and deactivated
  Admins); deactivation with immediate all-session revocation, generic blocked sign-in, preserved
  identity and reservations, picker exclusion, and reactivation with fresh sign-in and `#general`
  membership; authorization/Origin/validation/path/method bounds; per-Admin member-mutation
  throttling (config, defaults, per-Admin isolation, reset on success, recovery, shared reset-link
  bucket); and restart persistence of roles, status, and reserved emails/Handles.
- `test/integration/workspace-and-directory.test.ts` — `GET /api/workspace` for active Members and
  401 for unauthenticated/deactivated callers; Admin-only `PATCH /api/workspace` rename with
  trimming, unicode bounds, fixed identity, validation/JSON/Origin checks, reflection in Admin and
  other Member sessions, restart persistence, and per-Admin throttling (`Retry-After`, per-Admin
  isolation, window recovery); `GET /api/members` active-only picker data with exactly ID, Handle,
  display name, and derived Avatar (ordered, no emails/roles/status/timestamps), exclusion of
  deactivated Members, reactivation, and 401/405 handling.
- `test/integration/group-dms.test.ts` — starting and continuing a group DM over HTTP, its limits and
  errors, live updates, and nothing of it reaching anyone outside, Admins included.
- `test/integration/channel-archive.test.ts` — goes through every route that writes: each one that
  changes something in a Channel is refused in an archived Channel, or is on a short list of what still
  works. Also restoring, searching, and what outsiders see.
- `test/integration/webhooks.test.ts` — posting through a webhook's address, its limits, who can manage it,
  when it stops, that its address stays out of lists and logs, and that it is never treated as a person.
- `test/integration/bots.test.ts` — making a bot and what that takes, posting, replying, and reacting with
  its key, when it is refused, who can re-key, stop, add, and remove it, and everything that refuses it. Also what it
  reads with each choice, waiting for a Message, getting unconfirmed ones again, and a restart.
- `test/integration/slack-import.test.ts` — authors, dates, Threads, and Reactions of an import, sending a part again,
  that it is hidden until it is published and alerts nobody, removing it and when that is refused, and what is refused.
- `test/integration/bot-examples.test.ts` — the twelve-line bot from `docs/bots.md` and
  `examples/ai-assistant.mjs`, run as people run them, with a stand-in for the Claude API.
- `test/integration/channels.test.ts` — public directory (only public Channels, `#general` first,
  per-Member joined state, 401 for unauthenticated/deactivated callers, 405/allow); Channel
  creation (normalization, 1–50 boundaries, reserved `general`, duplicate/global conflicts,
  unsupported control rejection, atomic Conversation/Channel/creator membership, auto-join,
  Origin/auth/JSON bounds, no delete route); Conversation summaries (joined public
  and private Channels only, `#general`-first ordering, stable `lastActivityAt`/`unreadCount`/
  `unreadMentionCount` fields, no emails, 401/405); public join/leave (idempotency, access removal,
  rejoin, `#general` refusals, byte-identical private/unknown responses, Admin public join with no
  private override, Origin/auth/method bounds); Channel members (active-only email-free listing,
  public non-member 403 vs private non-member 404, add/remove including self and Admin boundaries,
  deactivated target and deactivated member behavior, deactivation removing private Channel seats that reactivation does not restore, `#general`
  read-only membership, validation/JSON/Origin/auth/path/method bounds); and restart persistence
  with concurrent duplicate-create resolution.
- `test/integration/messages.test.ts` — send/read canonical Message shape and email-free author
  data (ID, Handle, display name, Avatar; no emails), Admin must join a public Channel, and
  unauthenticated/public-non-member/private/unknown/deactivated access checks including
  byte-identical private/unknown 404s; Message validation (empty/whitespace rejection, 10,000-
  code-point ASCII and astral-emoji boundaries, 10,001 rejection with no echo, preserved source
  text, client-key format/length, unsupported fields, Origin before auth, malformed/non-object/
  oversized JSON, invalid pagination parameters, path/method bounds); idempotent retries returning
  the original Message with `200` and no extra sequence, conflicting key reuse within and across
  Conversations (`409 client_message_id_conflict`), per-author key independence, concurrent sends
  from two Authors with contiguous sequences, racing identical retries creating one Message, and
  racing conflicting payloads yielding one `201`/one `409`; cursor pagination with no gaps or
  duplicates, cursor stability when newer Messages arrive, 50-default/100-cap traversal of 105
  Messages, `lastActivityAt` summaries preserving shape/order/privacy, Message preservation after
  leave/removal/Admin removal and author deactivation with attribution, `#general` access, restart
  persistence of Messages/sequences/idempotency/last activity, and logs that never contain Message
  bodies or client keys. Root Message shapes now include derived empty `thread` metadata and
  list responses include `latestSequence`.
- `test/integration/threads.test.ts` — full Thread/Reply coverage at the running-app seam: root
  Thread metadata on roots/Thread roots (empty, single, multiple Replies, last reply by highest
  sequence, excluded from main timeline, root ordering unaffected, current metadata on root replay);
  `POST …/replies` canonical Reply + updated root summary, shared Conversation sequences, DM Thread
  support for both participants, and byte-identical non-participant/Admin `404 channel_not_found`;
  complete access matrix for Thread read/send (unauthenticated 401, Origin/401 ordering, public
  non-member 403, unknown/private/DM non-participant byte-identical 404, Admin no override,
  deactivated 401, rejoin/join access); root validation (unknown root, Reply ID, and root from
  another Conversation all `404 thread_not_found`, no writes/sequences consumed); method/path/JSON
  bounds; Reply validation (empty/whitespace, 10,000-code-point ASCII/emoji boundaries, 10,001
  rejection, preserved source, client-key rules, unsupported body `rootMessageId`, Origin checks,
  oversized JSON); idempotent retries returning the original Reply with current
  Thread metadata, key conflicts across body/root/Conversation/root-vs-Reply, per-author keys,
  concurrent Replies and racing retries/conflicts; cursor pagination across non-contiguous Reply
  sequences (default 50, cap 100, 105 Replies, stable cursor under new Replies, boundary cursors,
  isolation between Threads, main-timeline root-only pagination); Replies not updating
  `lastActivityAt` or DM ordering while new roots do; restart persistence of Threads/Replies/
  metadata/idempotency; and Thread/Reply request logs without bodies, client keys, session tokens,
  or emails. Ticket 12 adds Tombstoned-root coverage (Thread stays readable with its Replies; new
  Replies, edits, and deletes rejected with `409 message_deleted` and no sequence consumed), Reply
  Tombstone placeholders with live `replyCount`/last-reply/`version` recomputation, and
  author-only Reply deletion in a Tombstoned root's Thread.
- `test/integration/edits-and-deletes.test.ts` — running-app coverage for ticket 12: author edits
  of roots and Replies (canonical response shape, `editedAt`, preserved identity/sequence/order/
  Thread metadata, no revision history, repeated edits, and Reply edits leaving the main timeline
  untouched); edit validation (empty/whitespace/non-string bodies, 10,000-code-point ASCII/astral
  boundaries, 10,001 rejection, explicit immutable-field rejection, Origin before auth,
  malformed/oversized JSON, method bounds, unknown Message); author-only edit/delete authority and
  Conversation-access loss (`403 channel_member_required`/`404 channel_not_found`),
  deactivated/unauthenticated callers, and structured error envelopes without body echo; deletion
  of roots and Replies producing content-free Tombstones in place (sequence/position/identity
  preserved, Replies kept, Reply deletion recomputing live count/last-reply/version); Tombstone
  inertness for edits, second deletes, and new Replies; public-Channel Admin moderation (including
  without membership: Delete-only, never Edit) versus private-Channel/DM author-only rules
  (non-member Admin `404 channel_not_found`, member/participant Admin `403 not_message_author`);
  edit/delete request logging without bodies or client keys; and edit/Tombstone persistence across
  restarts.
- `test/integration/reactions.test.ts` — running-app coverage for ticket 14: add/remove on roots
  and Replies with canonical response shape, viewer-aware summaries (`count`, email-free `reactors`,
  `reactedByMe`), idempotent re-add and absent-own removal no-ops, multiple distinct Unicode emoji
  (astral, VS16, skin tone, ZWJ family/rainbow, flags, keycaps, tag flag), deterministic group and
  reactor ordering, removal leaving other Members' same-emoji Reactions intact, edit/Thread/timeline
  agreement, DM participant-only Reactions and DM Reply Threads, Admin no-override/no-removal and
  member-only removal, public non-member `403`, private/DM non-participant and non-member Admin
  byte-identical `404`, unknown Message `404`, removed-Member and deactivated-Member behavior,
  unauthenticated/Origin checks, method/`Allow`/malformed-path bounds, invalid emoji and body-shape
  validation with no echo or side effects, JSON bounds, Tombstone rejection (`409 message_deleted`)
  and Reaction clearing on author and public-Channel-Admin deletion (root and Reply, plus Thread
  metadata and other Messages untouched), realtime `reaction.updated` fanout with per-viewer
  summaries across tabs, member-only and DM isolation, no-op suppression, Reply root context,
  reconnect re-fetch with no replay, viewer-specific `message.updated` summaries, cleared
  `message.deleted` payloads, and body/email/invalid-value logging privacy.
- `test/integration/read-state.test.ts` — running-app coverage for ticket 15 read state: derived
  Conversation unread arithmetic (root Messages after the read position, own Messages and
  Tombstones excluded, Replies never counted, another Member's read never changing the viewer's
  unread), monotonic and capped read advancement (explicit older/equal/beyond-newest submissions
  as safe no-ops, omitted sequence advancing to newest, structured `readState` shape, no-store
  caching, no email/body leakage), initialization at newest for `#general` invite acceptance,
  Channel creation/join/member-add and leave/rejoin, new-DM creator-at-first-Message vs
  recipient-unread and later per-participant tracking, preserved positions across deactivation and
  reactivation, and read-API authorization/validation (unauthenticated, Origin, method/`Allow`,
  malformed JSON, per-field validation, unknown/public/private/DM/Admin access outcomes,
  no cross-user body targeting, deactivated callers).
- `test/integration/thread-read-state.test.ts` — running-app Thread read-state coverage: root
  authors at the root and Reply authors at their own Reply, earlier Replies not newly unread and
  later ones unread, existing participants keeping their position when replying again, viewer-
  specific `threadParticipant`/`unreadReplyCount` on timeline roots and Thread responses for each
  viewer while `ThreadSummary` keeps its versioned shape, non-participant no-participation/no-
  indicator/no-op state, Thread read monotonic/capped/older-submission behavior, Reply Tombstone
  removal from Thread unread, root Tombstones keeping Threads readable, Conversation unread never
  inflated by Replies and Thread reads clearing only that Thread (and not Conversation unread),
  DM Thread participation, and Thread-read authorization/validation (unknown/Reply/foreign root
  `404 thread_not_found`, public/private/DM/Admin access matrix, invalid bodies, Origin/method).
- `test/integration/read-state-realtime.test.ts` — running-app read-state event coverage:
  per-User `read-state.updated` delivery to all tabs of the affected User only (Conversation root
  creation and explicit reads, Thread Reply creation/Tombstone and explicit reads, DM creation and
  reads), author exclusion, non-member/non-participant isolation, payload shapes and ordering,
  multi-tab sync (read from one tab updating another), no replay of missed events on reconnect with
  authoritative HTTP re-fetch, read-position persistence across a workerd restart (Conversation and
  Thread), root-Tombstone Conversation unread updates, Reply-Tombstone Thread updates, no
  email/body leakage, and unchanged `conversation.updated`/`session.revoked` behavior.
- `test/integration/mentions.test.ts` — running-app coverage for ticket 16: direct Mention
  resolution for active Channel members and DM participants on roots and Replies, duplicates
  collapsing to one record, case-insensitive resolution to canonical lowercase Handles,
  self-mentions, `#general` resolution, unknown/inactive/non-member/unjoined/reserved
  (`channel`/`here`/`everyone`, including active Members owning those Handles) Handles staying
  plain, email-like/overlong/boundary tokens, code-span/fenced-code/link-label/link-URL/escaped
  exclusion, bold-wrapped mentions, Attachment-only empty bodies, canonical Message keys and
  `mentions` shape (`id`/`handle`/`displayName`/`avatar`, ordered by Handle, email-free), read and
  Thread agreement, adding/removing/deactivating Members and editing against current access,
  edits adding/removing/replacing/clearing Mentions atomically with identity/sequence preserved,
  Reply edit and delete reconciliation, Tombstone cleanup and inertness (`mentions: []` on
  response, list read, and Thread view), realtime `message.created`/`message.updated`/
  `message.deleted` and viewer-specific `reaction.updated` payloads carrying Mentions, member-only
  and non-member isolation, reconnect re-fetch recovering Mentions, Markdown/raw-HTML/embed/
  unsafe-link source round-tripping verbatim through send, timeline, Thread, edit, and realtime
  responses (only visible tokens resolve; the server never interprets the markup), and no
  body/email logging.
- `test/integration/mention-participation.test.ts` — running-app coverage for ticket 17
  participation and unread Mention counts: root Mentions in Channels and DMs making the mentioned
  Member a Thread participant at root − 1 (including 0 for an early root); Reply Mentions
  initializing at reply − 1 so the mentioning Reply and later Replies are unread while earlier
  Replies are not newly unread; existing Reply authors/root authors and advanced Thread positions
  preserved across later Mentions; viewer-specific `threadParticipant`/`unreadReplyCount` on
  timeline roots and Thread responses; DM root/Reply parity; edit add/remove/re-add reconciliation
  (mention-only participants created/released/re-initialized, other remaining Mentions or authored
  Messages keeping participation and advanced positions, self-Mentions never moving root authors);
  deletion of mentioning roots and Replies releasing mention-only participation while keeping
  authors, other Mentions, Replies, and root Tombstone readability; per-Conversation and
  per-Thread unread Mention counts clearing only by the matching Conversation or Thread read, never
  inflating root/Reply unread counts, with Tombstones excluded and non-participants at zero.
- `test/integration/mentions-view.test.ts` — running-app coverage for `GET /api/mentions`:
  newest-first ordering with sleeps for distinct Mention timestamps; canonical viewer-specific
  Messages (mentions, attachments, viewer-specific Reactions, Thread metadata, edited state),
  Conversation context (joined Channel summary or email-free DM counterpart), Thread context for
  Replies (root ID/author/excerpt/Tombstone state) and `null` for roots; Mention timestamps and
  derived unread flags clearing only by the correct Conversation/Thread read; isolation from other
  Members' Mentions and email-free responses; access filtering for removed private Channels,
  left public Channels, Tombstoned Messages, and deleted Mentions (including as an Admin with no
  override) with gap-free cursor pages of one and two items; edit reconciliation making Mentions
  appear/disappear and deriving newly added older root/Reply Mentions from read positions; default
  50 and capped 100 page sizes across 101 Mentions with every item paged exactly once; and
  unauthenticated, deactivated, wrong-method, malformed-cursor/limit, cache-control, and no-email
  checks.
- `test/integration/mentions-realtime.test.ts` — running-app live-delivery coverage: root and
  Reply Mention creation updating only the mentioned Member's tabs' Conversation/Thread read state
  and badges (never leaking mention counts to other Members or the author); edits adding/removing
  Mentions delivering targeted Conversation and Thread states (including a non-participant Thread
  state when participation is released) only to affected Members' tabs; deleting mentioning roots
  and Replies clearing counts/participation live; reading a Thread delivering a combined
  Conversation + Thread state that clears Reply Mention unread while root Mentions remain unread
  until the Conversation read; self-Mention author updates; no replay on fresh/reconnected sockets;
  and persistence of Mentions, participation, read positions, and unread counts across a workerd
  restart with HTTP re-fetch recovery for offline Mentions.
- `test/integration/dms.test.ts` — 1:1 DM creation atomically with the first Message and immediate
  sidebar visibility for both participants only (no empty DM, no emails, canonical Message and
  Conversation-summary shape); self-DM, group-DM field, unknown-recipient, and deactivated-
  recipient rejections with no writes; DM body/client-key, Reply, JSON, Origin, method, and path
  bounds; idempotent retries, conflict reuse across content/DMs/Channels, per-author keys,
  and both send routes replaying each other; concurrent first Messages between the same two
  Members resolving to one unique pair/Conversation with contiguous sequences, racing identical
  retries creating one Message, and racing conflicting payloads yielding one `201`/one `409`;
  participant-only read/send, byte-identical non-participant/Admin `404 channel_not_found`
  responses, and separate DMs for other pairs; deactivation blocking the deactivated participant's
  session and DM-route sends while the active participant keeps history/sidebar access and can keep
  posting, with reactivation restoring the same pair; empty and 10,000-code-point boundaries;
  sequence-cursor pagination (50 default, 100 cap, 105 Messages, stable cursors, invalid queries);
  Conversation-summary ordering (Channels unchanged, DMs newest-activity-first with tie-break),
  email-free counterpart data, and last activity; restart persistence of DMs, pair, history,
  sidebar metadata, and idempotency; and logs that never contain DM bodies, client keys, or emails.
- `test/integration/attachments.test.ts` — running-app Attachment protocol coverage: streamed
  upload into pending metadata, 24-hour expiry metadata, pending invisibility and uploader
  ownership, byte-for-byte streaming download with original filename/content type/disposition,
  `X-Content-Type-Options: nosniff`, no-store/CSP headers, opaque IDs/keys, and no uploader/object
  key exposure; 25 MB exact boundary round-trip, 25 MB + 1 `413`, empty `400`, chunked/missing
  Content-Length `400`, missing/malformed/path-like filename `400`, malformed Content-Type `400`,
  omitted Content-Type defaulting safely, arbitrary types including SVG/HTML (attachment) and
  PNG/JPEG/GIF/WebP (inline); unauthenticated `401`, cross-origin upload `403` before auth,
  wrong-method `405`, and generic not-found for unknown/malformed IDs; log hygiene (no filenames,
  file bytes, or Message bodies in logs); and real short-TTL/short-sweep deployment config
  exercising pending expiry rejection, DO-alarm metadata sweep, post-sweep "unavailable" claim,
  and attached-Attachment survival across the sweep.
- `test/integration/attachment-messages.test.ts` — Attachment Message integration: Attachment-only
  roots, Replies, and DM first Messages with metadata consistent across sends, main timeline,
  Thread root/Replies, DM reads, and `message.created` events; reconnect re-fetch; no
  Attachment-bearing events to non-members or non-member Admins; the 10-Attachment cap on roots,
  Replies, and DMs with 11-ID atomic rejection; atomic mixed-valid/unknown claims, duplicate and
  foreign IDs, already-claimed IDs, concurrent competing claims (one `201`, one `422`), concurrent
  same-key retries (one Message, one Attachment claim), replay compatibility over the ordered
  Attachment list, conflicts on changed set/order/body, Reply and DM claim errors, and no empty DM
  created by a rejected first-Message claim; empty/whitespace edit rules for attachment vs
  text-only Messages, immutable Attachments on edit, root/Reply/DM/Admin-moderated deletion
  removing metadata and denying downloads, Tombstone `attachments: []`, and `message.deleted`
  events.
- `test/integration/attachment-access.test.ts` — Attachment download authorization matrix:
  public-Channel members allowed while non-members and non-member Admins get the same generic
  `404 attachment_not_found`; leave/rejoin and author-leave revocation; non-member Admin public
  moderation deleting the Message and denying downloads; private-Channel members-only access
  including non-member Admins and removal/re-add; DM participant-only access with non-participant
  Member and Admin denial and no discovery through Conversation reads; deactivation immediately
  revoking upload and download (`401`) while the other DM participant keeps access, and
  reactivation plus fresh sign-in restoring it.
- `test/integration/realtime.test.ts` — `/ws` auth/Origin/upgrade contract (missing and invalid
  cookies, cross-origin, opaque and missing Origin, non-GET and non-upgrade JSON rejections,
  authenticated upgrade and clean close); `message.created` delivery and shape for Channel Messages
  (sender's tabs included) and DM first/Conversation-route Messages, Reply event fanout (canonical
  Reply plus authoritative `rootThread` metadata, sequence/root routing, member-only delivery,
  idempotent retry and rejected Reply-to-Reply emitting nothing, DM Reply isolation for a
  non-participant Admin), isolation for non-members,
  non-participants and non-member Admins, removal mid-session, idempotent replay emitting once,
  server-push-only behavior (client frames ignored, no echo/mutation), and no event replay after
  reconnect; ticket 12's `message.updated` and `message.deleted` fanout (edited root/Reply payload
  shapes and `rootThread`, Reply deletion lowering counts and moving last-reply metadata, root
  Tombstones preserving Thread metadata, rejected edits/deletes emitting nothing, member-only and
  DM/private isolation, removed-Member stop, non-member Admin moderation Tombstones reaching
  members only, and reconnect re-fetch recovering edits/Tombstones with no replay); per-User
  `conversation.updated` summaries on DM creation for both participants only,
  Channel creation for the creator's tabs, join/add/leave/remove for the affected Member only
  (including private-Channel Admin isolation and idempotent no-ops), email-free payloads;
  `channel-members.updated` for a public and a private Channel's current members only on join, leave,
  add, and remove, with idempotent no-ops and no Message posted, and on Invite acceptance,
  deactivation, and reactivation, with nothing on a role change; logout
  (multi-tab), password change (other sessions closed, current retained), password reset,
  deactivation (including reconnect/sign-in blocking and reactivation), and sign-in rotation closing
  sockets with `4001`/`4002`, prompt `session.revoked` notices, reconnection rejection, and no events
  to revoked sockets; invite acceptance from a signed-in browser rotating out the presented session
  and closing its socket (`session.revoked`/`4001`, old cookie rejected on reconnect) while the new
  invitee session works and a stale presented cookie closes nothing; and WebSocket request logging
  without Message bodies, emails, or session tokens.
- `test/integration/password-resets.test.ts` — Admin reset-link creation (one-time fragment link,
  7-day expiry, `pwr_`/`rst_` formats, metadata-only Admin list, superseding prior pending links,
  deactivated/unknown targets, Origin/Admin/method/path bounds); public inspect (bound email +
  Workspace, body-only tokens, query/GET rejection); byte-identical generic failures for unknown,
  malformed, superseded, used, revoked-by-deactivation, and pre-setup links; acceptance (new salted
  hash, link consumption, all-session revocation, old-vs-new credentials, no session started,
  concurrent single-use winner, target-only cookie clearing); input validation, JSON/method/Origin
  bounds, identity-override rejection; configurable inspect/accept throttling with defaults,
  recovery, and reset on success; per-Admin creation throttling; and token absence from logs, GET
  paths, query strings, the address-bar fragment, and the data directory with hash-only storage.
- `test/integration/admin-reset-links.test.ts` — who sees a reset link an Admin starts (rule S3): with
  email on never the Admin, also when the send fails; with email off the warning on every device of the
  Member and nobody else, and cancelling by the Member or an Admin.
- `test/integration/logging.test.ts` — application JSON request logs on stdout with workerd runtime
  logs remaining plain text on stderr, and no query strings, cookies, Authorization headers, or
  request bodies (canary values) in any log stream.
- `test/integration/health-and-spa.test.ts` — `/api/health` liveness through the real Workspace DO,
  SQLite store, and local R2 `files` probe (exact `worker`/`workspace`/`storage`/`files` shape), no
  sensitive details in responses, fixed Worker name / SQLite state under the fresh data directory,
  SPA index + fallback, hashed-asset caching and missing-asset 404, Worker-first `/api` and `/ws`
  routing, method handling (unchanged from ticket 01).
- `test/harness/app.test.ts`, `test/harness/helpers.test.ts`, `test/harness/clients.test.ts` —
  harness self-tests (startup/stop/restarts, polling, log capture, IDs, cookie jar, HTTP/WS clients;
  unchanged from ticket 01).
- `test/browser/smoke.spec.ts` — **updated from ticket 01:** the placeholder status page was
  replaced by the setup-first SPA, so the smoke now verifies that an unconfigured deployment lands
  on the setup page, that client-side routes load through SPA fallback and redirect to setup, and
  that the setup page renders at a mobile viewport without overflow. `/api/health` coverage remains
  in the integration suite.
- `test/browser/setup-and-shell.spec.ts` — end-to-end setup journey in Chromium (client validation,
  rejected setup token, successful setup, shell with Workspace/Admin/Avatar/`#general`, reload
  persistence, closed setup, no third-party requests/console errors), unauthenticated redirects to
  sign-in without Workspace leakage, and mobile-width setup + shell rendering. Identity assertions
  are scoped to the header banner because `#general` now lists its active Members.
- `test/browser/sign-in-and-profile.spec.ts` — `/signin` → `/setup` redirect on an unconfigured
  deployment; sign-in client validation, generic failure with no cookie, success into the shell,
  HttpOnly/SameSite cookie, reload persistence, signed-in `/signin` redirect, and sign-out to
  `/signin` with protected routes closed; profile dialog display-name validation/update/avatar and
  persistence, wrong-current-password and short-new-password errors, successful password change,
  and sign-in only with the new password; mobile-width sign-in and profile dialog with no
  horizontal overflow; no third-party requests or unexpected console errors. Identity assertions
  on the home Channel are scoped to the header banner.
- `test/browser/invites.spec.ts` — Admin creates an invite, copies the one-time link, sees pending
  metadata, reloads (link gone), revokes it, and sees the revoked status; a second browser context
  opens the invite link, sees the bound email and Workspace, gets client and server Handle errors,
  accepts, and lands in the shell as a Member with an HttpOnly/SameSite session; Members see no
  Administration navigation and are redirected away from `/admin/invites`; bad, used, revoked, and
  token-less invite links show one generic unavailable state with no email/Workspace leak; mobile
  widths have no horizontal overflow and no third-party requests or unexpected console errors.
  Identity assertions on the home Channel are scoped to the header banner.
- `test/browser/admin-reset-links.spec.ts` — the Member's warning on two devices (after a reload, on a
  phone, on expiry), cancelling from it and from the Members screen, and an emailed or failed reset that
  shows the Admin no link.
- `test/browser/members-and-reset.spec.ts` — Admin Members screen with emails/roles/statuses/
  timestamps, pending invitation metadata, and Administration navigation (`Members`, `Invites`,
  `Workspace`); reusable MemberPicker search by Handle and display name (Avatar shown, no emails),
  click and keyboard selection, clearing, and one-time reset-link generation/copy; a signed-in
  Member completing the reset link in their own browser context (fragment cleared, client/server
  validation, session revoked/cookie cleared, sent to sign-in with notice, new password works, old
  password fails) and the Admin seeing the link become Used; deactivation/reactivation with revoked
  reset link and generic unavailable page; promote/demote with immediate authorization and
  last-Admin errors; Workspace rename with validation, immediate header/title/session update,
  reload/member visibility, and non-Admin/unauthenticated denial of Admin screens; generic
  unavailable reset states for forged/revoked/used/missing links; and mobile-width rendering of
  Members, picker, Workspace settings, and reset pages without horizontal overflow (the signed-in
  Member landing assertion is scoped to the header banner because `#general` lists Members).
- `test/browser/webhooks.spec.ts` — adding a webhook and copying its address, how its Messages look in the
  Channel, Pins, and search, replacing an address, and one that stopped. The same by touch is in
  `phone.spec.ts`.
- `test/browser/bots.spec.ts` — making a bot and copying its key, adding it to a Channel and `#general`, how
  its Messages look, a new key, a bot whose key never arrived, letting it read everything, stopping one, and the Admin's list. Making and
  stopping one by touch is in `phone.spec.ts`.
- `test/browser/channel-settings.spec.ts` — renaming a Channel that someone else is typing in, links with
  old names, and an archived Channel being read-only everywhere until a member restores it. The same by
  touch is in `phone.spec.ts`.
- `test/browser/group-dms.spec.ts` — choosing people without losing what is typed, the group appearing live
  for the others, the list of who is in it, an Admin outside seeing nothing, and the same people getting the
  same group. The same by touch is in `phone.spec.ts`.
- `test/browser/channels.spec.ts` — public Channel creation in `/channels` with client validation
  (required, malformed, reserved), server duplicate-slug conflict, auto-join and navigation to the
  Channel view, directory join/open/leave with sidebar updates, public non-member join affordance
  with no Members or contents, and `#general` read-only member listing with no add/remove/leave
  controls; private Channel creation at mobile width, adding a Member through the reusable
  MemberPicker, directory privacy, private member visibility, Admin non-member sidebar/directory
  absence and generic “Channel unavailable” denial without member or slug leakage, Member removal
  dropping the removed Member's sidebar and direct access on reload, and self-removal updating the
  sidebar and directing to the directory; all browser runs assert no third-party requests, failed
  requests, or unexpected console errors. The Channel empty state (`No messages yet`) remains
  asserted now that the real timeline and composer render around it.
- `test/browser/messages.spec.ts` — Chromium coverage for composing with client-side empty and
  over-10,000 validation; optimistic pending state with disabled composer, reconciliation to
  `Sent`, chronological order, sidebar `lastActivityAt` refresh, controlled `500` failure with
  `Failed to send` plus same-key `Retry` and no duplicate, and reload persistence; reading
  52 seeded Messages with 50-per-page initial history, loading older Messages by cursor with a
  visible loading state and no duplicates, initial timeline error + `Try again` + empty state,
  non-member join affordance before joining, author Avatar/display name/Handle/timestamp; access
  loss on a removed Member's send refreshing the view to the join affordance and dropping the
  sidebar entry (with `/ws` intercepted so this still exercises the denied-send fallback when live
  events are unavailable); and out-of-band session revocation returning the tab to sign-in live
  without a reload; all with no third-party requests, failed requests, or unexpected console
  errors.
- `test/browser/dms.spec.ts` — Chromium coverage for the `Direct messages` sidebar section and
  `New message` route; the reusable MemberPicker excluding the acting Member; selecting a recipient
  to open an empty compose view that creates no DM or API request (asserted against the
  Conversations API); first-Message creation, navigation to `/dm/:conversationId`, counterpart
  header, sidebar DM entry with Avatar/Handle/last activity, reload persistence, a controlled `500`
  DM send with `Failed to send` plus same-key `Retry` and no duplicate, and mobile-width rendering
  without overflow; a second browser context where the other participant is signed in before the
  DM exists, sees it after reload, opens it from the sidebar, reads both Messages, and replies
  (observed by the first participant after reload); and a non-participant Member who, both before
  and after promotion to Admin, gets no sidebar entry and the same generic `Direct message
  unavailable` state for both the existing DM route and an unknown DM route, without
  existence/member/Message leakage; all with no third-party requests, failed requests, or
  unexpected console errors.
- `test/browser/realtime.spec.ts` — Chromium realtime coverage: live Channel Messages exchanged
  between two browser contexts without reload (optimistic/HTTP/WS reconciliation without duplicates
  or client errors, sidebar last-activity updates); live DM creation where the other participant's
  sidebar gains the entry and the open DM view shows both directions of Messages without reload; live
  Channel membership add/remove updating the sidebar and flipping an open public view between the
  join affordance and joined view, plus private-Channel add/remove moving an open view to the
  generic denied state and creator sidebar updates; a forced connection drop (workerd stopped and
  restarted on the same origin/data directory while the browser is offline) showing
  `Reconnecting…`, then reconnecting and recovering the Message missed while offline through
  history re-fetch, with no duplicate and continued live delivery; multi-tab consistency through the
  shared session (events reach both tabs, one tab's send appears in the other, signing out in one
  tab returns both to sign-in); and deactivation returning an open tab to sign-in live, rejecting
  sign-in until reactivation, then allowing a fresh sign-in and realtime connection. All with no
  third-party requests, failed requests, or unexpected console errors where applicable.
- `test/browser/threads.spec.ts` — Chromium Thread coverage: opening a Channel root's Thread panel
  with observable loading state, root + chronological Replies with Avatar/author/Handle/timestamp,
  Reply composer inline validation, optimistic `Sending…` → controlled `500` failure → same-key
  `Retry` without duplicates, live root reply count and `Last reply by …` metadata in both the
  panel and main timeline, and `Close thread` returning to the Conversation; live Replies exchanged
  between two browser contexts without reload (deduplicated optimistic/HTTP/WS reconciliation, both
  panels and root metadata updating, no `Reply` action on panel root or Replies); older-Reply
  pagination with loading/error/`Try again` states and chronological prepend without duplicates,
  plus initial Thread loading/error/empty states; and a DM Thread opened and replied to from the
  sidebar/DM view that re-fetches its Thread page after a forced reconnect (workerd stopped and
  restarted while offline) to recover a Reply missed while offline, keeps DM header/root metadata
  consistent, and continues receiving live Replies with no duplicates. All applicable runs assert
  no third-party requests, failed requests, or unexpected console errors.
- `test/browser/edits-and-deletes.spec.ts` — Chromium coverage for ticket 12: inline edit
  validation (empty and over-10,000 bodies blocked client-side without a PATCH), Save/Cancel,
  edited marker with timestamp/title, no history UI, inline delete confirmation with Cancel, and
  content-free inert Tombstones persisting across reload with position preserved; live edits and
  Tombstones across two browser contexts plus a forced reconnect (workerd stopped and restarted
  while offline) recovering an edited root, a deleted Message, a Reply Tombstone, updated Thread
  counts/last-reply metadata, and a root Tombstone with `View thread` and closed Replies; Admin
  public-Channel `Delete`-only moderation versus no Admin controls in private Channels or DMs
  (author-only controls and cross-context edits/Tombstones in those Conversations); and Thread
  panel Reply edit/delete (live between contexts), root deletion from the panel keeping Replies
  readable with the composer replaced by a closed-Replies note, Reply deletion updating root
  counts/last-reply metadata, Tombstone placeholders with no actions, and `View thread` reopening
  a root Tombstone whose live Replies are all deleted.
- `test/browser/attachments.spec.ts` — Chromium Attachment coverage: upload progress (a held
  upload showing progress and a disabled `Uploading…` Send button), controlled `500` upload failure
  with `Retry` and same-key re-upload, removing a pending uploaded file, Attachment-only Channel
  send with an inline PNG preview loading and surviving reload, a non-image download card showing
  original filename/content type/size with real download bytes and filename, client-side 25 MB,
  empty-file, and 10-file count errors, Thread Reply and DM Attachments with preview and download
  card, deletion removing the card and denying download (`404`), and member/non-member access
  boundaries across browser contexts; all with no third-party requests, failed requests, or
  unexpected console errors.
- `test/browser/reactions.spec.ts` — Chromium coverage for ticket 14: built-in Unicode picker
  open/Escape/focus-return and mobile-viewport containment; adding reactions from the picker grid
  and by clicking chips; free-entry validation for arbitrary Unicode emoji outside the grid (clear
  inline error and no chip on invalid text, error clearing on edit, Enter and `Add` submission,
  whitespace trim, live cross-context chip/count/who-reacted, toggle-off through the same path,
  Escape focus return, and mobile layout); counts, pressed state, accessible who-reacted names/tooltips, and
  viewer-specific presentation; multiple distinct emoji including multi-codepoint `❤️`; picker
  toggle-off; own-removal leaving another Member's same-emoji Reaction; live cross-context updates
  and reload persistence; DM root and Thread-panel Reply Reactions with live two-context updates,
  independent root/Reply summaries, and reload recovery; Tombstone clearing and absence of Reaction
  controls; public-Channel non-member join affordance with no Reaction UI; private-Channel and DM
  non-participant unavailable states with no Reaction UI; Admin no-removal behavior (clicking
  another Member's chip adds Admin's own, second click removes only Admin's); and a controlled
  failed add with inline alert, disabled controls/`Saving…` pending state, and Retry reusing the
  same emoji; plus a forced connection drop (workerd stopped/restarted while Bob is offline)
  recovering removed and added root/Reply Reactions in both the main timeline and an open Thread
  panel on reconnect, followed by live cross-context updates. All runs assert no third-party
  requests, failed requests, or unexpected console errors.
- `test/browser/read-state.spec.ts` — Chromium coverage for ticket 15: sidebar unread badges
  appearing for another Member's root in both tabs of the recipient, staying while neither tab
  views the Channel, clearing when a tab opens it, and syncing the cleared state to the other tab;
  live root arrival while the Channel is open marking read automatically; Thread root unread Reply
  indicators for participants (and none for non-participants), clearing in both tabs when the Thread
  opens, reappearing live on a new Reply without inflating Conversation unread/sidebar badge, and
  clearing again when the Thread reopens; no marking while a simulated hidden page is open and
  marking on visibility return (verified through read-request observation); join-initialized
  Channel history shown without unread while a newer Message is unread and all history remains
  visible; and new-DM creator-read/recipient-unread badges clearing when the recipient opens the
  DM, reappearing live while away, and never showing for the creator.
- `test/browser/formatting-and-mentions.spec.ts` — Chromium coverage for ticket 16:
  rendered Markdown formatting (bold/italic/strikethrough/inline code, fenced code, blockquote,
  safe external and `mailto` links with `target="_blank"`/`rel` attributes) and readable plain
  text; DOM safety for raw HTML/script/img/iframe/embed content, unsafe link schemes (no
  `javascript:`/`data:` anchors, labels shown as plain text, no execution or injected elements),
  literal image syntax, and malformed markup with no partial formatting or horizontal overflow on
  mobile; structured mention chips versus plain unknown/non-member Handles in Channel roots and
  Replies and DM roots and Replies (chip Handle/user-ID attributes and display-name tooltip);
  live and inline-edit Mention reconciliation, removal of all Mentions, content-free Tombstones
  without chips or actions, and preserved edit/delete controls; and accessible Handle autocomplete
  in Channel, new-DM, and Thread Reply composers (eligible Member list, non-member and reserved
  exclusions, `aria-expanded`/`aria-controls`/`aria-activedescendant`, ArrowDown/Enter insertion,
  Escape close, click insertion, trailing space/plain-text insertion, Enter-to-send after
  selection, sent chips, and reload persistence); and the question before a Channel-wide Mention in a
  Channel with six members (cancel, send, and the chip).
- `test/browser/mentions.spec.ts` — Chromium coverage for ticket 17: Mentions loading/error/retry
  and empty states; live root and Reply Mention arrival on an open Mentions view with sidebar and
  Mentions navigation badges; rendered body/mention chips, author, Conversation context, Thread
  context, timestamps, and unread/read styling; root Mention links opening the Conversation and
  clearing root Mention/Conversation unread while Reply Mentions stay unread; Reply Mention links
  deep-linking to `?thread=<rootMessageId>` and opening the Thread panel; fresh direct load of a
  Thread deep link after reconnect; 51-Mention paging with a visible older-loading state and a
  mobile viewport without horizontal overflow; live edit add/remove and delete of mentioning
  Messages across two tabs; mention-created Thread participation indicators (earlier Reply read,
  mentioning Reply unread) clearing when the Thread opens and syncing read state to the other tab
  still on Mentions; DM Mentions (context, badges, opening clears across tabs); and reconnect
  recovery of Mentions, badges, and DM creation missed while offline.
- `test/browser/release-smoke.spec.ts` — Chromium coverage for ticket 19's cross-feature V1
  journey and release gaps: (1) the complete journey in two browser contexts — first-run setup
  from the startup-log setup token, Admin invite creation and second-context acceptance, public
  Channel creation and directory join, live Messages between contexts without reload,
  Thread/Reply with root reply-count/last-reply metadata, Reaction picker add/remove with counts
  and who-reacted, composer Handle autocomplete plus Markdown/mention rendering, unread and
  Mention sidebar badges, the Mentions view unread/read states and Conversation/`?thread=` deep
  links clearing indicators, image/file Attachment upload with inline preview and real downloads
  (filenames and exact bytes), private-Channel non-member isolation (including an unresolved
  non-member `@handle`), and a mobile-width shell/composer send with no horizontal overflow; (2)
  DM parity and Thread deep links on `/dm/:conversationId` and `/` — DM and `#general` Reply
  Mentions, read/unread clearing, shareable/reloadable `?thread=` URLs, closing clearing the
  query, and browser Back/Forward restoring open/closed Thread state; and (3) reconnect
  reconciliation after a forced offline drop — another session's read, an edit, a delete, a
  Reaction, a root Mention, and a Reply Mention are reconciled on reconnect with correct unread,
  Mention, and Thread-root indicators. All runs assert no third-party requests, failed requests,
  or unexpected console errors.
- `scripts/smoke-production.mjs` — production image, Compose/container hardening, Caddy TLS/ingress,
  compression, `/ws` rejection and authenticated realtime delivery through Caddy, streamed
  Attachment uploads and inline-image/attachment downloads through Caddy with bytes round-tripped
  through local R2 and `nosniff`/disposition checks, unauthenticated download `401` and
  cross-origin upload `403`, cross-feature chat through Caddy (invite/second Member, Markdown and
  Mention source plus structured Mention, live Message/Reaction/read-state events, Reaction
  counts/who-reacted, Conversation and Thread read/mention clearing, private-Channel non-member
  isolation), JSON logs and header stripping with no Attachment filename/body canaries, active
  health checks and failover (including the `files` check in `/api/health`), and `/data` persistence
  across a graceful restart including local R2 files and a post-restart Attachment download (run
  with `pnpm smoke:production`).
- `scripts/backup.mjs`, `scripts/restore.mjs`, `scripts/lib/backup.mjs`, `scripts/lib/ops.mjs`, and
  `scripts/test-backup-restore.mjs` — host-side quiesced backup, restore with rollback, pure
  backup/retention/manifest helpers, and the operational backup/restore test (including a second
  Member's restored read state, Reactions, Mentions, and mention-created Thread participation
  from migrations 9–12; run with `pnpm test:backup-restore`; see
  [Backups, restore, and upgrades](#backups-restore-and-upgrades) and
  [docs/deployment.md](docs/deployment.md#backups)).

## Test files added after V1

These files exist under `test/` and were missing from the inventory above. They cover V1.x
hardening, `v0.1.0-beta.2`, and `v0.2` (Search, Channel topics, Pins, Notification preferences,
Presence, jump-to-message). Run them with `pnpm test` (Vitest) or `pnpm test:e2e` (Playwright).

### Unit (`test/unit/`)

| File | Covers |
| --- | --- |
| `search.test.ts` | Search query and cursor parsing, highlight splitting |
| `topics-and-pins.test.ts` | Channel topic and Pin validation, `pin.updated` events |
| `presence.test.ts` | Presence store, Realtime Hub socket partitioning, passive offline planning |
| `user-identity.test.ts` | User identity store |
| `sidebar-sync.test.ts` | Sidebar sync store |
| `channel-members.test.ts` | The open Channel's member list: load, retry, add, remove, live changes |
| `live-resource.test.ts` | Live loading behind the lists, Pins, Member picker, and Admin Members page: load, events, refresh, reconnect, lost access |
| `conversation-sync.test.ts` | Conversation sync engine |
| `web/opening.test.ts` | The opening answer fills the Conversations kept in memory, once, and not after access is lost or for the next Member |
| `web/user-avatar.test.ts` | An Avatar image waits until the server said who is signed in |
| `opened-conversations.test.ts` | Conversations kept in the tab's memory: going back, catching up, limits, and forgetting |
| `router.test.ts` | Worker router path matching, decoding, and 405 allowlists |
| `browser-alerts.test.ts` | Document title formatting, device alert settings, alert controller |
| `composer-media.test.ts` | Pasted-image names, clipboard and drag-and-drop file extraction |
| `slack-ui-helpers.test.ts` | Timeline grouping, composer formatting helpers, going on with a list |
| `drafts.test.ts` | Drafts for each Conversation and Thread, when they are saved, and when they are dropped |
| `avatar-lifecycle.test.ts` | Avatar reservation, rate limiting, orphan-safe cleanup |
| `local-r2-storage.test.ts` | Local-R2 storage module (ADR-0005) |
| `http-body.test.ts` | Content-Length parsing, bounded byte and JSON readers |
| `one-time-token.test.ts` | One-time token lifetimes and expiry |
| `do-effects.test.ts` | Durable Object transaction-and-effect runner, maintenance alarm |
| `restore-process.test.ts` | `restore.mjs` security and rollback process seam |
| `stack-client.test.ts` | `StackClient` transport, cookies, CSRF headers, TLS/SNI, Avatar helpers |
| `harness-avatars.test.ts` | Harness Avatar fixtures and HTTP helpers |
| `harness-contracts.test.ts` | Harness contract assertions |
| `error-boundary.test.ts` | Top-level error boundary fallback panel |
| `context-menu-position.test.ts` | Menu placement and submenu flip, clamp, and stacking |
| `context-menu-state.test.ts` | Menu keyboard reducer (arrows, Home and End, typeahead, submenus, hover) and item composition |
| `context-menu-gestures.test.ts` | Native-menu rules, ContextMenu and Shift+F10 keys, long-press timing |
| `context-menu-message-builders.test.ts` | Message capabilities and the Message, link, and Attachment menus |
| `context-menu-conversation-builders.test.ts` | Sidebar Channel and DM menus (no Leave for `#general`, none for non-members) |
| `context-menu-member-builders.test.ts` | Member menu and the Admin role and status rules |

### Integration (`test/integration/`)

| File | Covers |
| --- | --- |
| `search.test.ts` | `GET /api/search` |
| `topics-and-pins.test.ts` | Channel topic and Pin HTTP and realtime contract |
| `notifications.test.ts` | Conversation Notification preferences |
| `avatars.test.ts` | User Avatars API |
| `http-hardening.test.ts` | Request hardening, byte-capped JSON, opaque private-Conversation 404s |
| `channel-content-access.test.ts` | Access, delete rule, limits, and write throttle for every kind of Channel content |
| `route-rate-limits.test.ts` | Every route that changes something or searches is refused over its limit, from the list in `test/harness/write-routes.ts` |
| `stack-client-and-seed.test.ts` | `StackClient` and `scripts/seed-dev.mjs` against real workerd |

### Browser (`test/browser/`)

| File | Covers |
| --- | --- |
| `search.spec.ts` | `/search` via top bar, shortcut, and Quick Switcher; filters; safe highlights |
| `topics-and-pins.spec.ts` | Live Channel topic edits, Pin and unpin, jump to pinned Message |
| `notifications.spec.ts` | Channel and DM notification preferences, per-device ProfileDialog settings |
| `jump-to-message.spec.ts` | `?message=` and Thread deep links anchor and highlight the target |
| `custom-emoji.spec.ts` | Adding, finding, and removing Custom emoji, dropping and pasting, reacting with one, less motion, pictures that fail, only those in view loaded, on a computer and a phone |
| `scheduled-messages.spec.ts` | Scheduling from the composer by mouse and keyboard, changing, sending early, deleting, one that comes due, one that can't be sent, what stays in the composer |
| `scheduled-messages-phone.spec.ts` | Scheduling and the list on a phone, in WebKit |
| `favorites.spec.ts` | Adding and removing from a row's menu and the header, live on a second screen, unread badge, leaving a favorite Channel, one that fails |
| `favorites-phone.spec.ts` | Favorites from a DM and a Channel's details, and their place on Home, in WebKit |
| `voice-messages.spec.ts` | Recording, cancelling, listening, sending, playing from another point and faster, no permission for the microphone, leaving while it records |
| `polls.spec.ts` | Making a Poll by keyboard, an answer that gets lost, voting in two browsers, a refused vote, closing, quick clicks |
| `polls-phone.spec.ts` | Making a Poll and voting, sizes, and long choices, in WebKit |
| `voice-messages-phone.spec.ts` | Playing a Voice message and the layout of the recorder, in WebKit |
| `slack-import.spec.ts` | "From Slack" on imported Messages in a Channel and in search, people without a Membership, and importing a file: a wrong one, stopping, going on, a lost answer, publishing, removing |
| `slack-import-phone.spec.ts` | Importing and publishing on a phone, sizes, and a long Channel name, in WebKit |
| `slack-ui.spec.ts` | Quick Switcher, theme switcher, formatting toolbar, grouping, quick-reacts |
| `context-menus.spec.ts` | Right-click menus: Message actions, sidebar menus, link, Attachment, and Member menus, Pins and Search rows, Admin member actions, keyboard flow, native menu kept, 390 px viewport, long press |

Production smoke (`pnpm smoke:production`) runs twelve checks; see
[deployment.md](deployment.md#automated-production-like-smoke).

### v0.2 verification evidence

Run in a single worktree on branch `ship-polish`, after the error-boundary change. Only commands whose numbers were produced in that worktree are listed.

| Command | Result |
| --- | --- |
| `pnpm typecheck` | pass (worker, web, Node/test, browser-test projects) |
| `pnpm test` | pass: 84 files / 991 tests in the clean run; 3 other runs on a loaded host each had 1-2 timing-related failures (e.g. `test/integration/avatars.test.ts` spoofed-Content-Type case) that did not repeat |
| `pnpm test:e2e` | 79 of 80 Chromium tests passed; `dms.spec.ts` "starts a DM from the New message picker" failed once on an aborted `POST /read` request and passed on an isolated re-run |
| `pnpm build` | pass; one JS chunk, 531.56 kB (145.10 kB gzip) |

`pnpm smoke:production` and `pnpm test:backup-restore` were not run for v0.2 here (they need Docker
and loopback ports 80/443), so this section records no results for them.
