# 03: Single-source HTTP contract, canonical harness guards, and Avatar test helpers

**What to build:** Eliminate all duplicated HTTP DTO shapes and shallow type aliases across the test suite so every test shares one authoritative contract and validates Avatars (including uploaded `imageUrl` and exact keys) consistently through canonical runtime guards, with reusable Avatar fixture helpers for integration and browser tests.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] The shallow integration type-alias mirror (68 pass-through aliases) and all 17 re-declared DTO interfaces across the test harness are deleted; integration tests and harness helpers import canonical DTO types directly from the shared contract module.
- [ ] Hand-rolled per-file response validators in the test harness are replaced by one compact contract-assertion module that delegates to the shared runtime guards (`isAvatar`, `isThreadSummary`, `isReactionSummaryList`, and sibling guards), enforcing exact keys, valid `imageUrl` paths, and email-free invariants across Messages, DMs, Mentions, Threads, Reactions, and Members.
- [ ] Reusable Avatar upload, download, removal, and deterministic minimal PNG/JPEG/WebP fixture helpers are available through the test harness and used by Avatar integration tests instead of local inline byte builders.
- [ ] All four TypeScript project checks, unit tests, integration tests, and Playwright tests pass cleanly with zero duplicated DTO declarations remaining.
