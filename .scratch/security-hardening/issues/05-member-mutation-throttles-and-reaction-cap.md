# 05: Member Mutation Throttles & Per-Message Reaction Cap

**What to build:** Wire per-Member abuse-control throttles onto Message sending, Reply sending, Message editing, Reaction toggling, and Display name updates, and enforce the 50-distinct-emoji per-Message Reaction cap at both the domain and SQLite layers so no Member can saturate the single Workspace Durable Object or bloat Message payloads.

**Blocked by:** 03 (Abuse-Control Core, Migration 15 & Sign-In/Admin Hardening)

**Status:** ready-for-agent

- [ ] Message creation (Channels and DMs), Thread Reply creation, Message editing, Reaction toggling, and Display name updates enforce their respective per-Member rate limits from the Abuse-Control module and return HTTP `429 rate_limited` with `Retry-After` when exceeded.
- [ ] Default per-Member limits remain generous for normal conversational usage while bounding single-Member write and realtime-fanout amplification.
- [ ] Adding a new distinct Reaction emoji to a Message that already has 50 distinct emoji fails with HTTP `422` and structured error code `reaction_limit_reached` (backed by Migration 15's SQLite trigger).
- [ ] Adding a Reaction with an emoji already present on that Message (by another Member) and removing an existing Reaction remain permitted even when the Message is at 50 distinct emoji.
- [ ] Live `workerd` integration tests and `node:sqlite` unit tests verify rate limiting across Message send, Reply send, Message edit, Reaction toggle, and Display name update, as well as the 50-distinct-emoji cap and shared-emoji allowance.
