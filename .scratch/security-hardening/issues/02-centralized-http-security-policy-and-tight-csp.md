# 02: Centralized HTTP Security Policy & Tight CSP

**What to build:** Consolidate Worker HTTP security headers and Content-Security-Policy rules into one policy module applied uniformly across API JSON, SPA HTML, SVG static assets, Attachment and Avatar downloads, and 500 error fallbacks, tightening SPA WebSocket and image directives and aligning the Caddy production fallback CSP.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Baseline HTTP security headers include `Permissions-Policy` alongside `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`, emitted uniformly on every Worker response including static assets and 500 error fallbacks without manual duplication.
- [ ] SPA Content-Security-Policy derives its `connect-src` WebSocket origin strictly from the configured application URL (`'self'` plus the exact `ws://` or `wss://` Workspace origin), removing wildcard `ws:` / `wss:` schemes.
- [ ] SPA Content-Security-Policy restricts `img-src` to `'self' blob:` (removing unused `data:`).
- [ ] Static SVG assets served by the Worker carry a restrictive sandbox Content-Security-Policy so direct navigation cannot execute scripts in the application origin.
- [ ] Hashed static assets receive `Cache-Control: public, max-age=31536000, immutable` only on HTTP `200` responses; non-200 responses receive `Cache-Control: no-store`.
- [ ] Attachment and Avatar downloads continue carrying sandboxed CSP (`default-src 'none'; sandbox`) and baseline headers without weakening.
- [ ] The Caddy production ingress fallback CSP aligns with the tightened `connect-src` and `img-src` directives while preserving deferred `?` precedence so Worker sandbox headers are never overwritten.
- [ ] Pure router unit tests, live `workerd` integration tests (covering API JSON, SPA HTML, `/favicon.svg`, hashed assets, 4xx/5xx responses, Attachments, and Avatars), and a Caddy config assertion verify the unified policy.
