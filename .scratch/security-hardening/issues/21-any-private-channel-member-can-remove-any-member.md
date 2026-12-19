# 21: Any private Channel member can remove any other member, including the creator

Status: needs-triage

**Found by:** authorization audit.

**What happens:** `removeChannelMember` in `src/worker/domain/channels.ts` lets any member of a Channel remove any other Member from it. The only refusals are for `#general`, non-members, and unknown Users. Channels have no owner or moderator role, and the creator gets no protection. In a private Channel, one member can remove everyone else, including the person who created it, and so take the Channel and its history over. Because the Channel is private, a removed Member can no longer see it and cannot add themselves back.

**Why it matters:** private Channels hold the most sensitive conversations, and ADR-0003 puts them outside Admin reach. That means no Admin can repair a hostile removal either.

**Options to decide between:**

- Keep the behaviour (flat, trust-the-members model), and document it in SECURITY.md and the Channel member UI.
- Record the creator (or an owner set) per Channel and limit removal of others to them, while any member can still leave.
- Allow removal by any member, but post a visible system notice in the Channel and notify the removed Member.

**Acceptance:** the chosen behaviour is written down. If it changes, an integration test covers removal by a non-owner, self-removal, and removal of the creator.
