# 21: Any private Channel member can remove any other member, including the creator

Status: ready-for-agent

**Found by:** authorization audit.

**What happens:** `removeChannelMember` in `src/worker/domain/channels.ts` lets any member of a Channel remove any other Member from it. The only refusals are for `#general`, non-members, and unknown Users. Channels have no owner or moderator role, and the creator gets no protection. In a private Channel, one member can remove everyone else, including the person who created it, and so take the Channel and its history over. Because the Channel is private, a removed Member can no longer see it and cannot add themselves back.

**Why it matters:** private Channels hold the most sensitive conversations, and ADR-0003 puts them outside Admin reach. That means no Admin can repair a hostile removal either.

**Options to decide between:**

- Keep the behaviour (flat, trust-the-members model), and document it in SECURITY.md and the Channel member UI.
- Record the creator (or an owner set) per Channel and limit removal of others to them, while any member can still leave.
- Allow removal by any member, but post a visible system notice in the Channel and notify the removed Member.

**Acceptance:** the chosen behaviour is written down. If it changes, an integration test covers removal by a non-owner, self-removal, and removal of the creator.

## Comments

**Decision:** keep the flat model. Any member of a private Channel may remove any other member, including the creator.

**Visibility:** the app has no system-notice or Channel event concept. Every Message has a human author (`messages.author_id` is required), there is no Message kind, and realtime has no join, leave, or removal event for other members (a removal sends `conversation.updated` only to the removed Member). So no notice was added. Instead, the flat model is documented in SECURITY.md ("Known limits") and in the Members panel of every private Channel, next to the Remove buttons.

**What a removal notice would need** (left for an agent):

- A way to store it in the timeline: either a Message kind column (for example `kind IN ('user', 'member_removed')`, with the actor as author and the target User ID in a new column) or a separate Channel event table that the timeline merges by sequence. Either way it takes a sequence number so it sorts with Messages.
- Every Message path must ignore the new kind: edit, delete, Reactions, Threads and Replies, pins, Mentions, the search index triggers (Migration 18), unread and Mention counts, and Attachment claims.
- Timeline rendering on the client ("@alice removed @bob"), plus conversation sync and the realtime `message.created` payload.
- The removed Member loses access in the same step, so they cannot see the notice; telling them needs a separate surface, for example a `removedBy` field on their `conversation.updated` event.
- Decide whether joins, leaves, and additions get notices too, for consistency.
- An integration test that covers removal by a non-creator, self-removal, and removal of the creator, and checks who sees the notice.
