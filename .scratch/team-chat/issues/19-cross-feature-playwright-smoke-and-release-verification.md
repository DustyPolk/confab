# 19: Cross-feature Playwright smoke and release verification

**What to build:** The complete user journey works in a real Chromium browser against the production-style built app, and the release passes all automated tests plus production-stack and backup/restore verification.

**Blocked by:** 02 — Self-hosted production stack and ingress; 13 — Attachments; 14 — Reactions; 17 — Mentions view, unread mentions, and mention-based Thread participation; 18 — Backups, restore, and upgrade operations

**Status:** ready-for-agent

- [ ] Chromium Playwright smoke covers first-run setup from the logged token, Admin invite creation, second-context invite acceptance, Channel join or creation, live Messages between two contexts, Thread and Reply, Reaction, mention/unread indicators and the Mentions view, Attachment upload and download, and a responsive viewport check.
- [ ] Browser tests use accessible roles or labels or stable test attributes, run against the built app served by workerd, and do not assert pixel-level visual design or cross-browser parity.
- [ ] The full unit, integration, operational backup/restore, and browser suites pass locally; release notes or a checklist record the pinned workerd/Caddy versions and any known deferred items.
- [ ] Production-like deployment verification covers health checks, ingress and WebSocket behavior, JSON logs, and the static SPA; a backup/restore drill is executed as part of the release pass.
- [ ] Any cross-feature integration gaps found, such as DM parity, privacy boundaries, or reconnect behavior after edits, are fixed within the affected behavior and covered by tests without adding out-of-scope features.
- [ ] No out-of-scope capabilities are introduced; release verification confirms the approved deferred list remains out of v1.
