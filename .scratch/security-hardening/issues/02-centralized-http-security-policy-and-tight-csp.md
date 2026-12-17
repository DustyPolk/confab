# 02: Centralized HTTP Security Policy & Tight CSP

**What to build:** Consolidate Worker HTTP security headers and Content-Security-Policy rules into one policy module applied uniformly across API JSON, SPA HTML, SVG static assets, Attachment and Avatar downloads, and 500 error fallbacks, tightening SPA WebSocket and image directives and aligning the Caddy production fallback CSP.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Baseline HTTP security headers include `Permissions-Policy` alongside `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`, emitted uniformly on every Worker response including static assets and 500 error fallbacks without manual duplication.
- [x] SPA Content-Security-Policy derives its `connect-src` WebSocket origin strictly from the configured application URL (`'self'` plus the exact `ws://` or `wss://` Workspace origin), removing wildcard `ws:` / `wss:` schemes.
- [x] SPA Content-Security-Policy restricts `img-src` to `'self' blob:` (removing unused `data:`).
- [x] Static SVG assets served by the Worker carry a restrictive sandbox Content-Security-Policy so direct navigation cannot execute scripts in the application origin.
- [x] Hashed static assets receive `Cache-Control: public, max-age=31536000, immutable` only on HTTP `200` responses; non-200 responses receive `Cache-Control: no-store`.
- [x] Attachment and Avatar downloads continue carrying sandboxed CSP (`default-src 'none'; sandbox`) and baseline headers without weakening.
- [x] The Caddy production ingress fallback CSP aligns with the tightened `connect-src` and `img-src` directives while preserving deferred `?` precedence so Worker sandbox headers are never overwritten.
- [x] Pure router unit tests, live `workerd` integration tests (covering API JSON, SPA HTML, `/favicon.svg`, hashed assets, 4xx/5xx responses, Attachments, and Avatars), and a Caddy config assertion verify the unified policy.

## Comments

- Implemented on `ticket/sec-02` (`21d7a05`) and merged into `integration/security-hardening` via `2b1f6fc`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 623/623 unit+harness tests, 290/290 integration tests, and 70/70 Playwright E2E tests.
