# 05: Notes run on the Channel content module

**What to build:** Notes behave exactly as today, but listing, creating under a limit, opening, renaming, deleting, the write throttle, and access failures come from one server module for Channel content, with Notes as its first adapter. All Channel content events reach delivery through one post-commit effect.

**Blocked by:** 04 (One access suite for every kind of Channel content)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 22, 23, 24, 25, 26, 27, 28, 29, 30, 31

**Pull request:** 2 (Channel content)

- [ ] Notes keep only what is their own: their format, writing Blocks, versions, and size limit.
- [ ] Access and throttle responses for Channel content are written once, with the same statuses, codes, and texts as today.
- [ ] One post-commit effect replaces the four separate Project, Task, Whiteboard, and Note cases. Event contents and audiences do not change.
- [ ] There is no schema change, Migration, or route change.
- [ ] The access suite and the existing Notes, Whiteboards, Projects, and realtime tests pass unchanged.
