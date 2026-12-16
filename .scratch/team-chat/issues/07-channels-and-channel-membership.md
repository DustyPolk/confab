# 07: Channels and Channel membership

**What to build:** A Member can discover public Channels, create public or private Channels with unique slugs, join and leave public Channels, see joined Channels in the sidebar, and manage membership of Channels they belong to. Private Channels are hidden from non-members, and `#general` is fixed and automatically shared by all active Members.

**Blocked by:** 06 — Members, roles, and Workspace administration

**Status:** ready-for-agent

- [ ] The public Channel directory lists public Channels including `#general` with joined status; private Channels never appear to non-members.
- [ ] Any active Member can create a public or private Channel with a unique lowercase slug (1–50 letters, digits, or hyphens; `general` reserved), and the creator becomes a Channel member; invalid or duplicate slugs are rejected; name and visibility cannot be changed, and no rename, archive, delete, topic, owner, or Channel-role controls exist.
- [ ] Any active Member can join and leave a public Channel; leaving removes access; `#general` auto-joins every active Member and cannot be left, and join/leave on `#general` is refused.
- [ ] Channel details list the Channel's active Members and let a Channel member add an active Member or remove a Member (including themselves); `#general` membership changes are refused; removals immediately drop access while Messages remain.
- [ ] Private Channel content and membership are invisible and inaccessible to non-members, including Admins who are not members; Admins can join public Channels like any Member without any private-Channel override.
- [ ] The sidebar shows joined Channels and updates after creates, joins, leaves, and removals; non-members of a public Channel see a join affordance rather than its contents.
- [ ] Integration tests cover directory visibility, slug validation and uniqueness, join/leave, member add/remove, `#general` rules, private-Channel hiding, Admin boundaries, and access after removal; UI and browser coverage for Channel management are included.
