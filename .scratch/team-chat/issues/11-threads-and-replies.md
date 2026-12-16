# 11: Threads and Replies

**What to build:** Any root Message in a Channel or DM can start a single-level Thread; Replies appear in the thread panel, support pagination and live delivery, and show reply counts and last-reply metadata on the root.

**Blocked by:** 10 — Real-time WebSocket delivery and reconnect

**Status:** ready-for-agent

- [ ] Any root Message in a Channel or DM can be opened as a Thread; the Thread panel displays the root and its Replies in order, with older Replies paged.
- [ ] A Channel or DM member can send a Reply with text; a Reply cannot be replied to, and replying to a Message from another Conversation is rejected.
- [ ] Root Messages in the main timeline show reply count and last-reply metadata; Replies do not appear in the main timeline or affect root ordering.
- [ ] New Replies deliver live updates to Members with Conversation access and update reply counts in the main timeline and Thread panel.
- [ ] The UI keeps main timeline and Thread panel state consistent, supports loading, empty, and error states, and enforces Conversation membership.
- [ ] Integration tests cover Thread creation, Reply send/list/pagination, one-level enforcement, cross-Conversation rejection, reply counts and last-reply metadata, live Reply delivery, and access control; UI and browser coverage for opening and using a Thread are included.
