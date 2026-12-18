# Full-text Message search runs on SQLite FTS5 inside the Workspace Durable Object

We index live Message bodies, Reply bodies, and Attachment filenames using SQLite's built-in FTS5 virtual table inside the singleton Workspace Durable Object rather than adding an external search engine. Keeping the search index inside the same SQLite database preserves single-container deployment, atomic updates on Message create/edit/Tombstone, exact ADR-0003 Conversation-membership filtering in one query, and whole-directory quiesced backups with no second stateful service.

## Considered Options

- **External search sidecar (Meilisearch / Typesense)** — richer typo tolerance and faceting, but adds a second container, async index sync lag, a second access-control surface, and a second backup/restore target that conflicts with ADR-0001.
- **SQLite `LIKE` table scans** — zero extra schema, but degrades linearly with Workspace history and cannot rank or extract highlighted snippets cleanly.

## Consequences

- Search queries serialize through the Workspace DO and must be bounded (per-Member rate limits, safe query escaping, capped page sizes, and access filtering before pagination).
- Index rows are updated synchronously in the same SQLite transaction as Message creation, editing, and Tombstoning so deleted content disappears from search results immediately.
- If Conversations are ever sharded across per-Conversation Durable Objects, Workspace-wide search will become a scatter-gather query or dedicated index migration.
