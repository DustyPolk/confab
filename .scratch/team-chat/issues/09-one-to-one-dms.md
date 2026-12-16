# 09: 1:1 DMs

**What to build:** A Member can select an active Member from the picker and start a 1:1 DM only by sending its first Message; the DM is fixed to those two participants, appears in both sidebars, and supports participant-only Message history.

**Blocked by:** 06 — Members, roles, and Workspace administration; 08 — Channel messaging

**Status:** ready-for-agent

- [ ] An active Member can select another active Member via the picker and send the first Message; the DM Conversation is created atomically with that Message, both participants see it in their sidebars, and no empty Conversation appears before a Message is sent.
- [ ] Concurrent first Messages between the same two Members resolve to one unique DM; the participant pair is fixed; self-DMs, group DMs, and starting a DM with a deactivated Member are rejected.
- [ ] Only DM participants can read or post in the DM; non-participants, including Admins who are not participants, are denied or receive not-found; DM Messages and history use the same pagination, idempotency, ordering, and length rules as Channels.
- [ ] A deactivated participant can no longer sign in or post, while the other participant retains readability and history; existing DM history is not deleted.
- [ ] DM sidebar entries open the Conversation and show basic last-activity metadata; Threads, Reactions, Attachments, read state, and live push are delivered by later tickets and must work for DMs when they land.
- [ ] Integration tests cover first-Message creation, unique pair under concurrency, self-DM and inactive-recipient rejection, participant-only access, history, and deactivation behavior; unit tests cover DM pair and idempotency helpers; UI and browser coverage for starting and using a DM are included.
