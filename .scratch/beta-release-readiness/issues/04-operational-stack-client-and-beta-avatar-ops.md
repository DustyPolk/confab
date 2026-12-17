# 04: Unified operational stack client and beta Avatar smoke + backup/restore verification

**What to build:** Consolidate the duplicated HTTP, cookie, and setup-token clients across production smoke, backup/restore verification, and dev seeding into one shared operational Workspace client module, and close the beta verification blind spot by proving uploaded User Avatars survive TLS/Caddy delivery, container restarts, nightly backups, restores, and failed-restore rollbacks.

**Blocked by:** 02 (Unified local-R2 object store, Avatar rate limiting, and orphan-safe Avatar lifecycle)

**Status:** ready-for-agent

- [ ] One shared operational Workspace client module owns cookie-jar handling, same-origin `Origin` CSRF headers, JSON/binary requests, setup-token log extraction, and high-level Workspace flows (setup, sign-in, Invite create/accept, Channels, Messages, Replies, Attachments, and Avatars).
- [ ] The production smoke script, backup/restore verification script, and dev workspace seed script all use this shared client module, deleting their three bespoke duplicated HTTP/cookie clients.
- [ ] Production smoke verification uploads a real User Avatar, fetches it through Caddy as an authenticated Member, asserts `200`, exact bytes, `Cache-Control: private, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; sandbox`, asserts `401` when unauthenticated, and verifies the Avatar persists across container restart.
- [ ] Backup/restore verification seeds an uploaded User Avatar alongside existing Message, Thread, Attachment, Reaction, Mention, and Read-position data, proving both SQLite Avatar metadata and local R2 Avatar bytes survive nightly quiesced backup, fresh restore, and failed-restore rollback.
- [ ] All existing operational unit tests, dev seed idempotency verification, production smoke, and backup/restore verification pass cleanly.
