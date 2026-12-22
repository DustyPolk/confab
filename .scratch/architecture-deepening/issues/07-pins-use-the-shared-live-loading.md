# 07: Pins use the shared live loading

**What to build:** Pins load and recover the way Channel content does. A pinned Message edited or deleted while the Pins load shows its new state, and a reconnect refreshes the Pins quietly.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 33, 34, 35

**Pull request:** 3 (Live loading)

- [ ] A test for the suspected lost edit is written first: a Message edit that arrives while Pins load. If it does not fail on the code before this ticket, the ticket says so under Comments and the move counts as cleanup.
- [ ] The logic of the live-loading module moves out of React and has unit tests through the in-memory transport.
- [ ] The module gains a refresh that keeps current content on screen and hides background failures.
- [ ] A pinned Message deleted while Pins load stays gone.
- [ ] Pinning, unpinning, and the pin count behave as today, for Channels and DMs, including on `pin.updated`.
- [ ] Projects, Whiteboards, and Notes, which already use the module, behave as today.
- [ ] The phone tests pass in Safari's engine.
