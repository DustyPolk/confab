# 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s

**What to build:** Consolidate Worker HTTP request parsing, Origin enforcement, authentication guards, path decoding, and canonical error mapping into one deep HTTP module; reject oversized chunked JSON payloads while streaming before buffering; return byte-identical `404 message_not_found` responses for nonexistent and inaccessible private Channel/DM Messages and Reactions; and enforce strict baseline security headers (HSTS, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, and SPA `Content-Security-Policy` preserving Attachment `sandbox` CSP) across Caddy and Worker responses.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Streaming JSON body reading increments UTF-8 byte counts chunk-by-chunk over the request stream and cancels immediately with `413 payload_too_large` once `maxBytes` is exceeded—even when `Content-Length` is omitted (chunked transfer encoding), including on unauthenticated setup, sign-in, Invite, and password-reset endpoints.
- [x] All non-safe `/api/*` HTTP methods (`POST`, `PATCH`, `PUT`, `DELETE`) enforce allowed `Origin` checks centrally before route dispatch; per-route duplicate Origin calls are removed while `/ws` retains its Origin check.
- [x] Route guard boilerplate, session/Admin authentication checks, consistent URL segment decoding (including Admin Invite revocation), Workspace Durable Object lookup, and canonical domain-to-HTTP error responses are consolidated into one deep Worker HTTP module.
- [x] `PATCH /api/messages/:messageId`, `DELETE /api/messages/:messageId`, `POST /api/messages/:messageId/reactions`, and `DELETE /api/messages/:messageId/reactions/:emoji` return byte-identical `404 message_not_found` responses for nonexistent Message IDs and existing Message IDs in inaccessible private Channels or DMs (for both Members and non-member Admins).
- [x] Worker JSON, SPA HTML, and static-asset responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`; Caddy production ingress sets HSTS (over HTTPS), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, and a strict SPA `Content-Security-Policy` without weakening or duplicating `/api/attachments/*`'s `default-src 'none'; sandbox` header.
- [x] Integration tests prove chunked-body `413`, central Origin rejection, private Message/Reaction `404` opacity, and security headers across JSON, SPA, static assets, and Attachment downloads; all existing tests and typechecks pass.

## Comments

- Merged `ticket/01-http-request-seam` (`ba4b9c2`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `dcb248e271a4a4dc7122b691d2c607675d0aa6e7`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/integration/http-hardening.test.ts test/integration/edits-and-deletes.test.ts test/integration/reactions.test.ts test/integration/health-and-spa.test.ts`: passed (4/4 test files, 40/40 tests passed).
