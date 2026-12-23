# 01: A bot's identity and key

**What to build:** A Member can make a bot and gets its key once. Everything that is only for people refuses it.

**Blocked by:** None, can start right away

**Status:** in progress

- [ ] The key is 256 random bits, shown once, and stored as a hash.
- [ ] Making a bot or a new key takes the password, and a code when two-factor sign-in is on.
- [ ] A bot can't sign in, be an Admin, get a reset link, be in a DM, or be assigned a Task.
- [ ] A bot leaves a Channel at the same moment as its maker, and stops when its maker is deactivated.
- [ ] A new password for the maker ends the keys of their bots.
