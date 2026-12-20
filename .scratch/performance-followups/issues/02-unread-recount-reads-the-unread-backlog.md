# 02: Unread recounts on publish read every unread Message

**What to build:** Bound the rows a publish reads to recount a Member's Conversation unread state. Today `readConversationReadStates` (`src/worker/domain/read-state.ts`) counts each recipient's unread roots with `COUNT(*) ... m.sequence > read_sequence` on `messages_timeline_covering_idx`, and subtracts the recipient's own live roots in the same range on `messages_author_timeline_idx`. Both walk the recipient's whole unread backlog. A Member who never opened a large Conversation costs a walk of the whole Conversation on every root send and every root delete.

**Status:** needs-triage

**Evidence:** `node scripts/bench/write-floor.mjs` (one #general of 600,000 Messages, 60 connected Members, 3 of whom never opened it, 5 interleaved runs, workerd host): one root send reads 521,667 rows and takes 44.3 ms [43.7 to 45.8]. The unread-count statement reads about 479,700 rows per call, and the own-roots subtraction reads about 39,200. At 10,000 Messages the send reads 9,315 rows and takes 1.7 ms. Reactions, edits, Replies and mark-read do not reach this recount for far-behind Members. The cost depends on the unread backlog, not on the Conversation's size as such: a Workspace where everyone reads stays cheap.

**Likely fix:** Not decided. Options: keep a per-Member unread counter maintained on write (adds a write per recipient per send), cap the displayed count (for example "99+") and stop counting at the cap (changes what users see), or keep a running count of live roots per Conversation so an unread count is a subtraction. Each changes the write or read contract, so this needs a decision first.

- [ ] A root send in a 600,000-Message Conversation with a Member who never opened it reads fewer than 10,000 rows.
- [ ] Sidebar and realtime unread counts are unchanged, or any change is agreed and specified.
