# 04: One access suite for every kind of Channel content

**What to build:** One table-driven integration suite checks the same access rules for Projects, Whiteboards, and Notes. It describes today's behavior and passes on today's code, so that the next two tickets can't change a rule unnoticed. No product code changes.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 22, 23, 24, 25, 26, 27, 28, 32

**Pull request:** 2 (Channel content)

- [ ] For each kind, the suite covers listing, creating, opening, renaming, and deleting by a Channel member, a non-member, and an Admin, in public and private Channels.
- [ ] Private content is answered exactly like content that does not exist.
- [ ] The delete rule is covered in full: the creator, an Admin in a public Channel, an Admin in a private Channel, another member, and any member once the creator is no longer an active Channel member.
- [ ] The limit per Channel and the write throttle are covered, with their statuses, codes, and texts.
- [ ] The order of checks is covered where it can be seen from outside: active Membership, throttle, existence, Channel access, then the delete rule.
- [ ] Adding a kind means adding one table entry.
- [ ] The suite passes without a change to product code, and no existing test is removed.
