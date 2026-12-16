# 15: Read state and unread counts

**What to build:** Members get server-side Conversation read positions and unread counts that exclude their own Messages and Tombstones; Thread participants get unread Reply counts without inflating Channel unread; joining or being added starts at newest. Sidebar and root indicators update live and across tabs as read positions advance.

**Blocked by:** 12 — Edit, delete, Tombstones, and public-Channel moderation

**Status:** ready-for-agent

- [ ] Each Member has a server-side monotonic Conversation read position; unread counts root Messages after it, excluding own Messages and Tombstones, and never move backward when an older position is submitted.
- [ ] Joining or being added to a Channel initializes the read position at the newest Message so prior history is visible but not Unread; existing Channel memberships are initialized at migration time; a newly created DM starts with the creator at the first Message and the recipient unread.
- [ ] Thread read positions exist for Thread participants (root authors and Reply authors for this ticket); Thread unread counts Replies after the participant's position, excludes own Replies and Tombstones, and does not add to Conversation unread; opening a Thread advances the participant's position.
- [ ] Opening a Conversation or Thread advances the relevant read position to the newest loaded Message; read-state updates are delivered to the User's tabs, and sidebar unread counts and thread-root unread reply indicators update live.
- [ ] No per-Message read receipts, typing indicators, presence, mark-unread, or standalone Threads inbox exist; mention-specific unread counts and the Mentions view are delivered in ticket 17.
- [ ] Integration tests cover unread rules, own and Tombstone exclusion, monotonic reads, join and DM initialization, Thread participant unread, read-state events, and multi-tab sync; unit tests cover read/unread arithmetic; UI and browser coverage for clearing unread is included.
