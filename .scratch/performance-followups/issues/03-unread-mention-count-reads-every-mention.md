# 03: Unread Mention recounts on publish read every Mention

**What to build:** Bound the rows a publish reads to recount each recipient's `unreadMentionCount`. `readConversationReadStates` (`src/worker/domain/read-state.ts`) counts it by walking every `message_mentions` row of the Member in the Conversation (`message_mentions_conversation_user_idx`), reading each Mention's `messages` row, and, for a Reply Mention, its `thread_participants` row. Read and unread Mentions cost the same, so the cost grows with the Conversation's Mention history, not with what is unread.

**Status:** needs-triage

**Evidence:** `node scripts/bench/write-floor.mjs --sizes 10000,600000 --hosts workerd --runs 5` on `perf/unread-recount-cap` (after the unread cap of 02): a root send in the 600,000-Message #general reads 27,145 rows and takes 27.3 ms [26.8 to 28.3]. The 60 recipients hold 11,649 Mentions in #general (2,363 on Replies), which accounts for about 25,400 of those rows; the capped unread walks account for about 1,238. Root delete is the same (27,164 rows). At 10,000 Messages the send reads 2,438 rows.

**Likely fix:** Not decided. Options: (a) skip the Mention recount for recipients the new or deleted root does not mention, which needs `read-state.updated` to say "unchanged" for the Mention count (a realtime contract change); (b) store the Message `sequence` on `message_mentions` with an index on `(conversation_id, mentioned_user_id, sequence)`, so root Mentions are counted only after the read position (Reply Mentions would still be walked, since each has its own Thread read position); (c) cap the Mention count as well, which still needs (b) to bound the walk.

- [ ] A root send in a 600,000-Message Conversation with a Member who never opened it reads fewer than 10,000 rows (02's first checkbox).
- [ ] Sidebar and realtime unread Mention counts are unchanged, or any change is agreed and specified.
