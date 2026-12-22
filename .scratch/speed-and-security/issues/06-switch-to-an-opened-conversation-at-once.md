# 06: Going back to a Conversation shows it at once

**What to build:** A Conversation opened earlier in this tab shows immediately, where the Member left it, with anything new already in it.

**Blocked by:** 01

**Status:** done

- [x] Going back shows Messages in the first frame, with no loading state, and makes no request that has to finish first.
- [x] Messages, edits, deletions, and Reactions that happened meanwhile are there. After a lost connection, the missed ones are fetched.
- [x] The reading place is kept. Unread counts and the read position behave as today.
- [x] Switching no longer requests every Channel, the member list, or the Pins again when they are already known.
- [x] Losing access to a Conversation removes it from memory at once. Signing out removes all of them.
- [x] The number kept in memory has a limit, and a long session's memory use stays level.
- [x] The laptop limit for switching is met, and 01's limits are lowered.

## Comments

The request limits for switching are lowered from 5 requests and 1 step to none. On the CI runner the
laptop switches in 11 ms (limit 50 ms) and the slow phone in 43 ms (limit 100 ms), the middle of ten
runs, and `limits.ts` holds these times. This ticket alone took the development machine from 99 to 40
and 39 ms on the laptop, and from 331 to 209 and 227 ms on the slow phone; ticket 09 did the rest.
