# 01: One member list per open Channel

**What to build:** The header avatars, Members panel, mention suggestions, Assignee picker, and the option to delete Channel content all read one member list for the open Channel. When a Member adds or removes someone, every one of them changes at once, without a reload. This fixes the reproduced bug where someone just added is not offered for an `@mention`. In this ticket, only the tab that made the change updates at once; other tabs still catch up on reconnect.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 1, 2, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17

**Pull request:** 1 (Channel member list)

- [ ] A browser test adds a Member in the Members panel and finds them in the mention suggestions without reloading. It fails on the code before this ticket.
- [ ] The list is owned by one module, free of React, that uses the existing web transport port. The port gains the calls to list, add, and remove Channel members.
- [ ] The five places above read from that module, and none of them fetches Channel members itself.
- [ ] Unit tests through the in-memory transport cover first load, retry, reconnect, add, remove, a change during a fetch, sign-out, and lost access.
- [ ] A failed first load shows an error with a Retry button in the Members panel. A failed background refresh keeps the last list and leaves the rest of the Channel working.
- [ ] Removing yourself, losing access, and an ended session behave as they do today.
- [ ] The option to delete a Project, Whiteboard, or Note appears when its creator is removed and goes away when they are added back.
- [ ] Mentions in DMs, and pickers that list the whole Workspace, are unchanged.
- [ ] The phone tests pass in Safari's engine.
