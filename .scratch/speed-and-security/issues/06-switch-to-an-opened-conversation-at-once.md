# 06: Going back to a Conversation shows it at once

**What to build:** A Conversation opened earlier in this tab shows immediately, where the Member left it, with anything new already in it.

**Blocked by:** 01

**Status:** ready-for-agent

- [x] Going back shows Messages in the first frame, with no loading state, and makes no request that has to finish first.
- [x] Messages, edits, deletions, and Reactions that happened meanwhile are there. After a lost connection, the missed ones are fetched.
- [x] The reading place is kept. Unread counts and the read position behave as today.
- [x] Switching no longer requests every Channel, the member list, or the Pins again when they are already known.
- [x] Losing access to a Conversation removes it from memory at once. Signing out removes all of them.
- [x] The number kept in memory has a limit, and a long session's memory use stays level.
- [ ] The laptop limit for switching is met, and 01's limits are lowered.

## Comments

The last box waits for CI. The request limits for switching are lowered from 5 requests and 1 step to
none. The laptop limit of 50 ms is met on the development machine (99 ms before, 40 and 39 ms after), but the
time limits in `limits.ts` still have to be set from CI runs. The slow phone went from 331 to 209 and 227 ms;
its limit is for ticket 09.
