# 04: Mark unread in the app

**What to build:** "Mark unread" on a Message, and it stays unread until the Member comes back to it.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] "Mark unread" is in the menu of a Message and of a Reply, on a computer and on a phone, where the server allows it. `src/web/message-capabilities.ts` decides that in one place.
- [ ] The sidebar shows the Conversation as unread at once, and the "new Messages" line moves above the chosen Message. If the request fails, both go back and the app says why.
- [ ] While the Conversation or Thread stays open, it isn't marked read: not on focus, not on scrolling, not when a new Message arrives, and not by another open tab.
- [ ] Opening it again marks it read as usual.
- [ ] Sending a Message there also marks it read.
- [ ] The tab title, favicon, Threads view, and Mentions view agree with the sidebar.
- [ ] Reopening Confab from the Device copy doesn't show it as read.
- [ ] Browser tests cover two tabs of one Member, and a new Message arriving after marking.
- [ ] The README, feature reference, and CHANGELOG describe it. "Read position" in the glossary says that it can move back.
