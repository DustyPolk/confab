# 07: Release Docs Refresh & `v0.2` Operational Smoke / Backup-Restore Coverage

**What to build:** Bring all user-facing and operational documentation up to date through `v0.2` (covering Migration 15 security hardening and Migration 16 daily-driver features) and extend the shared operational stack client, production smoke script, and backup/restore drill to verify Search, Channel topics, Pins, and Notification preferences survive restarts and quiesced backups/restores.

**Blocked by:** 01 (Migration 16, FTS5 Full-Text Search & `/search` View), 02 (Anchored Message Windowing & Jump-to-Message), 03 (Ephemeral Online Presence), 05 (Notification Preferences, Conversation Muting & Browser Alerts), 06 (Channel Topics & Conversation Pins)

**Status:** done

- [x] Release notes, feature/API reference, and README accurately document Migration 15 (security hardening, IPv6 `/64`, dual-IP sign-in, Reaction cap, interval-rolled sessions, single-pass `/ws`, Compose allowlist) and Migration 16 (`v0.2` FTS5 Search, `around=`/`after=` pagination, Notification preferences, ephemeral Presence, Channel topics, Pins, composer paste/drop, Lightbox, and all new rate-limit env knobs).
- [x] The shared operational `StackClient` exposes typed helpers for Search (`searchMessages`), Channel topic updates (`updateChannelTopic`), Pins (`listPins`, `pinMessage`, `unpinMessage`), and Notification preferences (`setNotificationPreference`).
- [x] The production smoke script verifies Search (including Attachment filename + Tombstone exclusion), Channel topic persistence, Pin persistence, and Notification preference persistence before and after container restart.
- [x] The backup/restore verification script verifies Search results, Channel topics, Pins, and Notification preferences survive quiesced backup, restore, and rollback cleanly.
- [x] `node --check` passes on all operational scripts, `StackClient` unit tests pass, and live `workerd` integration tests verify all new `StackClient` flows across a real server restart.

## Comments

- Implemented on `ticket/v02-07` (`724fd25`), merged into `integration/v02-daily-driver` via `b272dd6`, and aligned Channel glossary identifiers in `scripts/test-backup-restore.mjs` in `432ecab`.
- Verified with `node --check`, 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
