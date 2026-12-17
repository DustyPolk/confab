# 07: Decoupled Web Conversation, Thread, and Sidebar sync engine on shared transport seam

**What to build:** Separate asynchronous Message, Thread, and Sidebar state synchronization from React layout and composer presentation behind the shared Web transport-and-realtime port seam (reusing the seam introduced in Ticket 01), eliminating leaked Thread synchronization callbacks and making client race-condition recovery fast and directly testable with an in-memory adapter.

**Blocked by:** 01 (Live User identity projection and `user.updated` realtime broadcast)

**Status:** done

- [x] One shared Web transport-and-realtime port seam supports both the User identity module and the Conversation, Thread, and Sidebar sync engine, with a production HTTP+WebSocket adapter and an in-memory Vitest adapter.
- [x] One deep Conversation and Thread sync module coordinates initial loading, older pagination, optimistic sending and retry, editing, Tombstone deletion, Reactions, sequence-gap resync, offline reconnect recovery, and synchronized root-Message↔Thread updates without drilling the four legacy sync callbacks between timeline and Thread views.
- [x] Sidebar Conversation fetching, the 500-event startup replay buffer, realtime event folding, and reconnect reconciliation live in a presentation-free Sidebar sync module behind the same Web port seam, keeping the shell layout module focused on navigation, drawer, modal, and keyboard chrome.
- [x] Fast in-process Vitest tests using the in-memory adapter verify optimistic send/retry, sequence-gap resync, offline reconnect recovery, Timeline↔Thread root synchronization, and Sidebar 500-event replay ordering deterministically.
- [x] All four TypeScript project checks, unit tests, integration tests, and the full Playwright browser test suite pass with zero console errors, zero failed requests, and zero external requests.

## Comments

- Merged `ticket/beta-07` (`3b574fc`) into `integration/beta-release-readiness` via `--no-ff` merge commit `cfc3d74`.
- Code review fix commit `d5d604e` consolidated duplicated sidebar event replay onto `conversation-state.ts` and extracted shared `handleStreamRequestError` in `src/web/conversation-sync.ts`.
