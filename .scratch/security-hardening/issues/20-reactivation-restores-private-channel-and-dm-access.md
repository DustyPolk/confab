# 20: Reactivation restores private Channel and DM access, including Messages posted while deactivated

Status: done

**Found by:** authorization audit (informational). PoC: `test/integration/security-authz-audit.test.ts`, "PoC (informational): reactivation restores a deactivated User's private Channel and DM access".

**What happens:** deactivating a Member (`updateMember` in `src/worker/domain/members.ts`) sets `memberships.status = 'deactivated'` and revokes sessions and reset links. It keeps the Member's `channel_members` rows and `dm_conversations` rows. Reactivation sets the status back to `active` and re-adds `#general`. The Member then has every private Channel and DM they had before. They can read every Message posted there while they were deactivated, including Messages the remaining members wrote on the assumption that the Member was gone.

**Why it matters:** an Admin who deactivates someone, for example a departing contractor, and later reactivates the account may not expect the Member to see private conversations from the gap. Private Channel members cannot see that the deactivated Member still holds a seat, so they cannot remove them first.

**Options to decide between:**

- Keep the behaviour and document it in the Admin UI and SECURITY.md as intended ("deactivation suspends access; reactivation restores it").
- On deactivation, drop private Channel memberships (DMs cannot be left, so decide whether DM history stays readable).
- On reactivation, restore only `#general` and require private Channel members to re-add the Member.
- Show deactivated Members in private Channel member lists so remaining members can remove them.

**Acceptance:** the chosen behaviour is written down. If it changes, the PoC test asserts the new behaviour and is renamed to describe it.

## Comments

**Decision and fix (branch `fix/private-channel-access`):**

- Deactivation removes the Member from every private Channel, in the same transaction that sets the status, revokes sessions, and revokes reset links (`removeFromPrivateChannels` in `src/worker/domain/channels.ts`, called from `updateMember`). It deletes the membership row through the same helper that leaving and removal use, so read positions, Thread participation, Mentions, and notification preferences stay behind exactly as after a removal. No Thread participant row is deleted, so the `thread_participants_keep_mentioned` trigger cannot fire.
- Reactivation restores `#general` only, as before. Members of a private Channel add the Member again.
- Public Channel memberships stay: a reactivated Member could rejoin any public Channel anyway.
- DMs cannot be left, so a reactivated Member can read their DM history again. Nothing can be posted to a DM while one participant is deactivated (`409`), so there are no gap Messages to read. The Admin Members page and SECURITY.md say this.
- A private Channel whose last member is deactivated is left with no members, as when the last member leaves today. Its Messages stay; nobody can open it again.
- Realtime: deactivation already closes every socket of the Member before any publish, and Channel member lists already hide deactivated Members, so no remaining member's view changes and no event is needed.
- Migration 22 removes the private Channel seats that already-deactivated Members still hold. It is one `DELETE`, and a second run deletes nothing.
- The PoC is now "deactivation removes private Channel seats; reactivation restores #general and public Channels, and DM history stays readable" in `test/integration/security-authz-audit.test.ts`.
