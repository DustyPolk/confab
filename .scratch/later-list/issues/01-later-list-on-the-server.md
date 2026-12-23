# 01: The Later list on the server

**What to build:** A Member can put a Message on a private list, read the list, and take it off again.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A Member can add any live Message or Reply they can read, also in a DM or an archived Channel. Adding it twice changes nothing.
- [ ] The list comes in pages, newest entry first, with each Message and its Conversation and Thread.
- [ ] Access is checked inside the query, before the page limit. Entries the Member can't open now are left out, and nothing says how many there are.
- [ ] A Message the Member can't open answers like one that doesn't exist.
- [ ] Deleting a Message removes it from every list in the same transaction (`removeMessageRelations`).
- [ ] The 501st entry is refused with a clear error. Hidden entries count, and the error doesn't say where they are.
- [ ] A change reaches the Member's other tabs and devices, and nobody else. A test checks who gets the event.
- [ ] No answer or event tells the author or an Admin that a Message is on somebody's list.
- [ ] Bots and webhooks have no list.
- [ ] A short request returns only the IDs of the Messages on the list, for the Message menu.
- [ ] Every route has a rate limit and an entry in the tests for S1, S2, and S9.
