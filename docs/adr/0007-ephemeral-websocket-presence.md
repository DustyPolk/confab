# Ephemeral Online Presence derives from hibernatable WebSocket tags with no typing indicators

Member Presence (`online` or `offline`) is derived directly from the Workspace Durable Object's active hibernatable WebSocket tags (`user:<id>`)—pushing a `presence.snapshot` frame on connect and synchronous `presence.updated` diffs on first-socket connect and last-socket close—rather than storing presence rows in SQLite or introducing client-to-server typing indicators. This keeps `/ws` strictly server-push (preserving immediate `1008` closure on unsolicited client frames), avoids periodic heartbeat or typing-indicator write/wake churn on the single Workspace DO, and survives DO hibernation without in-memory timers.

## Considered Options

- **Client-to-server WebSocket frames for presence & typing** — richer live typing indicators, but weakens `/ws` protocol simplicity, opens a client-frame flood surface, and wakes hibernated DOs on every keystroke.
- **Throttled HTTP typing endpoints or SQLite presence heartbeats** — keeps `/ws` server-push, but adds constant write/broadcast traffic against the single DO event loop (ADR-0001) for low-durability ephemeral state.

## Consequences

- Presence requires zero SQLite tables, zero migrations, and zero timers; it is always exact with respect to currently connected sockets.
- Brief page reloads flicker `offline` → `online` immediately on socket close/reconnect because hibernatable DOs do not rely on in-memory grace timers.
- Typing indicators are explicitly deferred until there is a proven need that justifies client-initiated signaling.
