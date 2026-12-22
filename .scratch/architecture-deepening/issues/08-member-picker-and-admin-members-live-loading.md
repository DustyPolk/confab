# 08: Member picker and Admin Members page use the shared live loading

**What to build:** The Member picker and the Admin Members page recover quietly after a reconnect through the shared live-loading module, without losing what the Member typed or selected.

**Blocked by:** 07 (Pins use the shared live loading)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 35, 36, 37

**Pull request:** 3 (Live loading)

- [ ] Neither place has its own loading or reconnect handling for its member list.
- [ ] Text typed and a Member selected in the picker survive a refresh.
- [ ] A failed first load shows an error with a Retry button. A failed background refresh keeps the last list.
- [ ] An Admin who loses the Admin role on the Admin Members page has their session refreshed as today.
- [ ] A picker that is given its list from outside still works without fetching.
- [ ] The Mentions page is unchanged.
- [ ] The phone tests pass in Safari's engine.
