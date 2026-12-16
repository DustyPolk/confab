# 14: Reactions

**What to build:** A Member can add or remove their own Unicode emoji Reactions on any non-Tombstone Message, including Replies, with multiple distinct emoji, counts, and who-reacted display; Reactions update live, produce no notifications, support no custom emoji, and are cleared when a Message is deleted.

**Blocked by:** 12 — Edit, delete, Tombstones, and public-Channel moderation

**Status:** ready-for-agent

- [ ] Any Conversation member can add a Unicode emoji Reaction to a non-Tombstone Message, including a Reply; adding the same emoji again is idempotent; multiple distinct emoji by the same Member are allowed.
- [ ] Removing one's own Reaction removes only that (Message, Member, emoji) tuple; Members cannot remove others' Reactions directly; Tombstoned Messages reject Reactions.
- [ ] Reaction summaries show counts and who reacted; live `reaction.updated` events reach authorized Members and update UI across tabs; deleting a Message clears its Reactions.
- [ ] No custom emoji, Reaction notifications, or Admin removal of other Members' Reactions exist; the UI provides a Unicode emoji picker and permission-aware controls.
- [ ] Reactions work for Channels, DMs, roots, and Replies; non-members cannot react to or observe Reactions.
- [ ] Integration tests cover add/remove, multiplicity, idempotency, authorization, live events, Tombstone rejection, and clearing on delete; UI and browser coverage for reacting are included.
