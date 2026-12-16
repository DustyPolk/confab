# 12: Edit, delete, Tombstones, and public-Channel moderation

**What to build:** Authors can edit and delete their own Messages; edits show an edited marker with no revision history, and deletions become inert Tombstones that preserve ordering and Thread Replies while removing content. Admins can delete any Message in a public Channel, but never gain access to private Channels or DMs they are not in.

**Blocked by:** 11 — Threads and Replies; 06 — Members, roles, and Workspace administration

**Status:** ready-for-agent

- [ ] A Message author can edit their own non-Tombstone Message; editing overwrites the body, sets an edited marker, keeps no revision history, preserves sequence, and is rejected for non-authors, Tombstones, and overlong bodies.
- [ ] A Message author can delete their own Message anywhere; deleting a root keeps its Replies, deleting a Reply affects only that Reply, and the result is a content-free Tombstone that preserves sequence and Thread relationship.
- [ ] A Tombstone displays no body, rejects edits and new Replies, and preserves existing Replies; it will also reject Reactions and Attachments when tickets 13 and 14 land and will be excluded from Unread counts when ticket 15 lands.
- [ ] An Admin can delete any Message in a public Channel; an Admin cannot delete Messages in a private Channel or DM they are not a member of; in private Channels and DMs only authors can edit or delete their own Messages.
- [ ] Edit and delete events are delivered in real time to Members with Conversation access; clients update in place and keep Thread and reply counts consistent.
- [ ] The UI exposes edit and delete only to authorized users, shows Tombstones and edited markers, and surfaces permission and validation errors clearly.
- [ ] Integration tests cover author edits and deletes, non-author rejection, Admin public moderation, private/DM Admin denial, root and Reply deletion preserving Replies, Tombstone inertness, event delivery, and 10,000-character validation on edit; UI and browser coverage for editing and deleting are included.
