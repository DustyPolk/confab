# 08: Member picker and Admin Members page use the shared live loading

**What to build:** The Member picker and the Admin Members page recover quietly after a reconnect through the shared live-loading module, without losing what the Member typed or selected.

**Blocked by:** 07 (Pins use the shared live loading)

**Status:** done

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 35, 36, 37

**Pull request:** 3 (Live loading)

- [x] Neither place has its own loading or reconnect handling for its member list.
- [x] Text typed and a Member selected in the picker survive a refresh.
- [x] A failed first load shows an error with a Retry button. A failed background refresh keeps the last list.
- [x] An Admin who loses the Admin role on the Admin Members page has their session refreshed as today.
- [x] A picker that is given its list from outside still works without fetching.
- [x] The Mentions page is unchanged.
- [x] The phone tests pass in Safari's engine.
