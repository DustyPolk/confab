# 06: Unify Message ingestion, batched hydration, linear-time Markdown, and Attachment quotas

**What to build:** Protect the shared `/data` volume with per-Member Attachment upload throttling, per-Member pending upload count/byte caps, and a configurable Workspace total Attachment byte quota; consolidate local R2 transport operations into one Attachment storage module (updating the ADR-0005 Addendum); unify root Message, Reply, and first-DM Message ingestion and eliminate N+1 Attachment and Thread-summary SQL queries via batched lookups and one SQLite `IN`-batch helper; and bound inline Markdown/Mention scanning to linear time `O(N)`.

**Blocked by:** 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s; 04: Partition rate limiting, rotate sessions on password change, and prune lifecycle state

**Status:** done

- [x] `POST /api/attachments` enforces a per-Member upload rate limit (`429 rate_limited`), per-Member pending Attachment count and byte caps (default `20` files / `250 MB`), and a configurable Workspace total Attachment byte quota (default `5 GB`, enforced atomically in SQLite with immediate R2 cleanup if reservation fails so no orphaned objects remain).
- [x] All local R2 operations (`put`, `get`, `delete`, queued cleanup retry loop, and non-mutating `_health/probe` `head`) live inside one concrete Attachment storage module invoked by both the Attachment route and Workspace DO maintenance/health; the ADR-0005 Addendum is updated to reflect single-module containment.
- [x] Root Message, Reply, and first-DM Message creation share one internal atomic insertion implementation (eliminating duplicate idempotency/Attachment checks in DM send) and unified send validation.
- [x] Message hydration batches both Attachments and Thread summaries across pages (eliminating per-row N+1 SQL queries), and all 10 hand-rolled 50-param SQLite `IN`-clause loops use one shared internal batching helper.
- [x] Inline Markdown scanning avoids repeated `slice()` allocations and bounds unclosed-delimiter scans (`<!--`, `[`, `*`, `_`, `` ` ``, `~`) to `O(N)` worst-case time on 10,000-code-point inputs in both server-side Mention extraction and browser rendering.
- [x] Unit tests verify linear-time adversarial Markdown/Mention inputs and unchanged safe AST rendering; integration tests verify Attachment upload throttling, pending caps, Workspace byte quota (plus quota recovery on delete/expiry), and full Message/Reply/DM/Thread hydration behavior.

## Comments

- Merged `ticket/06-message-attachment-pipeline` (`8cad448`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `df8cecdba4a63caeb618fc07110ebb9ce1a1df5c`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/unit/markdown.test.ts test/unit/attachment-cleanup.test.ts test/unit/config.test.ts test/integration/attachments.test.ts test/integration/attachment-messages.test.ts test/integration/messages.test.ts test/integration/threads.test.ts test/integration/dms.test.ts`: passed (8/8 test files, 105/105 tests passed).
