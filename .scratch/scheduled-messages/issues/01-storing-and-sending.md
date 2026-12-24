# 01: Storing and sending

**What to build:** Confab keeps a Message for its author and sends it at its time.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] It is sent at its time with no app open, and Mentions, unread counts, and push follow.
- [x] A crash or a restart neither loses it nor sends it twice.
- [x] Access is checked when it is scheduled and again when it is sent.
- [x] Nobody else, Admins included, learns that it exists.
- [x] One that can't be sent stays with the reason, and says nothing about a Conversation that the author lost.
- [x] At most 100 for each Member and a year ahead.
