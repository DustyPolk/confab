# Ephemeral Online Presence derives from hibernatable WebSocket tags with no typing indicators

Member Presence (`online` or `offline`) is derived directly from the Workspace Durable Object's active hibernatable WebSocket tags (`user:<id>`)—pushing a `presence.snapshot` frame on connect and synchronous `presence.updated` diffs on first-socket connect and last-socket close—rather than storing presence rows in SQLite or introducing client-to-server typing indicators. This keeps `/ws` strictly server-push (preserving immediate `1008` closure on unsolicited client frames), avoids periodic heartbeat or typing-indicator write/wake churn on the single Workspace DO, and survives DO hibernation without in-memory timers.

## Considered Options

- **Client-to-server WebSocket frames for presence & typing** — richer live typing indicators, but weakens `/ws` protocol simplicity, opens a client-frame flood surface, and wakes hibernated DOs on every keystroke.
- **Throttled HTTP typing endpoints or SQLite presence heartbeats** — keeps `/ws` server-push, but adds constant write/broadcast traffic against the single DO event loop (ADR-0001) for low-durability ephemeral state.

## Consequences

- Presence requires zero SQLite tables, zero migrations, and zero timers; it is always exact with respect to currently connected sockets.
- Brief page reloads flicker `offline` → `online` immediately on socket close/reconnect because hibernatable DOs do not rely on in-memory grace timers.
- Typing indicators are explicitly deferred until there is a proven need that justifies client-initiated signaling.

## Amended 2026-12-23: changes that follow each other closely are announced together

Announcing every connect to every socket made N Members reconnecting together, as after a restart, cost about N²/2 frames: 35 seconds for 2,000 Members. A change is still announced at once after a quiet moment. Changes within 250 ms of the last announcement wait for the next one and share it. This gives up "zero timers" and exactness: Presence can be up to 250 ms late, and a Member who leaves and returns within that wait causes no flicker. The timer lives in memory only, is set only while a change waits, and does not delay closing a revoked socket. Clients ask for the shared `presence.changed` frame when they connect, so tabs from before the change keep working. See [the measurements](../capacity.md#reconnect-storm).
