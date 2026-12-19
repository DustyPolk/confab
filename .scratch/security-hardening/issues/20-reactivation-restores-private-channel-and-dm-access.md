# 20: Reactivation restores private Channel and DM access, including Messages posted while deactivated

Status: needs-triage

**Found by:** authorization audit (informational). PoC: `test/integration/security-authz-audit.test.ts`, "PoC (informational): reactivation restores a deactivated User's private Channel and DM access".

**What happens:** deactivating a Member (`updateMember` in `src/worker/domain/members.ts`) sets `memberships.status = 'deactivated'` and revokes sessions and reset links. It keeps the Member's `channel_members` rows and `dm_conversations` rows. Reactivation sets the status back to `active` and re-adds `#general`. The Member then has every private Channel and DM they had before. They can read every Message posted there while they were deactivated, including Messages the remaining members wrote on the assumption that the Member was gone.

**Why it matters:** an Admin who deactivates someone, for example a departing contractor, and later reactivates the account may not expect the Member to see private conversations from the gap. Private Channel members cannot see that the deactivated Member still holds a seat, so they cannot remove them first.

**Options to decide between:**

- Keep the behaviour and document it in the Admin UI and SECURITY.md as intended ("deactivation suspends access; reactivation restores it").
- On deactivation, drop private Channel memberships (DMs cannot be left, so decide whether DM history stays readable).
- On reactivation, restore only `#general` and require private Channel members to re-add the Member.
- Show deactivated Members in private Channel member lists so remaining members can remove them.

**Acceptance:** the chosen behaviour is written down. If it changes, the PoC test asserts the new behaviour and is renamed to describe it.
