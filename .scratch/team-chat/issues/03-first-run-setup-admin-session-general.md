# 03: First-run setup, Admin session, and `#general` shell

**What to build:** A first Admin can start a fresh deployment, read the setup URL and token from startup logs, complete the one-time setup page, create the Workspace and their own Admin account, and land in an authenticated app shell whose sidebar includes `#general`. Once setup succeeds, setup is closed and the token is invalidated.

**Blocked by:** 01 — Walking skeleton and black-box test harness

**Status:** ready-for-agent

- [ ] On a fresh start with no Workspace, the app generates a random setup token, stores only its hash, and logs the setup URL and token; restarting before setup rotates the token and invalidates the previous one.
- [ ] The setup page requires the current setup token and collects Workspace name, first Admin email, Handle, display name, and password; missing, invalid, or stale tokens are rejected with clear errors.
- [ ] A successful setup atomically creates the Workspace, the first Admin User and active Admin Membership, a server-side session, and a fixed public `#general` Channel with the Admin as a member; it invalidates the setup token and closes setup.
- [ ] Setup is refused after the Workspace exists, and the setup state cannot be used to create another Admin or Workspace.
- [ ] The Admin is signed in with an HttpOnly/SameSite session cookie, and the application shell displays the Workspace and a sidebar containing `#general`; protected app screens without a session are denied and directed to setup or sign-in as appropriate.
- [ ] Setup and unauthenticated endpoints enforce Origin checks and setup throttling, and no response exposes password hashes, token hashes, or another User's email.
- [ ] Integration tests exercise token rotation, invalid/missing token, successful setup, closed setup, `#general` creation, session issuance, and protected-route rejection; schema migration infrastructure is in place for later tables.
