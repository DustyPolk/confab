# 05: Invitations

**What to build:** An Admin can invite a new Member by creating a single-use, email-bound 7-day link and delivering it out of band; the invitee can inspect and accept it, create their User and Membership, and land in `#general` signed in, while used, revoked, or expired links are rejected.

**Blocked by:** 04 — Sign-in, sessions, and profile

**Status:** ready-for-agent

- [ ] An Admin can create an invite for an email, see pending invite metadata (never raw tokens), and revoke a pending invite; each created link is returned once with its raw token in the URL fragment.
- [ ] An invitee opening the link sees the bound email and Workspace, sets Handle, display name, and password, and on success gets a User, active Member Membership, `#general` membership, and a signed-in session; the invite is consumed.
- [ ] Invites are single-use, expire after 7 days, are bound to the invited email (the email cannot be changed during acceptance), and used, revoked, or expired invites are rejected.
- [ ] Invite inspection and acceptance accept their token only in request bodies; raw tokens do not appear in API paths, queries, or server access logs.
- [ ] The invitee's Handle and email obey uniqueness and immutability rules; the accept flow validates password, Handle, and display-name rules and returns clear errors.
- [ ] Invite endpoints enforce Origin checks and throttling; acceptance creates no self-signup path outside a valid invite.
- [ ] Integration tests cover create/list/revoke, acceptance, duplicate Handle/email conflicts, single-use/expiry/revocation, link-fragment privacy, and automatic `#general` membership; UI and browser coverage for the invite flow are included.
