# 03: Ephemeral Online Presence (WS Snapshot, Live Diffs & Avatar Dots)

**What to build:** Derive live `online`/`offline` Member Presence from the Workspace Durable Object's hibernatable WebSocket `user:<id>` tags with zero database storage or timers, push an initial `presence.snapshot` on WebSocket connect plus synchronous `presence.updated` diffs on first connect and last close/revocation, and display live online Presence dots on active Members' Avatars across the UI.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Accepting a `/ws` connection sends an immediate `presence.snapshot` frame containing currently online active Member IDs (derived strictly from live authorized WebSocket `user:<id>` tags, excluding revoked sockets and deactivated Users) and broadcasts `presence.updated` (`status: "online"`) to other active sockets when a Member transitions from 0 to 1 active socket.
- [x] Closing a WebSocket (`webSocketClose`, `webSocketError`) or revoking sockets on logout, password reset, or Deactivation checks remaining active sockets for that `userId` and synchronously broadcasts `presence.updated` (`status: "offline"`) to remaining authorized sockets when the Member transitions from 1 to 0 active sockets.
- [x] Presence requires zero SQLite tables, zero SQL writes, and zero in-memory timers, and `/ws` remains strictly server-push (unsolicited client frames continue closing with `1008 Policy Violation`).
- [x] A presentation-free client `PresenceStore` folds `presence.snapshot` and `presence.updated` events, resets cleanly on reconnect via the fresh snapshot, and clears on sign-out.
- [x] Active online Members display a crisp green Presence dot on their Avatar in DM sidebar rows, DM headers, Member pickers, and the Channel Members panel; deactivated Users never display an online dot.
- [x] Unit tests (`PresenceStore` + shared realtime validation), live `workerd` integration tests (snapshot, multi-tab first connect / last close, logout, Deactivation), and multi-context Playwright E2E tests pass.

## Comments

- Implemented on `ticket/v02-03` (`b51e98f`), merged into `integration/v02-daily-driver` via `bbf3b1c`, and hardened passive fanout revocation `"offline"` broadcasts + deduplicated socket revocation logic in `432ecab`.
- Verified with 4/4 `tsc`, `node scripts/build.mjs`, 680/680 unit+harness tests, 309/309 integration tests, and 80/80 Playwright E2E tests.
