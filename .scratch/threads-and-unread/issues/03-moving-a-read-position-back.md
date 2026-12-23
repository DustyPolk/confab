# 03: Moving a read position back

**What to build:** The server accepts "unread from here", and every device agrees on what is newest.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] A Member can mark a Conversation unread from a root Message, and a Thread unread from a Reply. The read position becomes the one just before it.
- [x] It is a request of its own. The existing "mark read" request still never moves a position back, so a late one can't undo or cause anything by accident.
- [x] Unread Messages, unread Mentions, and unread Thread counts all follow from the new position.
- [x] Each read position has a revision that grows with every change. `isNewerReadState` compares revisions first.
- [x] A "mark read" request says which revision it saw. One sent before the Member marked something unread changes nothing.
- [x] The database still refuses to move a position back without a new revision, and always refuses it for a bot.
- [x] It is refused for a deleted Message, for the Member's own Message, and for a Reply in a Thread they don't take part in.
- [x] A Conversation the Member can't open answers like one that doesn't exist.
- [x] It works in an archived Channel, because it changes nothing in the Channel.
- [x] The Member's other tabs and devices learn of it at once. Nobody else does.
- [x] No push notification follows.
- [x] The route has a rate limit and an entry in the tests for S1, S2, and S9.
- [x] A migration test shows that existing positions stay as they are.

**Notes**

- Replace the two monotonic triggers. Keep the ones that cap a position at the newest Message.
- A tab from before the upgrade orders read states by position, so it ignores a position that moved back. It loads the list again after it reconnects, which the upgrade makes it do. Its own "mark read" requests name no revision, so they can't undo a "mark unread".
- Marking something old unread makes the Mention count walk every Mention since. See `.scratch/performance-followups/issues/03-unread-mention-count-reads-every-mention.md`.
