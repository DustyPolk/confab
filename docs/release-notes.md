# Confab release notes

Before the public release of 0.2.0-beta.1, this project was called "Team Chat", so older commits and records use that name.

> **Post-V1 milestones layered on top of V1:**
> - [v0.2 — Daily-driver features & beta release polish (Migration 16)](#v02--daily-driver-features--beta-release-polish-migration-16):
>   in-DO FTS5 Search (`GET /api/search` + `/search`, ADR-0006), anchored `around=`/`after=`
>   pagination and jump-to-message, server-persisted per-Conversation Notification preferences
>   (`all`/`mentions`/`muted`) with tab-title/favicon unread indicators and browser alerts, ephemeral
>   online Presence (`presence.snapshot`/`presence.updated`, ADR-0007), editable Channel topics,
>   Conversation Pins (`pin.updated`), composer image paste/drag-and-drop, image Lightbox, and
>   extended operational smoke and backup/restore drills.
> - [v0.1.0-beta.2 — Security hardening (Migration 15)](#v010-beta2--security-hardening-migration-15):
>   IPv6 `/64` canonicalization, dual-IP sign-in isolation + global emergency cap, Admin
>   `resetOnSuccess: false`, 50-distinct-emoji Reaction cap, pre-body Avatar admission + unified
>   Workspace local-R2 quota, 1-hour interval-rolled sessions + single-pass `/ws` upgrade,
>   centralized HTTP security headers + tight SPA/SVG CSP, uniform DO access + `1008` unsolicited
>   client frame close, and snapshot restore canonical paths + strict Compose allowlist.
> - [Beta release readiness (Migrations 13–14)](#beta-release-readiness): Slack-inspired UI
>   overhaul, uploaded User Avatars, live `user.updated` identity projection, declarative Worker
>   router, unified DO effects runner, decoupled Web sync stores, and `StackClient` / `pnpm seed:dev`.

**Release:** Confab V1 (tickets 01–19) plus post-release review follow-up fixes
**Release date:** 2026-12-16
**Branch:** final V1 integration branch (`review/v1-fixes` merged at
`4a45fa1`; post-release dev-stack fixes at `0939977` and `ff21f26`)
**Release tree:** `4a45fa1` (final V1 integration tip `3b5a960` plus review follow-up
code `11adb47` and docs `5c442d4`; its tree is identical to the `review/v1-fixes` tip `5c442d4`).
The full release pass was re-run on `4a45fa1`. Post-release dev-stack fixes (`0939977` and
`ff21f26`, items 7–8 below) changed only `vite.config.ts` dev proxy matching,
`scripts/check-dev-stack.mjs`, `compose.dev.yaml`'s dev healthcheck, and README dev wording;
production build/runtime code and all release-pass suites are unchanged and were re-verified with
typecheck, production build, Vitest (769 tests), `pnpm dev:check`, a Chromium load of the setup
page, and a 25-second idle stability check of the setup token. The final integration tip is a
docs-only commit after `ff21f26`.

Confab V1 is the first complete release of the self-hosted, single-Workspace, Slack-style team
chat. It runs as one pinned `workerd` process serving the React/Vite SPA, the HTTP API, and the
WebSocket event stream, with one SQLite-backed Workspace Durable Object for all Workspace state and
workerd's local R2 binding for Attachment bytes, fronted by Caddy for TLS, compression, JSON access
logs, and active health checks.

## Upgrade notes for the next release

- A restore by 0.2.0-beta.2 or earlier that was interrupted left `/data/.confab-restore-old` in the
  data volume with no `/data/.confab-restore-phase` next to it (`ls -la /data` in a helper
  container shows it; [the command](deployment.md#interrupted-or-partial-restore)). This version
  cannot tell how much of the data each side holds, so a restore, `--discard-safety-copy` and
  `--roll-back-to-safety-copy` all refuse while it exists. The nightly backup still commits and
  uploads `/data` without it, then exits non-zero with `safety_copy_pending` every night until it
  is resolved. Copy the volume aside, then follow
  [A safety copy this version cannot read](deployment.md#a-safety-copy-this-version-cannot-read),
  which checks `/data` against the snapshot's manifest before anything is deleted.

## Upgrade notes for 0.2.0-beta.2

- An install whose `compose.yaml` says `name: team-chat` (a Team Chat build, such as the commit
  tagged `v0.2.0-beta.1`) must not upgrade with the usual steps. The rename changed the Compose
  project, the Worker name, and the R2 bucket name, and workerd keeps data under all three, so the
  new release starts on an empty volume with the first-run setup page. Follow
  [Upgrading from a Team Chat install](deployment.md#upgrading-from-a-team-chat-install-020-beta1),
  which moves the data with `scripts/migrate-team-chat-data.sh` and copies the `TEAM_CHAT_*`
  settings to `CONFAB_*` names with `scripts/migrate-team-chat-env.sh`.

## Upgrade notes for 0.2.0-beta.1

- Every user signs in once after upgrading, because the session cookie was renamed to
  `confab_session` (`__Host-confab_session` on HTTPS deployments).

## Security fixes in 0.2.0-beta.1

- Invitation and reset links created by an Admin are revoked when that Admin is deactivated or
  demoted.
- Password reset links are revoked when the password changes.
- The first-run setup token no longer changes while the server sits idle.
- The session cookie uses the `__Host-` prefix on HTTPS deployments.
- The app sends the HSTS header itself, and Caddy replaces the upstream value rather than adding a
  second one.
- The development server binds to localhost only.
- Search work is bounded to the caller's own conversations, including filter-only queries.

## What is in V1

- **Runtime and deployment:** multi-stage production image on `cloudflare/workerd:1.20261214.1`
  (non-root 65532, read-only root filesystem, dropped capabilities, 30-second stop grace, named
  `/data` volume, read-only env file), Caddy `2.11.9` TLS ingress on loopback/internal networks,
  `GET /api/health` (Worker, Workspace DO, SQLite storage, and local R2 `files` probe), JSON
  application logs, JSON Caddy access logs, and a fully containerized development stack (workerd
  watch + Vite HMR).
- **Setup, identity, and roles:** one-time setup token from startup logs, restart rotation while
  unconfigured, setup closure after first use, invite-only accounts with email-bound single-use
  7-day invites, Admin-issued 7-day password-reset links, salted PBKDF2-HMAC-SHA-256 password hashes (600,000 iterations),
  server-side sessions in `HttpOnly; SameSite=Lax` (Secure in production) cookies with 30-day
  rolling expiry and immediate revocation (including invite acceptance rotating out and closing the
  presented session's WebSockets), Admin/Member roles, deactivation/reactivation, last-active-Admin
  protection, email privacy, and email-free member pickers.
- **Channels and DMs:** fixed `#general` (auto-join, cannot be left/changed), public and private
  Channels with immutable unique slugs, self-service public join/leave, member add/remove by
  Channel members, private Channel hiding, fixed two-participant 1:1 DMs created atomically with
  the first Message, and participant-only access (outside Admin reach).
- **Messages, Threads, edits, and deletes:** per-Conversation sequences, client idempotency keys
  and duplicate-free retries, 10,000-code-point bodies, single-level Threads with Replies and root
  reply/last-reply metadata, author-only edits with edited markers, content-free inert Tombstones,
  public-Channel Admin moderation with no private-Channel/DM override, and cursor pagination.
- **Formatting, Mentions, and Reactions:** safe Markdown subset (bold, italic, strikethrough,
  inline code, fenced code, blockquotes, safe `http:`/`https:`/`mailto:` links) with raw HTML and
  embeds never rendered; structured direct `@handle` Mentions resolved only for active Members with
  Conversation access, rendered as chips, with composer autocomplete; Unicode emoji Reactions
  (multiple distinct emoji, own-only toggle, counts and who-reacted, cleared on deletion), with a
  built-in picker grid plus a labelled free-entry field so any valid Unicode emoji is reachable in
  the browser.
- **Read state, unread, and Mentions view:** server-side per-Conversation and per-Thread read
  positions, derived unread counts excluding own Messages and Tombstones, sidebar unread and Mention
  badges, participant-only Thread-root unread Reply indicators, mention-based Thread participation,
  and the `/mentions` view (newest-first, cursor-paged, Conversation/Thread context, read/unread
  state, Conversation links, and `?thread=<rootMessageId>` deep links).
- **Attachments:** up to 10 files per Message, 25 MB each, streamed uploads/downloads through the
  app and local R2, pending ownership and 24-hour expiry with DO-alarm cleanup, atomic claims,
  inline previews for safe raster images, download cards for all other types, access checks by
  Conversation membership, and removal with deleted Messages.
- **Realtime:** one authenticated, same-origin `/ws` WebSocket per tab with access-checked fanout
  (`message.created`, `message.updated`, `message.deleted`, `reaction.updated`,
  `conversation.updated`, targeted `read-state.updated`, additive `session.revoked`), bounded
  backoff reconnect with full state re-fetch, multi-tab consistency, and immediate socket closure on
  revocation/deactivation and session rotation (sign-in or invite acceptance).
- **Operations:** host-side quiesced nightly backup script + systemd timer/cron (graceful stop,
  whole `/data` copy including SQLite and local R2, deployment config and pinned image capture,
  restart, SHA-256 manifests, 7 nightly + 4 weekly retention, weekly promotion), restore with
  preflight verification and rollback, pre-upgrade checklist, and documented upgrade/rollback.
- **Quality:** 60 Vitest files / 769 tests (pure-function units, harness self-tests, and running-app
  black-box integration tests against the built app under pinned workerd), 67 Chromium Playwright
  tests against the built SPA, a production-stack smoke through Caddy (ten checks at V1, twelve since v0.2), and an operational
  backup/restore/retention/failure drill.

## Pinned versions and host requirements

| Component | Pinned value | Notes |
| --- | --- | --- |
| workerd runtime | `1.20261214.1` | npm binary for tests/harness; `cloudflare/workerd:1.20261214.1` production image; image label `org.confab.workerd-version=1.20261214.1` |
| Caddy ingress | `2.11.9` | TLS/ACME, WebSocket proxy, compression, JSON access logs, active `/api/health` checks; certificate/ACME volumes are excluded from backups and reissuable |
| Node | `26.12.1-trixie-slim` build stage; Node.js 26 LTS host requirement | Host Node 26+ for build/tests; `scripts/backup.mjs`/`scripts/restore.mjs` need Node.js 26 LTS plus host `docker`/`docker compose` (no `pnpm install` required) |
| pnpm | `12.29.0` | `packageManager` field with `allowBuilds` in `pnpm-workspace.yaml` |
| React / Vite | `19.3.1` / `8.4.4` | SPA bundled and self-hosted; no third-party CDNs or runtime external requests |
| TypeScript / Vitest | `7.0.2` / `5.1.2` | |
| Playwright | `1.66.0` | Chromium only (headless); no cross-browser parity claims |
| esbuild | `0.28.2` | Prebundles the Worker; runtime image is distroless with no shell/Node/pnpm |
| Worker / state layout | Worker `confab`; DO `Workspace` (SQLite) in `confab-Workspace/`; local R2 binding `FILES` in `r2/`; data at `/data` | Keep stable across upgrades and restores; workerd does not migrate stored state |

workerd `--experimental` is required for local R2 and static assets in the pinned version; re-test
both when considering a workerd upgrade. The single-node deployment has no HA, zero-downtime
deploy, or automatic rollback: a restart briefly stops workerd and Caddy returns `503`.

## Database migrations

Migrations are application-owned, versioned, idempotent SQL executed in a single transaction when
the Workspace DO starts; a newer-than-code schema is refused (downgrade refusal), and there are no
down migrations. **V1 shipped migrations 1–12; Beta readiness, `v0.1.0-beta.2`, and `v0.2` add
migrations 13–16. The next free migration number is 17.**

| Version | Name | Delivered by | Adds |
| --- | --- | --- | --- |
| 1 | `baseline` | V1 / 01 | core schema foundation |
| 2 | `identity_sessions_and_general_channel` | V1 / 03 | Users, Memberships, Sessions, Channels, `#general` |
| 3 | `invitations` | V1 / 05 | hashed single-use Invites |
| 4 | `password_resets` | V1 / 06 | hashed single-use password-reset tokens |
| 5 | `messages` | V1 / 08 | Messages, sequences, idempotency, Thread columns, triggers |
| 6 | `direct_messages` | V1 / 09 | fixed two-participant DM pairs |
| 7 | `thread_metadata_version` | V1 / 12 | `messages.thread_version` for versioned Thread metadata |
| 8 | `attachments` | V1 / 13 | Attachment metadata + `attachment_cleanup` queue |
| 9 | `message_reactions` | V1 / 14 | `message_reactions` + `messages.reactions_version` |
| 10 | `read_state_and_thread_participants` | V1 / 15 | `conversation_read_positions`, `thread_participants`, triggers, backfill |
| 11 | `message_mentions` | V1 / 16 | structured `message_mentions` with access/live-Message triggers |
| 12 | `mention_thread_participation` | V1 / 17 | Mention ordering index plus backfill of mention-created Thread participants |
| 13 | `user_avatars` | Beta readiness | nullable `users.avatar_*` columns, consistency triggers, `avatar_cleanup` queue |
| 14 | `pending_avatars` | Beta readiness | `pending_avatars` pre-write upload reservations with TTL expiry index |
| 15 | `abuse_control_and_reaction_cap` | `v0.1.0-beta.2` | indexed `rate_limit_buckets.expires_at` + 50-distinct-emoji `message_reactions` cap trigger |
| 16 | `v02_search_topics_pins_notifications` | `v0.2` | `message_search_fts` (FTS5 + backfill), `messages_created_id_idx`, `channels.topic`, `conversation_pins` (25-Pin cap + live/immutable triggers), `conversation_notification_preferences` |

`LATEST_SCHEMA_VERSION` is **16**; `/api/health`'s `storage` check passes only when the Workspace DO
schema is migrated to 16. Upgrades must take a verified quiesced backup and preserve the previous
image; rollback restores the previous data
directory and pinned image (workerd never migrates state backward). See
[deployment.md](deployment.md#upgrade-procedure), [Schema migrations](deployment.md#schema-migrations),
and [Rollback](deployment.md#rollback).

## Release verification

This section is **V1 evidence only**; no v0.2 run is recorded here. All commands were run **sequentially** in the main checkout on the final merged
V1 integration release tree (`4a45fa1`, tree identical to the `review/v1-fixes` tip
`5c442d4`) with Docker + free loopback ports 80/443, then resources were cleaned up. The only change
after the pass is documentation (README, deployment, and this file); after that docs-only commit,
`pnpm typecheck` and `pnpm test` were re-run on the clean tree and passed (60 files / 769 tests).

| Command | Result | Evidence |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | PASS | Lockfile up to date, resolution skipped; 56 packages reused; 146ms |
| `pnpm typecheck` | PASS | Worker, web, Node/test, and browser-test TypeScript projects; 0.6s |
| `pnpm test` | PASS | **60 files / 769 tests** (27.0s) |
| `pnpm test:e2e` | PASS | **67 Chromium tests** (17 files; [details](#chromium-playwright-suite)) |
| `pnpm smoke:production` | PASS | **10 checks** (V1 smoke; the script now runs 12) through the real production image + Caddy ([details](#production-smoke)) |
| `pnpm test:backup-restore` | PASS | Real backup/restore/retention/failure drill with migration 9–12 data ([details](#backuprestore-drill)) |

Cleanup after the release pass: no `confab-smoke-*` or `confab-backup-test-*` containers,
volumes, or networks; no listeners on loopback 80/443; temporary smoke/drill directories removed;
no labeled Docker resources left by either project; the working tree clean after the docs commit.

### Chromium Playwright suite

- **67 tests / 17 spec files**, one worker, Chromium only, against the built SPA served by pinned
  workerd: passed in **9.0m** (wall 9m0s). All 63 pre-existing tests, the 3
  `release-smoke.spec.ts` tests, and the 1 new free-entry Reactions test passed, with no retries,
  skips, or failures.
- New in ticket 19: `test/browser/release-smoke.spec.ts` (3 tests) — the complete cross-feature V1
  journey in two browser contexts, DM/`/` Thread deep links and history/reload behavior, and
  reconnect reconciliation after a forced offline drop. See
  [Cross-feature audit and fixes](#cross-feature-audit-and-fixes).
- New in the review follow-up: `test/browser/reactions.spec.ts` adds a free-entry test for valid
  Unicode emoji outside the bundled grid (invalid-entry inline error, Enter/`Add` submission,
  whitespace trim, live chip/count/who-reacted, toggle-off through the same path, Escape focus
  return, and mobile layout); see [Review follow-up fixes](#review-follow-up-fixes-post-v1-code-review).
- Existing suites remain green: setup/shell, sign-in/profile, invites, members/reset, channels,
  messages, DMs, realtime, Threads, edits/deletes, Attachments, Reactions, formatting/Mentions,
  read state, and Mentions.

### Production smoke

`pnpm smoke:production` builds the real production image, runs workerd + Caddy on loopback 80/443
with Caddy's internal CA for `localhost`, and passed all **10 checks** of the V1 smoke (the script now registers 12; project
`confab-smoke-mxqxew52-1764173`, 25s wall including the production image build):

- Production image pinned to workerd `1.20261214.1` with no shell/Node/pnpm; Compose and container
  hardening (non-root 65532, read-only rootfs, `cap_drop: ALL`, no published workerd ports, private
  backend network, `/data` owned 65532:65532).
- TLS via Caddy's internal CA (TLS 1.3), HTTP→HTTPS 308, health JSON with
  `worker`/`workspace`/`storage`/`files` all `ok`, SPA + fallback, gzip+zstd assets, Worker-first
  API 404 and `/ws` 401/403 rejection through Caddy.
- Setup + authenticated WebSocket (`101`, live `message.created`) through Caddy.
- Two streamed Attachments claimed on a Message with inline PNG and attachment-disposition HTML
  downloads byte-identical through local R2 plus unauthenticated 401/cross-origin 403.
- **New cross-feature chat check:** invite + second-Member acceptance, Markdown/raw-HTML/mention
  source and structured Mention, live `message.created`/`reaction.updated`/`read-state.updated` for
  Conversation and Thread, Reaction add/remove counts and who-reacted, Mention unread/read
  clearing, and private-Channel non-member 404/directory hiding.
- 45 Caddy JSON access entries + 24 JSON runtime entries with TLS metadata and status/duration,
  headers stripped, no canaries; JSON application events on stdout and plain-text workerd runtime
  logs on stderr; Caddy active health checks observed at 5001ms spacing.
- Graceful SIGTERM exit 0 in 224ms, Caddy 503→200 failover/recovery, 2 Workspace SQLite files and
  5 local R2 files persisted across the restart, and the seeded Attachment still streamed after
  restart.
- Teardown verified no labeled containers, volumes, or networks remained.

### Backup/restore drill

`pnpm test:backup-restore` passed in **39.3s** (wall 41s, including the production image build)
with project `confab-backup-test-mxqxfjg7acd3`:

- Pinned image `sha256:170874ecdba96342bb0b739769638e9176df14e239cdb5f44af0664851a0a419` built and
  stack healthy; destination inside the live `/data` volume refused before stopping workerd;
  already-stopped-workerd quiescent backup succeeded and left workerd stopped; injected `docker cp` failure exited 1, restarted workerd (health 200), left no partial snapshot, and preserved
  prior snapshots.
- 12 injected-date backups (`2026-11-14`..`2026-12-13`) ended with exactly 7 nightly + 4 weekly
  snapshots and 6 pruned, with `weekly-2026-W47` surviving its pruned source `nightly-2026-11-22`;
  all 11 retained snapshots passed full manifest/data/config SHA-256 verification (backup
  maintenance outages 567–5340ms, all but one 567–671ms).
- `docker compose down -v` plus restore of `nightly-2026-12-13` restored drifted env/configuration
  byte-identically, left repository config unchanged, reported 16 `/data` entries owned
  `65532:65532`, started the recorded pinned image, and verified through Caddy: health 200, fresh
  sign-in, **2 root Messages + 1 Thread Reply + 4152-byte Attachment**, and the second Member's
  partial read (`unreadCount: 1`), Reaction count/who-reacted, unread Reply Mention with Thread
  context, and mention-created Thread participation (`threadParticipant: true`,
  `unreadReplyCount: 1`, `unreadMentionCount: 1`).
- A failing restore exited 1 and rolled back data, configuration, and stack, preserving the
  pre-restore live marker Message (`msg_HTvoPb5Do6uC2AzM`), Attachment, and read-state/Mention/
  Thread state.
- Corrupt-snapshot and pinned-image-mismatch preflights were rejected before touching live state
  and re-verified the same seeded data.
- Cleanup removed all project containers, volumes, networks, and temporary directories, with no
  listeners left on 80/443.

The health assertions in the smoke and drill now require the `files` check alongside `worker`,
`workspace`, and `storage`; the drill's retention summary derives its pruned count from
`EXPECTED_PRUNED` (6) instead of the previous hard-coded "5 pruned".

The drill now seeds an Admin invite accepted by a second Member and a second public Channel with
two roots, a Reaction, a partial read position, and a Thread Reply Mention; after restoring
`nightly-2026-12-13` from a wiped stack/volume, it verifies the second Member's `unreadCount: 1` and
`unreadMentionCount: 1`, the Reaction count/who-reacted, the unread Reply Mention with Thread
context, and mention-created Thread participation (`threadParticipant: true`,
`unreadReplyCount: 1`) — proving migrations 9–12 data restores with the Attachment bytes and
history. The failed-restore rollback and both preflight rejections re-verify the same state.

### Manual / by-hand checks

- `node scripts/backup.mjs --help`, `node scripts/restore.mjs --help`, and empty
  `CONFAB_BACKUP_DIR` `node scripts/restore.mjs --list` behave as documented; the host here runs
  Node 27-alpha, while the documented operations-host requirement is Node.js 26 LTS.
- No third-party requests, failed requests, or unexpected console errors in the browser suites
  (expected unauthenticated `401` boot probes and controlled failure responses are filtered per
  test).

## Cross-feature audit and fixes

Ticket 19 reviewed the final V1 app across DM parity, privacy boundaries, unread/Mention behavior,
reconnect after edits/deletes/Reactions/reads/Mentions, deep links, and Attachment access, and
fixed any real integration gaps within the affected behavior.

### Fixed gap: Thread deep-link URL state

The T17 `?thread=<rootMessageId>` deep links loaded a Thread on fresh navigation, but the client
did not keep the query in step with the open Thread afterwards:

- Closing a Thread opened from a Reply Mention left `?thread=<root>` in the address bar, so a
  reload reopened the closed Thread.
- Opening a different Thread while a stale `?thread=` query was present left the old query in the
  URL, so a reload reopened the old Thread.
- Browser Back/Forward did not reflect opening/closing a Thread.

Fix: `ConversationTimeline` reports Thread open/close to the shell through a new
`onThreadRouteChange` callback (wired through `ChannelPage`, `ChannelTimeline`, and
`DirectMessagePage`). Opening a Thread pushes `?thread=<rootMessageId>` (preserving other query
parameters); closing it replaces the current entry with the Conversation route without the query;
the existing router parses `?thread=` and `ConversationTimeline` already treated query changes as
open/close. This keeps deep links shareable, makes closing durable across reload, and restores
open/closed Thread context with browser history. Covered by `release-smoke.spec.ts` test 2 (DM and
home routes, fresh load, close + reload, Back/Forward) and test 1 (channel deep link + reload).

### Verified coverage (no further gaps found)

| Area | Existing coverage plus ticket 19 additions |
| --- | --- |
| **DM parity** | Messages/Threads: `test/browser/dms.spec.ts`, `threads.spec.ts` (DM Thread + reconnect), `threads.test.ts` (Threads in DMs). Reactions: `reactions.spec.ts` (DM root and Thread Reply; live/reload), `reactions.test.ts` (DM access matrix). Attachments: `attachments.spec.ts` (Thread/DM Attachments + access), `attachment-access.test.ts` (DM participants only), `attachment-messages.test.ts` (DM Attachment Messages). Mentions/unread: `mentions.spec.ts` (DM Mentions, badges, opening clears), `read-state.spec.ts` (DM creator-read/recipient-unread), `mentions-view.test.ts`, `mention-participation.test.ts`, `read-state.test.ts` (DM initialization). Edits/deletes/moderation: `edits-and-deletes.spec.ts` and `edits-and-deletes.test.ts` (author-only in DMs; no Admin override). Ticket 19: `release-smoke.spec.ts` test 2 (DM Thread Reply Mentions, unread badges, deep links, read clearing) and test 1. |
| **Privacy boundaries** | Private Channels hidden from directory/sidebar/non-members including Admins: `channels.spec.ts`, `channels.test.ts`; private-Channel and DM Messages/Threads/Reactions/edits/Attachments return one generic not-found to non-participants: `messages.test.ts`, `threads.test.ts`, `reactions.test.ts`, `edits-and-deletes.test.ts`, `attachment-access.test.ts`, `dms.test.ts`; non-member Admins get no override. Attachments: `attachment-access.test.ts` (public/private/DM/deactivation matrix), `attachments.spec.ts` browser boundary, `attachments.test.ts` (pending/unknown/deleted/foreign generic not-found). Mentions: `mentions-view.test.ts` filters inaccessible Conversations/Tombstones before paging; resolution requires active Member + Conversation access (`mentions.test.ts`, `mentions.spec.ts`). Emails stay private to self/Admins in picks, Messages, Mentions, and events (`auth.test.ts`, `member-administration.test.ts`, `mentions-view.test.ts`, `reactions.test.ts`, `attachments.test.ts`). Ticket 19: release-smoke journey private-Channel non-member isolation + unresolved non-member `@handle` stays plain; production smoke cross-feature check private-Channel 404/directory hiding through Caddy. |
| **Unread and Mention behavior** | Derived unread excluding own Messages/Tombstones: `read-state.test.ts`, `read-state.spec.ts`; Thread participation and participant-only unread Replies: `thread-read-state.test.ts`, `read-state.spec.ts`; join/add/DM initialization: `read-state.test.ts`; monotonic/capped reads and no-ops: `read-state.test.ts`; mention counts, mention-based participation, edit/delete/Tombstone reconciliation, combined Conversation+Thread reads, multi-tab delivery: `mention-participation.test.ts`, `mentions-realtime.test.ts`, `mentions.spec.ts`; Mentions view read/unread, paging, markdown/chips, live updates, deep links: `mentions-view.test.ts`, `mentions.spec.ts`; Ticket 19: release-smoke journey mentions + unread badges + Mentions view read/unread + Thread unread indicator + deep-link clearing; production smoke Mention/read-state through Caddy; backup drill restored mention/unread state. |
| **Reconnect after edits/deletes/Reactions/reads/Mentions** | Messages: `realtime.spec.ts` forced drop. Edits/deletes/Tombstones: `edits-and-deletes.spec.ts` forced reconnect. Reactions: `reactions.spec.ts` forced reconnect (root + Thread panel). Threads/DMs: `threads.spec.ts` forced reconnect (missed DM Reply). Mentions: `mentions.spec.ts` forced reconnect + fresh Thread deep link; `mentions.test.ts`/`mentions-realtime.test.ts`/`read-state-realtime.test.ts` reconnect/persistence at the API/WS boundary. Ticket 19: `release-smoke.spec.ts` test 3 adds a browser forced-offline reconnect that reconciles another session's read, an edit, a delete, a Reaction, a root Mention, and a Reply Mention with unread/Mention/Thread-root indicators. |
| **Deep links** | Channel `?thread=` from Mentions and fresh load: `mentions.spec.ts`; pure path/query helpers: `threads.test.ts`; Ticket 19: `/dm/:conversationId?thread=` and `/?thread=` fresh load, closing clears the query, reload durability, Back/Forward, and URL sync for normal Thread open/close (`release-smoke.spec.ts` tests 1 and 2). |
| **Attachment access** | Public/private/DM/deactivation matrix and generic not-found: `attachment-access.test.ts`; protocol, headers, inline vs download, 25 MB/10-file limits, pending expiry/cleanup, Tombstone removal, log hygiene: `attachments.test.ts`, `attachment-messages.test.ts`; browser upload/preview/download/limits/Tombstone/non-member boundary: `attachments.spec.ts`; Ticket 19: release-smoke journey image/file upload + downloads with exact bytes/filenames and private-Channel non-member isolation; production smoke PNG/HTML Attachment streaming through Caddy and post-restart persistence; backup drill restores Attachment bytes. |

### Out-of-scope audit

The final router/UI/API surface was checked against the approved deferred list: no full-text search
(Member picker and Mention autocomplete search are member selection only), email/push or
notification delivery, presence/typing/custom status, read receipts, mark-unread, Thread
follow/inbox, huddles/calls/screen share, bots/apps/workflows/slash commands/webhooks, external
guests/federation, native clients/offline storage/service workers, multi-Workspace tenancy or
account switching, self-signup, Channel rename/archive/delete/topics/owners, group/self DMs or
DM hide/close, pinned Messages/bookmarks/forwarding/scheduling/drafts/translation/WYSIWYG,
`@channel`/`@here`/group mentions, avatar uploads/rich profiles/browsable member directory/themes/
localization, Message retention/export/import/hard deletion, Admin audit logs/break-glass/private
override, public APIs/webhooks/SDKs, or built-in offsite/remote backups exist in V1. The approved
deferred list remains out of V1; ticket 19 added no product capability beyond the deep-link URL
sync fix, the release journey, and verification coverage.

## Review follow-up fixes (post-V1 code review)

A final two-axis code review (Standards and Spec) of the V1 integration branch accepted a bounded
follow-up pass. All six review items are included in the final V1 integration release
(code, tests, and script assertions in `11adb47`; documentation in `5c442d4` and the final
docs-only pointer commit; merged at `4a45fa1`) and covered by the verification above; broader
refactors and renames were explicitly accepted or deferred and are listed at the end of this
section. Item 7 records a dev-stack defect found while manually exercising the documented
Docker/Vite setup after release.

1. **Invite acceptance closes the rotated-out session's WebSocket (revocation gap).**
   `completeInviteAccept` in `src/worker/domain/invites.ts` revoked a presented session but did not
   report its id, and `Workspace.completeInviteAccept` did not close that session's sockets, unlike
   sign-in rotation and logout/password paths. The transaction result now exposes
   `revokedSessionId` (null when the presented cookie matches no active session) and
   `Workspace.completeInviteAccept` calls the existing `closeSocketsForSession` helper, so sockets
   receive the established `session.revoked` notice and close with `4001 session_revoked`.
   `test/integration/realtime.test.ts` adds "closes the rotated-out session's socket when accepting
   an invite from a signed-in browser": a signed-in Member's open socket closes and cannot
   reconnect after accepting an invite with that cookie, the new invitee session and HTTP/WS access
   work, the invite is consumed and the User created, and a stale presented cookie revokes and
   closes nothing (unrelated sockets keep receiving events). README and deployment docs now
   describe this rotation/socket behavior.
2. **`/api/health` includes the R2 storage binding.** The spec's health contract names storage
   bindings, while the endpoint previously checked only Worker/DO/SQLite. `Workspace.health()` now
   probes the local R2 `FILES` binding with a minimal non-mutating `head` of the never-created
   `_health/probe` sentinel key (no writes, lists, or deletes; cheap enough for Caddy's active
   checks), and `/api/health` reports `worker`, `workspace`, `storage`, and `files`. The deployment
   is healthy only when all four are `ok`; any failure returns structured `503`
   `{ "status": "error", "checks": ... }` with the failing check marked `error` and no sensitive
   details, and an R2 probe failure logs only a safe `health check failed` event with check label
   `files`. Updated consistently: `src/worker/routes/health.ts`, `WorkspaceHealth`/`health()`,
   `test/integration/health-and-spa.test.ts` (exact key/shape assertions and R2 description),
   `scripts/check-dev-stack.mjs`, `scripts/smoke-production.mjs`,
   `scripts/test-backup-restore.mjs`, README health/API/storage sections, and
   `docs/deployment.md` health/verification examples. The release pass verified Caddy active
   health checks (5000ms spacing), production smoke health, and post-restore health with
   `files: "ok"`.
3. **Reachable "any Unicode emoji" in the Reactions UI.** The API accepted any valid Unicode emoji,
   but the picker only offered its fixed 55-emoji grid. `EmojiPicker` now includes a labelled
   `Enter any emoji` text input with an `Add` button (Enter also submits), validated with a new
   shared `validateReactionEmojiEntry` helper that trims surrounding whitespace for entry
   convenience and then applies the existing `validateReactionEmoji` rule; invalid input shows a
   clear inline alert (`aria-invalid`/`aria-describedby`) and adds nothing, and valid input calls
   the existing `onSelect` path so add/remove/toggle semantics, permissions, and disabled states
   are unchanged. The grid and its focus/Escape/outside-click/mobile behavior remain; there are no
   custom emoji, images, shortcodes, external requests, or new dependencies. Covered by unit tests
   in `test/unit/reactions.test.ts` (trim, emoji-sequence preservation, blank/text/multiple-emoji
   rejection) and a new Chromium test in `test/browser/reactions.spec.ts` (invalid entry and error
   clearing, Enter and `Add` submission, whitespace trim, non-grid emoji chip/count/who-reacted
   across contexts, toggle-off, Escape focus return, and mobile layout). README Reactions,
   `src/shared/reactions.ts`, and deployment docs describe grid plus arbitrary Unicode entry.
4. **Session rolling contract reconciled with the tested behavior.** Server-side `last_used_at` and
   `expires_at` roll 30 days forward on every authenticated request (including `/ws` upgrades), but
   the session cookie is re-issued only by setup completion, sign-in, invite acceptance, password
   change, and `GET`/`PATCH /api/auth/me`; the SPA calls `GET /api/auth/me` on load and on realtime
   reconnect, and logout clears the cookie. README §Security parameters and
   `docs/deployment.md` §Sign-in, sessions, and profile now state this exact contract instead of
   claiming every authenticated response re-issues the cookie. No cookie-reissuing middleware was
   added and session security is unchanged.
5. **ADR-0005 storage-containment addendum.** ADR-0005 claimed all storage access stayed behind one
   module; streaming R2 `put`/`get` live in `src/worker/routes/attachments.ts` and R2 `delete` (and
   the health `head` probe) in `src/worker/workspace.ts`, with policy/keys/metadata/expiry/cleanup
   in the attachments modules. Rather than a risky streaming refactor, ADR-0005 now carries an
   explicit addendum listing the two R2 transport seams, where each policy concern lives, and the
   containment boundary for a future store swap; README's Attachments/Operations section points to
   it.
6. **Release notes, docs, and backup-drill summary consistency.** These notes now point at the
   final V1 integration release plus review fixes rather than only the ticket-19
   branch/tree, record the updated counts/timings and the six fixes, reconcile the schema-version
   wording for `/api/health`, and document the accepted test-seam exceptions and remaining
   limitations below. `scripts/test-backup-restore.mjs` now derives the retention summary's pruned
   count from `EXPECTED_PRUNED` (6, previously hard-coded as "5 pruned") and retained count from the
   expected kept lists.
7. **Dev-stack Vite proxy collision (post-release manual-run finding).** `vite.config.ts` used
   prefix proxy keys `/api` and `/ws`. In the Vite dev server (not the production bundle), a
   source import of `src/web/api.ts` resolves to the URL `/api.ts`, which the `/api` prefix proxy
   forwarded to workerd as an API request; workerd returned JSON `404` for `/api.ts` and the
   browser rendered a blank setup page, even though the built app, integration tests, and
   production smoke were unaffected. The proxy keys are now anchored regexes
   (`^/api(?:/|$)` and `^/ws(?:/|$)`) so only `/api`, `/api/*`, `/ws`, and `/ws/*` are proxied,
   while Vite serves its own modules. `scripts/check-dev-stack.mjs` now also asserts that
   `/api.ts` and `/App.tsx` are served by Vite as JavaScript rather than proxied, and the README
   dev-check description was updated. Verified with `pnpm typecheck`, `pnpm build`, `pnpm test`
   (60 files / 769 tests), `pnpm dev:check` (all five dev checks), and a Chromium navigation to
   `http://localhost:5173/setup` showing the first-run setup form with no console errors.
8. **Dev-stack idle DO eviction rotated the first-run setup token (post-release manual-run
   finding).** While the setup form was open, workerd could evict the idle Workspace DO instance;
   when the next `/api/setup` or setup-page request woke it, the DO constructor's startup hook
   regenerated and logged a new setup token, so the token pasted from the previous log line was
   rejected and a fresh token appeared. Production keeps the DO warm through Caddy's active
   `/api/health` probe every 5 seconds, but the dev stack had no equivalent. The dev `workerd`
   service now has a Docker healthcheck that probes `/api/health` every 5 seconds (using the Node
   runtime present in the dev image), matching production keepalive behavior; README explains the
   setup-token stability rule. Verified with `docker compose -f compose.dev.yaml up -d
   --force-recreate workerd`: container reports `healthy`, the setup token stayed unchanged across
   a 25-second idle period plus setup-page request, and `pnpm dev:check` still passes all five
   checks. Production Caddy keepalive behavior and the restart-rotation contract are unchanged.

### Accepted as-is / deferred follow-ups

The review also raised lower-signal consistency items; these remain deliberately out of scope for
the bounded fix pass and are acknowledged rather than silently dropped:

- **Glossary and copy consistency:** some UI/test terminology still mixes "Direct messages" vs DM,
  "Invitation" vs Invite, or "Account", and some tests use legacy `room` variable strings. Renaming
  throughout was not attempted; the domain glossary remains the source of truth for new work.
- **Test structure:** in-memory `node:sqlite` migration/backfill tests and small failure-path
  `page.route`/`routeWebSocket` mocks are retained, and some ordering assertions in realtime tests
  still use fixed sleeps. These are documented as test-seam exceptions above; the running-app
  black-box harness remains the primary seam.
- **Internal duplication:** realtime fanout helpers, composer logic, timestamp formatting helpers,
  `ops.mjs`, and repeated send-result switches remain as-is; no broad refactor was attempted.
- **Development image dependencies:** dev `node_modules` are baked into the development image, so
  dependency changes require a rebuild rather than a volume mount; the dev Compose layout is
  unchanged.
- **Upload sizing:** chunked/unknown-length uploads remain rejected (`Content-Length` required), and
  Attachment size/count limits, `reaction.updated` payload shape, additive `session.revoked`/close
  codes, and the extra admin/attachment rate-limit/TTL configuration knobs remain as documented in
  V1.

## Beta release readiness

Layered on top of V1 + V1.1 hardening on `integration/beta-release-readiness`, the beta-readiness
release updates the product UX, ships uploaded User Avatars with live Workspace-wide identity
projection, consolidates internal Worker/DO/Web boundaries, and unifies operational scripts:

- **Slack-inspired UI overhaul:** refined Workspace shell, sidebar density and navigation
  hierarchy, conversation timeline rhythm, message hover actions, Thread panel layout, and
  consistent visual polish across Channels, DMs, Mentions, and Admin screens.
- **Redesigned tabbed profile modal with interactive square Avatar cropper:** split into focused
  Profile and Security tabs inside `ProfileDialog`, adding an interactive square canvas cropper
  (zoom/pan controls, client-side preflight validation, and raster export) for uploading or
  removing a User's Avatar alongside Display name and password management.
- **Uploaded User Avatars (migrations 13–14):** static raster PNG, JPEG, and WebP Avatars up to
  5 MiB (`PUT /api/auth/me/avatar`, `DELETE /api/auth/me/avatar`, `GET /api/avatars/:avatarId`)
  validated by magic bytes rather than HTTP headers, stored in the existing local R2 `FILES`
  binding behind `src/worker/storage/attachments.ts`, and delivered exclusively to authenticated
  active Members with `Cache-Control: private, max-age=31536000, immutable`, `nosniff`, and a
  sandboxing CSP. Migration **13** (`user_avatars`) adds consistent nullable `users.avatar_*`
  columns and the `avatar_cleanup` queue; migration **14** (`pending_avatars`) adds pre-write
  upload reservations swept into `avatar_cleanup` on TTL expiry (`AVATAR_PENDING_TTL_SECONDS`,
  default 900s) alongside per-Member upload throttling (`AVATAR_UPLOAD_RATE_LIMIT_MAX`, default 60;
  `AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS`, default 900) so interrupted uploads cannot leak
  permanent R2 orphans. `LATEST_SCHEMA_VERSION` is now **14**.
- **`user.updated` live identity projection:** Display name and Avatar changes broadcast a strict
  email-free `user.updated` realtime event (`{ id, handle, displayName, avatar }`) to all active
  Workspace sockets. The presentation-free `createUserIdentityStore` projects live identity updates
  across timelines, Threads, sidebar DMs, Mentions, Reactions, and Admin tables without extra HTTP
  fetches, syncs multi-tab self edits, and clears stale pre-disconnect teammate entries on
  reconnect while preserving the signed-in User's current identity.
- **Declarative Worker HTTP router:** `src/worker/router.ts` and cohesive domain route modules
  (`src/worker/routes/*.ts`) replace manual path/method branching with typed route definitions,
  central Origin/method/auth gates, and uniform JSON error handling.
- **Unified Workspace DO transaction-and-effect runner:** `src/worker/do-effects.ts` executes
  SQLite transactions and dispatches post-commit side effects (realtime fanout, socket revocation,
  and maintenance/alarm scheduling) through one consistent commit boundary, keeping all R2 and
  WebSocket I/O outside SQLite transactions.
- **Decoupled Web sync engine:** presentation-free Conversation, Thread, and Sidebar sync stores
  (`src/web/conversation-sync.ts`, `src/web/sidebar-sync.ts`, `src/web/transport.ts`) coordinate
  loading, cursor pagination, optimistic sends/retries, realtime reconciliation, sequence-gap
  resync, reconnect recovery, and Read-position sync with zero React or DOM coupling.
- **Unified operational `StackClient` and `pnpm seed:dev`:** `scripts/lib/stack-client.mjs`
  unifies operational HTTP/cookie/Avatar/Attachment flows across `scripts/smoke-production.mjs`,
  `scripts/test-backup-restore.mjs` (which now verifies Avatar metadata and local R2 bytes across
  backup, restore, and rollback), and the new idempotent local development seeder `pnpm seed:dev`
  (`scripts/seed-dev.mjs`).

## v0.1.0-beta.2 — Security hardening (Migration 15)

Tagged at `v0.1.0-beta.2` (`dd9966f`), this security-hardening milestone deepens abuse controls,
session/WebSocket discipline, HTTP security policy, local-R2 admission, and snapshot restore safety
without changing external deployment topology:

- **Migration 15 (`abuse_control_and_reaction_cap`):** adds an indexed `rate_limit_buckets.expires_at`
  column so the DO maintenance alarm prunes expired windows in bounded batches, and adds the
  storage-layer `message_reactions_distinct_emoji_limit` trigger capping each Message at **50
  distinct Reaction emoji** (additional Members reacting with an existing emoji remain allowed;
  exceeding 50 returns `422 reaction_limit_reached`).
- **IPv6 `/64` canonicalization, dual-IP sign-in isolation & Admin throttling:** `canonicalizeClientIp`
  normalizes IPv4-mapped IPv6 addresses to IPv4 and canonicalizes native IPv6 addresses to their
  expanded `/64` prefix (`<h1:h2:h3:h4>::/64`). Sign-in partitions across three buckets: targeted
  per-`(client IP, email)` (`SIGN_IN_RATE_LIMIT_*`, `10 / 900s`, cleared only on matching success so
  attackers on another IP cannot lock out a legitimate User), per-IP (`SIGN_IN_IP_RATE_LIMIT_*`,
  `50 / 900s`, never cleared on success), and a high-threshold global per-email emergency circuit
  breaker (`SIGN_IN_EMAIL_GLOBAL_RATE_LIMIT_*`, `100 / 900s`, never cleared on success). Admin
  mutation policies (`adminInvite`, `adminMember`, `adminWorkspace`) and `channelCreate` enforce
  `resetOnSuccess: false`.
- **Per-Member mutation throttles:** authoritative `RATE_LIMIT_POLICIES` adds per-Member limits for
  Message/Reply sends (`MESSAGE_SEND_RATE_LIMIT_*`, `120 / 60s`), Message edits
  (`MESSAGE_EDIT_RATE_LIMIT_*`, `60 / 60s`), Reaction toggles (`REACTION_TOGGLE_RATE_LIMIT_*`,
  `120 / 60s`), Display name updates (`PROFILE_UPDATE_RATE_LIMIT_*`, `20 / 900s`), and `/ws`
  upgrades (`REALTIME_UPGRADE_RATE_LIMIT_*` per User and `REALTIME_UPGRADE_IP_RATE_LIMIT_*` per IP,
  both `60 / 60s`).
- **Pre-body Avatar admission & unified Workspace local-R2 quota:** `src/worker/domain/local-r2.ts`
  unifies Attachment and Avatar storage admission under one Workspace-wide local-R2 byte quota
  (`ATTACHMENT_WORKSPACE_MAX_BYTES`, default 5 GiB). Avatar uploads reserve a pending slot before
  reading request bodies, bounded by `AVATAR_PENDING_MAX_COUNT` (default 2) and
  `AVATAR_PENDING_TTL_SECONDS` (default 900s), with bounded maintenance cleanup batches.
- **Interval-rolled sessions & single-pass `/ws` upgrade:** active sessions roll `last_used_at` and
  `expires_at` forward at most once per hour (`SESSION_ROLL_INTERVAL_MS = 3600000`) instead of
  writing SQLite on every authenticated read; `/ws` upgrades authenticate, check IP/User upgrade
  rate limits, and enforce `MAX_WEBSOCKETS_PER_USER` in a single Workspace DO pass.
- **Centralized HTTP security policy & tight CSP:** `src/worker/http-security.ts` centralizes
  baseline headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy`) matching `docker/Caddyfile`, narrows the SPA
  `Content-Security-Policy` to `connect-src 'self' <ws(s)://APP_URL>` and `img-src 'self' blob:`,
  applies `Content-Security-Policy: default-src 'none'; sandbox` to static SVGs as well as
  Attachment and Avatar downloads, and emits `Cache-Control: public, max-age=31536000, immutable`
  strictly on HTTP `200` static asset responses.
- **Uniform DO access & WebSocket `1008` frame discipline:** Conversation access helpers
  (`src/worker/domain/conversation-access.ts`) enforce uniform ADR-0003 opacity and deactivated-DM
  posting denials (`409 member_not_active`), and `/ws` immediately closes any socket that sends an
  unsolicited client frame with WebSocket close code `1008` (`policy_violation`).
- **Snapshot restore canonical paths, `projectName` validation & Compose allowlist:**
  `scripts/lib/backup.mjs` and `scripts/lib/compose.mjs` verify allowlisted config names against
  exact canonical repository paths, validate Compose `projectName` grammar, enforce non-setuid file
  modes, and parse/validate `compose.yaml` and rendered Compose JSON against a strict two-container
  (`caddy`, `workerd`) structural allowlist in memory before writing to disk.

## v0.2 — Daily-driver features & beta release polish (Migration 16)

Layered on `v0.1.0-beta.2`, `v0.2` closes the four everyday confab gaps while preserving the
single-node `workerd` + singleton Workspace DO + local R2 architecture (ADRs `0001`–`0007`):

- **Migration 16 (`v02_search_topics_pins_notifications`):** single additive, idempotent upgrade
  adding the `message_search_fts` FTS5 virtual table (`unicode61` tokenizer, backfilled from live
  Messages and ordered attached filenames), `messages_created_id_idx`, nullable `channels.topic`
  (1–250 Unicode code points; replaces `channels_immutable` so only `topic` is mutable),
  `conversation_pins` (live-Message, Conversation-match, 25-Pin cap, and immutability triggers),
  and `conversation_notification_preferences` (`all`/`mentions`/`muted`, zero backfill rows).
  `LATEST_SCHEMA_VERSION` is now **16** (next free migration: **17**).
- **In-DO FTS5 Search & `/search` view (ADR-0006):** `GET /api/search` indexes live Message bodies,
  Reply bodies, and Attachment filenames atomically on Message create/edit/Tombstone, supports
  `in:#slug`, `from:@handle`, and `has:attachment` filters (including filter-only queries), quoted
  `"exact phrases"` and safe FTS5 escaping, newest-first `(createdAt, messageId)` cursor pagination
  (default 25, max 50), plain-text highlight ranges (rendered via React text nodes, never raw HTML),
  per-Member rate limiting (`SEARCH_RATE_LIMIT_*`, `60 / 60s`), and strict SQL-level ADR-0003
  privacy filtering returning zero results for inaccessible Channels/Handles. Accessible via `/search`,
  top-bar button (`Cmd/Ctrl+Shift+F`), and Quick Switcher.
- **Anchored Message windowing & jump-to-message:** `GET /api/conversations/:conversationId/messages`
  adds mutually exclusive `around=<seq>` and `after=<seq>` cursors alongside `before=<seq>`,
  returning `hasOlder`, `hasNewer`, `nextBeforeCursor`, `nextAfterCursor`, and `latestSequence`
  (keeping `nextCursor` for backward compatibility). Clicking any Search result, Pin, or Mention
  navigates via `?message=<rootSeq>&thread=<rootId>&reply=<replyId>` into an anchored timeline
  window with brief highlight, bidirectional paging, suppressed tail-jumping while anchored, and a
  "Jump to latest" pill.
- **Notification preferences, Conversation muting & browser alerts:** `PUT /api/conversations/:conversationId/notifications`
  persists per-`(Membership, Conversation)` Notification preferences (`all`, `mentions`, `muted`;
  defaulting to `all` for DMs and `mentions` for Channels), surfaced on `ConversationSummary` and
  synced live across tabs via targeted `notification-preference.updated` events. Muted Conversations
  appear dimmed in the sidebar and suppress desktop notifications, sound chimes, tab-title/favicon
  unread indicators, and regular unread badges (retaining only a subtle silent `@` badge for direct
  Mentions). Per-device desktop notification and synthesized Web Audio chime toggles live in
  `ProfileDialog` (zero external audio files, preserving strict CSP), with quick per-Conversation
  pickers in Conversation headers and click-to-focus/navigate on desktop alerts.
- **Ephemeral online Presence (ADR-0007):** derived strictly from hibernatable Workspace DO
  WebSocket `user:<id>` tags with zero SQLite tables, zero writes, and zero timers, keeping `/ws`
  strictly server-push (`1008` close on client frames). Pushes `presence.snapshot` on connect and
  synchronous `presence.updated` (`online`/`offline`) on `0 → 1` and `1 → 0` socket transitions
  (including logout and Deactivation), rendered as a green online dot on `UserAvatar` for active
  Members.
- **Channel topics & Conversation Pins:** `PATCH /api/channels/:channelId/topic` updates or clears
  a Channel topic (1–250 code points; Admin-only on `#general`, any active Channel member on other
  Channels; rate-limited via `CHANNEL_TOPIC_RATE_LIMIT_*`, `20 / 900s`), broadcast via
  `conversation.updated`. `GET/POST/DELETE /api/conversations/:conversationId/pins` manages up to 25
  live pinned Messages (roots or Replies) per Conversation (`422 pin_limit_reached`, `409 message_deleted`,
  `409 member_not_active` on deactivated DMs, rate-limited via `PIN_TOGGLE_RATE_LIMIT_*`, `60 / 60s`),
  auto-unpins on Tombstone, broadcasts `pin.updated`, and displays in a docked `ConversationPinsPanel`
  with click-to-jump navigation.
- **Composer media QoL & image Lightbox:** clipboard image paste (`Ctrl/Cmd+V`, deterministic
  `pasted-image-YYYYMMDD-HHMMSS.<ext>` naming) and drag-and-drop Attachment uploads across Channel,
  DM, and Thread Reply composers reusing the existing 25 MB / 10-file Attachment pipeline, plus a
  keyboard-accessible `ImageLightbox` modal (`Esc`, `ArrowLeft`/`ArrowRight`, metadata caption, and
  authenticated Download link).
- **Operational `StackClient`, smoke & backup/restore coverage:** `scripts/lib/stack-client.mjs`
  adds typed helpers for Search (`searchMessages`), Channel topics (`updateChannelTopic`), Pins
  (`listPins`, `pinMessage`, `unpinMessage`), and Notification preferences
  (`setNotificationPreference`). Both `scripts/smoke-production.mjs` and
  `scripts/test-backup-restore.mjs` verify Search (body, Attachment filename, Tombstone exclusion),
  Channel topics, Pins, and Notification preferences across restarts, quiesced backups, restores,
  and rollbacks.

## Known limitations and interpretations

- **Mention autocomplete:** the composer uses an inline accessible listbox over the active,
  Conversation-scoped Member directory (same data/rules as the reusable `MemberPicker`), not a
  modal picker. The inline edit form stays a plain-text Markdown source editor without autocomplete.
- **`session.revoked` is additive:** the spec's event list did not name a revocation notice;
  V1 emits a best-effort `session.revoked` notice before closing revoked sockets (`4001`/`4002`).
  It rides the same authenticated WebSocket and never replaces HTTP/session checks; the client
  treats unknown event types as no-ops and re-checks auth on reconnect.
- **Additive events, close codes, and configuration knobs:** the additive `session.revoked` event
  and `4001`/`4002` close codes, plus deployment-configurable per-Admin invite/member/Workspace
  throttles and Attachment pending-TTL/cleanup-sweep settings, are intentional V1 additions beyond
  the spec's minimum named controls. They are ordinary deployment configuration (not test
  bypasses), are documented in README/deployment, and do not change the HTTP/WebSocket contract for
  clients that ignore unknown events or extra env bindings.
- **Upload `Content-Length`:** `POST /api/attachments` streams raw bytes and requires
  `Content-Length` so the 25 MB cap is enforced before reading and while streaming. Bound chunks or
  unknown-length uploads are rejected with `400 invalid_upload` (documented in README/deployment);
  the browser composer always sends a length.
- **Backup/restore host requirement:** `scripts/backup.mjs` and `scripts/restore.mjs` are plain
  Node.js ESM using `node:*` built-ins plus host `docker`/`docker compose`; they require Node.js
  26 LTS and Docker access and do not need `pnpm install`. Restoration requires the same pinned
  workerd image, Worker name, and state layout (UID/GID `65532:65532` ownership on `/data`).
- **Backup maintenance window:** backups briefly stop workerd (observed ~0.5–0.6s in the drill and
  smoke for a small data directory; the final drill also saw one 5.3s outlier, and the window grows
  with `/data` size) while `/data` is copied; Caddy returns
  `503` during the window and WebSockets reconnect. There is no hot copy, filesystem snapshot, or
  built-in offsite copy.
- **Retention shape:** default retention is 7 nightly + 4 weekly snapshots with Sunday promotion;
  a Sunday backup is both that night's nightly and the week's weekly, so a normal retained set has
  7 nightly + 3–4 weekly directories (the drill's 5-Sunday window ends with 7 + 4 = 11).
- **Browser coverage:** Chromium-only Playwright smoke/journey specs using accessible roles,
  labels, and stable `data-testid` attributes; no pixel-level visual assertions, no cross-browser
  parity, and no formal accessibility certification. The production smoke is HTTP/Caddy/API-level;
  DOM rendering/Markdown safety is covered by Chromium specs.
- **Test-seam exceptions / review notes:** the running-app black-box seam remains primary. Two
  narrow accepted exceptions are documented in README: migration SQL/backfill tests
  (`read-state-migration.test.ts`, `mention-participation-migration.test.ts`) run real migration
  SQL against synthetic in-memory `node:sqlite` datasets, and a small number of
  failure-path/fallback browser tests use Playwright `page.route`/`routeWebSocket` interception.
  The Chromium suite is intentionally broader than a thin smoke (67 tests across 17 spec files).
  Some realtime tests still use fixed-sleep ordering waits; replacing them with observable
  completion signals remains a test-hygiene follow-up.
- **Development container dependencies:** `node_modules` are baked into the development image
  (`docker/dev.Dockerfile`) rather than mounted as a volume; changing dependencies requires
  rebuilding the dev image. This is a deliberate simplicity choice and is unchanged by the review
  pass.
- **Mention records vs access:** Mentions resolve at write time for active Members with current
  Conversation access; if a Member is later removed or deactivated, existing Message rows retain
  their structured Mention/chip for authorized viewers, while the Mentions view and unread/mention
  counts re-check current access. Editing a Message re-resolves Mentions against current access.
  Self-mentions are allowed; reserved `@channel`/`@here`/`@everyone` never resolve.
- **Thread read semantics:** a Thread root or Reply Mention makes the mentioned Member a
  participant positioned immediately before the mentioning Message, so that Message and later
  Replies are unread while earlier Replies are not. Root Mentions clear when the Conversation is
  read; Reply Mentions clear when the Thread (or Conversation+Thread) is read. Thread unread never
  inflates Conversation unread.
- **Deep-link semantics:** Conversation URLs support `?thread=<rootMessageId>` (V1) plus `v0.2`
  jump-to-message parameters `?message=<rootSeq>` and `?reply=<replyId>`. Malformed/empty values
  fall back cleanly to the Conversation, and an unknown/inaccessible root shows the
  Thread-unavailable state. Opening a Thread pushes a history entry; closing replaces it without
  the query.
- **Rate limits and password KDF:** sign-in (per-`(IP, email)`, per-IP, and global per-email),
  setup, invite/reset, password-change, Admin mutation, Channel creation/topic, Message send/edit,
  Reaction toggle, Pin toggle, Search, Profile update, Attachment/Avatar upload, and `/ws` upgrade
  limits are deployment configuration (defaults in `README.md` and `env/production.env.example`);
  passwords are PBKDF2-HMAC-SHA-256 via Web Crypto, 600,000 iterations, with salted hashes. No MFA,
  SSO, or account recovery email.
- **Restore vs migration testing:** the operational drill restores same-version data including
  migrations 9–16 (Reactions, read positions, Mentions, Thread participation, User Avatars, FTS5
  Search, Channel topics, Pins, and Notification preferences); schema upgrade/backfill behavior is
  covered by in-memory migration unit tests (`test/unit/migrations.test.ts`,
  `read-state-migration.test.ts`, `mention-participation-migration.test.ts`) and running-app schema
  assertions, not by restoring an older snapshot into a newer binary.
- **Current `v0.2` boundaries:** no typing indicators, custom user status/away/DND modes, link
  previews/URL unfurling, custom emoji, personal saved bookmarks, VAPID/Web Push Service Workers,
  email digests, rich profiles, message retention, or Admin audit log; DMs cannot be
  hidden/left/closed; Channels cannot be renamed/archived/deleted; no standalone Threads inbox or
  mark-unread. Exact visual design and component library remain implementation choices; workerd
  `--experimental` remains a pinned-version risk.

## Approved deferred / out-of-scope list

> Note: several items originally deferred from V1 shipped in Beta readiness (`v0.1.0-beta.1`) and
> `v0.2` — specifically uploaded User Avatars (migrations 13–14), in-DO FTS5 Search, per-Conversation
> Notification preferences with browser `Notification` API alerts and sound chimes, ephemeral online
> Presence, Channel topics, Conversation Pins, clipboard image paste / drag-and-drop uploads, and
> inline image Lightbox. The items below remain out of scope through `v0.2`.

**Product features remaining out of scope:** external search engines (Meilisearch, Typesense,
Elasticsearch — ADR-0006); mobile push notifications (VAPID/Web Push Service Workers), email
notifications/digests, and native desktop/mobile apps; typing indicators (ADR-0007), custom user
status strings/emoji, manual Appear-offline/Away or Do Not Disturb schedules, per-Message read
receipts, mark-unread, Thread follow/unfollow, and a standalone Threads inbox; huddles, audio/video
calls, screen sharing, and live media; bots, apps, workflows, slash commands, webhooks,
incoming/outgoing integrations, and automation; external guests, Slack Connect, federation,
multi-Workspace or multi-tenant deployments, account switching, and self-signup; offline-first
local storage, service workers, and background sync; Channel rename/archive/delete, Channel owners
or per-Channel roles, and private-Channel discovery; group DMs, self-DMs, and DM hiding/closing;
personal private bookmarks separate from Conversation Pins, forwarding, scheduling, drafts,
translation, rich-text WYSIWYG editing, raw HTML, embeds, link previews/URL unfurling, and custom
emoji; Channel-wide `@channel`, `@here`, or group mentions; Workspace icons, rich profiles, a
browsable member directory, custom themes/branding, and localization; Message retention/auto-expiry
policies, Workspace export/import, hard User deletion, self-serve account deletion, and Workspace
deletion; Admin audit logs, break-glass access, private-Channel or DM Admin override, per-Channel
moderation roles, and role hierarchy beyond Admin/Member.

**Delivery, operations, and infrastructure deferred from V1:** multi-node workerd clustering, high
availability, Kubernetes, zero-downtime deploys, Postgres, MinIO/S3/external object stores,
public/presigned R2 URLs, and CDNs; Cloudflare hosted Workers deployment, celld, OIDC/SSO, SMTP,
email verification, magic links, and external identity providers; in-container Docker healthchecks,
healthcheck sidecars, Prometheus/Grafana/OTLP/error-tracking stacks, built-in offsite backups,
filesystem snapshots, and hot backups; virus scanning, content moderation scanning, image
thumbnails or transcoding, and Attachment versioning; a public third-party API, webhooks/SDKs, API
versioning, exhaustive cross-browser E2E, and formal accessibility certification; a UI for
TLS/domain/ACME configuration (Caddy deployment configuration covers it).

## Upgrade, rollback, and support pointers

- Deployment, TLS, hardening, ingress, logging, health checks, and configuration:
  [docs/deployment.md](deployment.md).
- Backups (quiesced nightly script, systemd timer/cron, retention, offsite options), restore
  procedure, failed/partial restore recovery, upgrade steps, schema migrations, rollback, and the
  release verification checklist: [docs/deployment.md](deployment.md#backups),
  [Restore](deployment.md#restore), [Upgrade procedure](deployment.md#upgrade-procedure), and
  [Release verification checklist](deployment.md#release-verification-checklist).
- API contracts, security parameters, data model, runtime configuration, migrations, and test
  inventory: [README.md](../README.md).
- Support model: self-hosted single-node V1 with no built-in telemetry, external services, or
  managed support; diagnostics come from JSON application logs on workerd stdout, JSON Caddy
  access/runtime logs, `/api/health`, and `docker compose logs workerd caddy`.
