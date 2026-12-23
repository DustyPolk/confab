# 02: The Threads view

**What to build:** One place that shows every Thread the Member takes part in, and which ones have something new.

**Blocked by:** 01

**Status:** done

- [x] "Threads" is in the sidebar above "Mentions", at `/threads`, with a badge for the number of Threads with unread Replies.
- [x] Each entry shows the Channel or DM, the root Message, the newest Reply, and the number of unread Replies. Bots and webhooks are labeled.
- [x] The Member can switch between all Threads and unread ones.
- [x] Opening an entry opens the Thread in its Conversation, at the first unread Reply.
- [x] A new Reply, an edit, a deletion, and reading a Thread in another tab or on another device update the list and the badge without a reload.
- [x] Losing access to a Channel removes its Threads at once.
- [x] After a lost connection, the list is loaded again.
- [x] Threads in muted Conversations show without counting in the badge. Changing the Notification preference changes the badge at once.
- [x] The empty list says what will show up there.
- [x] It works on a phone, with the keyboard, and with a screen reader.
- [x] Its code loads after the first screen (`src/web/later-screens.ts`), and `pnpm check:speed` passes.
- [x] The README, feature reference, glossary, and CHANGELOG describe it.
