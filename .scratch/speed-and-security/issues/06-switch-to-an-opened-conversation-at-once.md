# 06: Going back to a Conversation shows it at once

**What to build:** A Conversation opened earlier in this tab shows immediately, where the Member left it, with anything new already in it.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Going back shows Messages in the first frame, with no loading state, and makes no request that has to finish first.
- [ ] Messages, edits, deletions, and Reactions that happened meanwhile are there. After a lost connection, the missed ones are fetched.
- [ ] The reading place is kept. Unread counts and the read position behave as today.
- [ ] Switching no longer requests every Channel, the member list, or the Pins again when they are already known.
- [ ] Losing access to a Conversation removes it from memory at once. Signing out removes all of them.
- [ ] The number kept in memory has a limit, and a long session's memory use stays level.
- [ ] The laptop limit for switching is met, and 01's limits are lowered.
