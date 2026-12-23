# 01: The list of Threads on the server

**What to build:** A Member can ask for the Threads they take part in, newest activity first.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `GET /api/threads` returns pages of Threads with their Conversation, root Message, newest live Reply, number of Replies, and the Member's unread Replies. The cursor is stable, as in `listMentions`.
- [ ] A filter returns only Threads with unread Replies.
- [ ] Access is checked inside the query, before the page limit. Threads in Channels the Member left or was removed from don't appear, for Admins either, and leave no gap that hints at them.
- [ ] A Thread whose root was deleted still shows, as a Tombstone, while it has a live Reply.
- [ ] Deleting the newest Reply moves the Thread back to the place of the one before it.
- [ ] Threads in an archived Channel show, because it can still be read.
- [ ] Each entry of the Conversation list also carries how many of its Threads have unread Replies. It comes with the opening answer, so reopening still takes 2 requests.
- [ ] The route has a rate limit and an entry in the tests for S1, S2, and S9.
- [ ] A test measures the rows read for a Member with 5,000 Threads, and one page does not read every Reply in them.
- [ ] `pnpm bench:fanout` shows that sending a Reply is at most 10% slower.

**Notes**

- Sequences count within one Conversation, so they can't order Threads across Conversations. Keep the time of the newest live Reply on the root Message, written where `thread_version` is raised (`src/worker/domain/messages.ts`), and fill it in for existing Threads in the migration.
- `src/worker/domain/mention-view.ts` is the closest example for paging and access.
