# 17: Mentions view, unread mentions, and mention-based Thread participation

**What to build:** A mentioned Member gets a Mentions view listing direct Mentions newest-first with read/unread status, sidebar unread mention counts, and unread indicators. Mentions in a Thread make the Member a Thread participant, with read positions initialized so the mentioning Message and later Replies are unread until the Conversation or Thread is read.

**Blocked by:** 15 — Read state and unread counts; 16 — Formatting and structured mentions

**Status:** ready-for-agent

- [ ] A Member's direct Mentions are readable in a Mentions view newest-first, paged by cursor, with Conversation and Thread context and read/unread status; inaccessible Conversations never appear.
- [ ] Unread mention counts appear per Conversation in the sidebar, and unread mentions stay unread until the containing root Message's Conversation or Reply's Thread is read; reading clears them; read-state updates reach other tabs.
- [ ] A Member mentioned in a Thread becomes a Thread participant; if mention-created, the Thread read position starts immediately before the mentioning Message so that Message and later Replies are unread, while earlier Replies are not newly unread.
- [ ] Mention-based Thread participation and initialization work for Channels and DMs; deleting the mentioning Message removes its Mentions and associated unread indicators; Tombstones carry no Mentions.
- [ ] The UI exposes a Mentions view with loading, empty, and error states and unread/read styling, links each Mention to its Conversation and Thread context, and shows mention indicators in the sidebar.
- [ ] Integration tests cover Mentions listing and pagination, read/unread derivation and clearing, unread mention counts, mention-based Thread participation initialization and unread Replies, deletion effects, and access control; UI and browser coverage for the Mentions view are included.
