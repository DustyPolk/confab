# 04: Sign-in, sessions, and profile

**What to build:** A User can sign in with email and password, stay signed in across visits with a 30-day rolling session, sign out, and edit their display name and password; authentication endpoints are protected against cross-site requests and credential guessing.

**Blocked by:** 03 — First-run setup, Admin session, and `#general` shell

**Status:** ready-for-agent

- [ ] A User with an active Membership signs in with email and password, receives a fresh server-side session in an HttpOnly/SameSite cookie (`Secure` in production), and can access profile and Workspace data; bad credentials and inactive or expired sessions are rejected without leaking which part failed.
- [ ] Sessions expire after 30 rolling days, are revoked on sign-out, and are validated on every request; signed-in password changes verify the current password, revoke the User's other sessions, and keep the current session.
- [ ] A User can edit display name and change password from the profile surface; Handle and email are not editable; raw passwords and session tokens are never logged or returned.
- [ ] Sign-out revokes the current session, clears the cookie, and protected requests fail afterward.
- [ ] Same-origin CSRF/Origin checks protect state-changing endpoints, sign-in and password-change endpoints are throttled, and the sign-in/profile UI has loading, empty, and error states.
- [ ] Integration tests cover login, logout, cookie flags, revocation, CSRF/Origin rejection, throttling behavior, and profile validation; pure-function tests cover rolling-expiry and credential validation helpers with injected time.
