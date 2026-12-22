# Admins do not see password reset links when email is on

An Admin who can see a Member's reset link can use it, sign in as them, and read their private Channels and DMs, which ADR-0003 says an Admin must not be able to do. So with Outbound email on, a reset that an Admin starts goes only to the Member's own address, and Confab never shows the link. With email off somebody has to carry the link, so the Admin still gets it, but the Member is warned on every signed-in device and can cancel it. This replaces the part of ADR-0004 and ADR-0008 that lets an Admin always copy a reset link. Invite links are unchanged: a new account has nothing private in it yet.

## Considered Options

- **Keep showing the link** and trust Admins. This is what we did, and it contradicts ADR-0003.
- **Remove Admin resets.** With email off, a Member who forgets their password would be locked out for good.
- **Only notify the Member.** Not enough when email can close the hole completely.

## Consequences

- With email off, an Admin can still take over the account of a Member who isn't looking at Confab. The Member is signed out, so they find out, but afterwards. SECURITY.md says so. Two-factor sign-in, planned separately, closes this for those who turn it on, so an Admin's reset must never turn it off.
- With email on, a failed send can be tried again but not copied. A Member who has lost their mailbox needs the operator.
