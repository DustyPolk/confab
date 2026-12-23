# 01: The list of Threads on the server

**What to build:** A Member can ask for the Threads they take part in, newest activity first.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `GET /api/threads` returns pages of Threads with their Conversation, root Message, newest live Reply, number of Replies, and the Member's unread Replies. The cursor is stable, as in `listMentions`.
- [x] A filter returns only Threads with unread Replies.
- [x] Access is checked inside the query, before the page limit. Threads in Channels the Member left or was removed from don't appear, for Admins either, and leave no gap that hints at them.
- [x] A Thread whose root was deleted still shows, as a Tombstone, while it has a live Reply.
- [x] Deleting the newest Reply moves the Thread back to the place of the one before it.
- [x] Threads in an archived Channel show, because it can still be read.
- [x] Each entry of the Conversation list also carries how many of its Threads have unread Replies. It comes with the opening answer, so reopening still takes 2 requests.
- [x] The route has a rate limit and an entry in the tests for S1, S2, and S9.
- [x] A test measures the rows read for a Member with 5,000 Threads, and one page does not read every Reply in them.
- [x] `pnpm bench:fanout` shows that sending a Reply is at most 10% slower.

**Notes**

- Sequences count within one Conversation, so they can't order Threads across Conversations. Keep the time of the newest live Reply on the root Message, written where `thread_version` is raised (`src/worker/domain/messages.ts`), and fill it in for existing Threads in the migration.
- `src/worker/domain/mention-view.ts` is the closest example for paging and access.
- Done differently: the newest live Reply is on every `thread_participants` row, kept by triggers, and not on the root. One index then gives a Member's Threads in order. With it on the root, a page would first read every Thread of the Member.
- Measured in workerd, for a Member with 5,000 Threads of 10 Replies each: a page of 50 reads 2,959 rows, and the badge 6 rows with 3 unread Threads. In `pnpm bench:fanout`, a Reply (saving and sending it out) went from 1.022 to 1.091 ms, 6.7% slower. Saving alone went from 0.256 to 0.303 ms.
