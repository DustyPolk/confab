# 04: Every route that changes something has a rate limit

**What to build:** The routes that still lack a limit get one that normal use never reaches, and a test stops a new route from being added without one.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

Found by comparing the route table with where limits are applied on 2026-12-22. No limit on: joining and leaving a Channel, adding and removing a Channel member, marking a Conversation or a Thread read, changing a notification preference, deleting a Message, removing an Avatar, and turning push on or off for a device. Adding and removing a member matters most, because each one makes every open tab in the Channel request the member list again.

- [ ] Each of them has a per-Member limit, with settings documented like the others.
- [ ] Marking as read stays well above what reading quickly on several devices produces, so no Member meets it.
- [ ] A test goes through the route table and fails for any route that changes something and has neither a limit nor a written reason. Signing out is the expected exception.
- [ ] Rule S9 in `docs/security-model.md` names that test and has no gap.
