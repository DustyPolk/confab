# 07: Unify one-time token links and surface password-reset issuer to Admins

**What to build:** Merge the duplicated Invite and password-reset token lifecycles, fragment parsers/builders, token validators, and Web fragment-scrubbing inspection hooks into one deep one-time token link module; remove dead password-reset summary code; and expose the already-persisted `createdBy` Admin issuer on active password-reset summaries in the Member administration API and UI so peer Admins can detect unauthorized reset links.

**Blocked by:** 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s; 03: Deepen Web Message stream and consolidate SPA route registry; 04: Partition rate limiting, rotate sessions on password change, and prune lifecycle state

**Status:** done

- [x] One shared one-time token link module owns 7-day expiry arithmetic, status derivation (`used | revoked | expired | pending`), pending checks, URL fragment encoding/parsing, and token input validation for both Invites and password resets (deleting the mirrored per-flow modules).
- [x] One shared Web fragment-inspection hook owns initial fragment capture, immediate `history.replaceState` address-bar scrubbing, `hashchange` handling, `AbortController` cancellation, and 4-phase inspection state for both the Invite and password-reset pages.
- [x] `GET /api/admin/members` and `POST /api/admin/members/:userId/password-resets` include `createdBy` issuer metadata on active pending `PasswordResetSummary` payloads, and the Admin Members page displays who issued each active reset link.
- [x] Dead `PasswordResetRow` and `toPasswordResetSummary` code in the password-resets domain module is deleted.
- [x] Unit tests cover the unified one-time token lifecycle and fragment parsing; integration and Playwright browser tests verify Invite and password-reset flows, fragment scrubbing, and `createdBy` visibility in Admin member management.

## Comments

- Merged `ticket/07-one-time-token-links` (`d03c608`) into `integration/security-and-architecture-hardening` via `--no-ff` merge commit `de7e276215b2d3b1517b164a18752c4eea0b3781`.
- Verification on merged integration branch:
  - `npm run typecheck`: passed (`tsconfig.worker.json`, `tsconfig.web.json`, `tsconfig.json`, `tsconfig.browser.json`).
  - `npm run build`: passed (`dist/web` SPA and `dist/worker/index.js` Worker built cleanly).
  - `./node_modules/.bin/vitest run test/unit/one-time-token.test.ts test/integration/invites.test.ts test/integration/password-resets.test.ts test/integration/member-administration.test.ts`: passed (4/4 test files, 60/60 tests passed).
