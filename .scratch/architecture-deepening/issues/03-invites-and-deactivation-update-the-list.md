# 03: Invites and deactivation update the member list

**What to build:** Someone who accepts an Invite appears in `#general` in every open tab. A deactivated Member leaves the lists of the open Channels they were in, and a reactivated Member returns to the Channels they still belong to.

**Blocked by:** 02 (Member changes reach every open tab)

**Status:** done

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 5, 6, 7

**Pull request:** 1 (Channel member list)

- [x] Accepting an Invite sends the event for `#general`.
- [x] Deactivating a Member sends it for every Channel they were in, including the private Channels that deactivation removes them from.
- [x] Reactivating a Member sends it for every Channel they belong to. It does not give back private Channels, as today.
- [x] Nothing is sent when the Member's status did not change, for example on a role change alone.
- [x] One integration test covers each case, including who receives nothing for a private Channel.
- [x] Existing Invite and Member administration tests pass unchanged.
