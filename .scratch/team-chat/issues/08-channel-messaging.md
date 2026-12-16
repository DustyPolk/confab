# 08: Channel messaging

**What to build:** A Member can send root Messages in a Channel and read paginated history, with optimistic pending/sent/failed states, idempotent retries, stable per-Conversation ordering, and the 10,000-character limit.

**Blocked by:** 07 — Channels and Channel membership

**Status:** ready-for-agent

- [ ] A Channel member can send a root Message with text; non-members and unauthenticated requests are rejected; the 10,000-character limit is enforced, and empty text alone is rejected until Attachments exist.
- [ ] Each Conversation has a monotonic sequence assigned in the Workspace DO; main timelines display roots in sequence order and page older Messages by cursor without gaps or duplicates.
- [ ] Sends are idempotent per author and client key: retrying the same key and compatible payload returns the original Message; reusing a key for an incompatible target is rejected; the UI shows pending, sent, and failed states with retry using the same key.
- [ ] The timeline and composer show author, display name, Handle/Avatar, timestamp, and Message state; history loads with pagination and handles loading, empty, and error states; non-members of a public Channel cannot read its Messages.
- [ ] Sidebar Conversation summaries for joined Channels include last-activity metadata and open the Channel; no live push, Threads, edits, deletes, Reactions, Mentions, or Attachments are required yet.
- [ ] Integration tests cover send authorization, idempotent retries, ordering, pagination, length limits, and optimistic reconciliation; unit tests cover validation helpers; UI and browser coverage for composing and reading a Channel are included.
