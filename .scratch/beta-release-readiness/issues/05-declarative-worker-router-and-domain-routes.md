# 05: Declarative Worker HTTP router and cohesive domain route modules

**What to build:** Replace manual URL prefix-slicing cascades and scattered single-endpoint pass-through route files with one declarative, unit-testable parameterized Worker router and cohesive domain route modules, keeping every public HTTP endpoint, security header, and status code identical.

**Blocked by:** 01 (Live User identity projection and `user.updated` realtime broadcast), 02 (Unified local-R2 object store, Avatar rate limiting, and orphan-safe Avatar lifecycle)

**Status:** done

- [x] All HTTP API routes are declared in one parameterized route table supporting `:param` path segments, strict path-segment decoding, automatic `405` with accurate `Allow` headers, central non-safe-method `Origin` CSRF enforcement, and declarative auth (`public`, `member`, `admin`) gating.
- [x] `/ws` WebSocket upgrades, `/assets/*` immutable static assets (with 404 on missing assets), and SPA fallback routing preserve their exact existing semantics and security headers.
- [x] Tiny single-endpoint pass-through route files are consolidated into cohesive domain route modules (Auth & Profile/Avatars, Setup & Workspace/Members, Invites & Password Resets, Channels & Conversations & Read State & Mentions, Messages & Threads & Reactions, Attachments) with zero wire-contract changes.
- [x] Direct in-process Vitest unit tests exercise the declarative router, path-segment decoder, method allowlists, CSRF `Origin` checks, and streaming byte-capped body reader across malformed URLs, unknown routes/methods, and oversized chunked payloads.
- [x] All four TypeScript project checks and the full unit, integration, and Playwright test suites pass without regression.

## Comments

- Merged `ticket/beta-05` (`d2f65c8`) into `integration/beta-release-readiness` via `--no-ff` merge commit `f7c0731`.
- Code review fix commit `d5d604e` removed the single-caller `withAuth` middle man in `src/worker/http.ts` and aligned `GLOSSARY.md` naming in `src/worker/routes/messages.ts`.
