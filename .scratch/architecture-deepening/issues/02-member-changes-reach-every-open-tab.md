# 02: Member changes reach every open tab

**What to build:** When someone joins or leaves a Channel, or is added or removed, every Channel member with the Channel open sees the new list without reloading. People outside a private Channel learn nothing.

**Blocked by:** 01 (One member list per open Channel)

**Status:** done

**Spec:** `.scratch/architecture-deepening/spec.md`, user stories 3, 4, 8, 9, 10, 11, 12, 18, 19, 20, 21

**Pull request:** 1 (Channel member list)

- [x] A new realtime event says that a Channel's members changed. It carries only the Channel id, and is sent after commit.
- [x] Integration tests over HTTP and WebSocket cover joining, leaving, adding, and removing, and show that nothing is sent when nothing changed.
- [x] For a private Channel, a non-member and a non-member Admin receive nothing (ADR-0003).
- [x] The person added or removed still gets today's event, unchanged.
- [x] An open tab fetches the list again on the event. Events close together cause one fetch, and an event during a fetch causes one more afterwards, so an older answer can't win. Unit tests cover both.
- [x] A browser test shows a second Member's open tab updating.
- [x] A client that does not know the event ignores it, and no Message is posted when members change.
- [x] The phone tests pass in Safari's engine.
