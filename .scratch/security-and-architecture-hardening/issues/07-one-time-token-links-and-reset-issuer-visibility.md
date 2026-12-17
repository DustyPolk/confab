# 07: Unify one-time token links and surface password-reset issuer to Admins

**What to build:** Merge the duplicated Invite and password-reset token lifecycles, fragment parsers/builders, token validators, and Web fragment-scrubbing inspection hooks into one deep one-time token link module; remove dead password-reset summary code; and expose the already-persisted `createdBy` Admin issuer on active password-reset summaries in the Member administration API and UI so peer Admins can detect unauthorized reset links.

**Blocked by:** 01: Deepen Worker HTTP request seam, edge headers, and opaque Message 404s; 03: Deepen Web Message stream and consolidate SPA route registry; 04: Partition rate limiting, rotate sessions on password change, and prune lifecycle state

**Status:** ready-for-agent

- [ ] One shared one-time token link module owns 7-day expiry arithmetic, status derivation (`used | revoked | expired | pending`), pending checks, URL fragment encoding/parsing, and token input validation for both Invites and password resets (deleting the mirrored per-flow modules).
- [ ] One shared Web fragment-inspection hook owns initial fragment capture, immediate `history.replaceState` address-bar scrubbing, `hashchange` handling, `AbortController` cancellation, and 4-phase inspection state for both the Invite and password-reset pages.
- [ ] `GET /api/admin/members` and `POST /api/admin/members/:userId/password-resets` include `createdBy` issuer metadata on active pending `PasswordResetSummary` payloads, and the Admin Members page displays who issued each active reset link.
- [ ] Dead `PasswordResetRow` and `toPasswordResetSummary` code in the password-resets domain module is deleted.
- [ ] Unit tests cover the unified one-time token lifecycle and fragment parsing; integration and Playwright browser tests verify Invite and password-reset flows, fragment scrubbing, and `createdBy` visibility in Admin member management.
