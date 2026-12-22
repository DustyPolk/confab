# 02: Admin password resets go to the Member, not the Admin

**What to build:** With email on, an Admin starts a reset and the link goes only to the Member's address. With email off, the Admin gets the link as today, and the Member is warned on every signed-in device and can cancel it. See ADR-0013.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] With email on, neither the response nor the screen contains the link, whether or not the send works. A failed send says so and can be tried again.
- [ ] With email off, every signed-in device of the Member shows who made the link and when, at once and after a reload, until it is used, cancelled, or expired.
- [ ] The Member can cancel it from that warning, and the link then stops working. An Admin can cancel a pending link too (this also closes `.scratch/security-hardening/issues/14`).
- [ ] The warning goes only to that Member's sessions.
- [ ] An integration test has an Admin try to reach a Member's DM through a reset with email on, and fail.
- [ ] Invite links, and a Member's own "Forgot password?", work as before.
- [ ] `SECURITY.md` describes what is still possible with email off. Rule S3 in `docs/security-model.md` has its test and no gap.
