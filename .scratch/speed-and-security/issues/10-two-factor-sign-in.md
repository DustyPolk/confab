# 10: Optional two-factor sign-in

**What to build:** A Member can turn on a second step at sign-in, with an authenticator app and one-time recovery codes.

**Blocked by:** 02, 03, 09

**Status:** needs-info

Agreed: optional for each person, an Admin's reset can't turn it off, and someone who loses both the app and the codes needs the operator.

**To decide first:** how the operator turns it off for someone. The server has no command line of its own, and the way in must not be one an Admin can use.

- [ ] Turning it on needs the password and one working code, and shows the recovery codes once.
- [ ] Neither a password reset nor an Admin action gets past it.
- [ ] Codes can't be used twice, and guessing is rate limited.
- [ ] Recovery codes are stored only as hashes. The security model says how the authenticator secret is stored, and that backups contain it.
- [ ] Turning it on or off, or using a recovery code, is shown to the Member on their other devices.
- [ ] It works on a phone, including pasting the code.
