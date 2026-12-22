# 10: Optional two-factor sign-in

**What to build:** A Member can turn on a second step at sign-in, with an authenticator app and one-time recovery codes.

**Blocked by:** 02, 03, 09

**Status:** ready-for-agent

Agreed: optional for each person, an Admin's reset can't turn it off, and someone who loses both the app and the codes needs the operator.

**Decided by the maintainer on 2026-12-22:** the operator names the person in a server setting and
restarts Confab. It works once: a setting left in place does not turn two-factor off again after the
person turns it back on. It adds no way in over the network, and the Member is told on their other devices.

- [ ] Turning it on needs the password and one working code, and shows the recovery codes once.
- [ ] Neither a password reset nor an Admin action gets past it.
- [ ] Codes can't be used twice, and guessing is rate limited.
- [ ] Recovery codes are stored only as hashes. The security model says how the authenticator secret is stored, and that backups contain it.
- [ ] Turning it on or off, or using a recovery code, is shown to the Member on their other devices.
- [ ] It works on a phone, including pasting the code.
