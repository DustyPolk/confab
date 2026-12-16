# Single-node workerd with one Workspace Durable Object

We self-host on open-source workerd, pinned to an exact version (1.20261214.1 at adoption) and run as a single node in Docker Compose with state on a local data volume. Caddy terminates TLS and compresses responses in production, while workerd serves the built SPA through its experimental static-assets feature and handles the API and WebSocket routes. celld was discontinued and its capabilities were merged into workerd, while workerd's multi-node cluster remains experimental and our target is one small-team host without HA. One Workspace Durable Object owns all Workspace state and the real-time hub rather than per-Conversation Durable Objects: the accepted scale is small, and a single transaction boundary keeps unread counts, threads, moderation, search indexing, and backups simple. Conversation and message storage stays separable so per-Conversation sharding remains a later migration.

## Considered Options

- **githubnext/celld fork** — niche, a single-purpose patch release, and unmaintained upstream.
- **workerd experimental cluster** — bucket-bound writes, no rebalancing, WebSocket drops on handoff, and operational complexity we do not need on one host.
- **Per-Conversation Durable Objects** — idiomatic sharding and a path to multi-node, but adds cross-DO fanout, unread aggregation, and consistency work at a scale that does not need it; it also does not add CPU cores on a single instance.

## Consequences

- No HA: a node or host failure takes the app down until it is restored.
- All writes serialize through one Durable Object; a very hot channel or heavy search indexing could eventually saturate its event loop.
- Large binary attachments are kept out of the Workspace Durable Object's SQLite database (see [ADR-0005](./0005-local-r2-for-attachments.md)).
- workerd runs with `--experimental` for static assets and local R2; pinning the exact version contains that risk.
- workerd does not migrate stored state, and Durable Object namespace keys include the Worker name: keep the Worker name stable and manage SQLite schema migrations explicitly in the app.
- State is backed up only while workerd is stopped; nightly quiesced backups have a short maintenance window and copy the entire data directory.
- Moving to per-Conversation sharding later is a deliberate migration, not a rewrite, provided conversation/message storage stays separable.
