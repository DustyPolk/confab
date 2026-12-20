# 02: Unread recounts on publish read every unread Message

**What to build:** Bound the rows a publish reads to recount a Member's Conversation unread state. Today `readConversationReadStates` (`src/worker/domain/read-state.ts`) counts each recipient's unread roots with `COUNT(*) ... m.sequence > read_sequence` on `messages_timeline_covering_idx`, and subtracts the recipient's own live roots in the same range on `messages_author_timeline_idx`. Both walk the recipient's whole unread backlog. A Member who never opened a large Conversation costs a walk of the whole Conversation on every root send and every root delete.

**Status:** done (on `perf/unread-recount-cap`, with 03)

**Evidence:** `node scripts/bench/write-floor.mjs` (one #general of 600,000 Messages, 60 connected Members, 3 of whom never opened it, 5 interleaved runs, workerd host): one root send reads 521,667 rows and takes 44.3 ms [43.7 to 45.8]. The unread-count statement reads about 479,700 rows per call, and the own-roots subtraction reads about 39,200. At 10,000 Messages the send reads 9,315 rows and takes 1.7 ms. Reactions, edits, Replies and mark-read do not reach this recount for far-behind Members. The cost depends on the unread backlog, not on the Conversation's size as such: a Workspace where everyone reads stays cheap.

**Likely fix:** Not decided. Options: keep a per-Member unread counter maintained on write (adds a write per recipient per send), cap the displayed count (for example "99+") and stop counting at the cap (changes what users see), or keep a running count of live roots per Conversation so an unread count is a subtraction. Each changes the write or read contract, so this needs a decision first.

- [x] A root send in a 600,000-Message Conversation with a Member who never opened it reads fewer than 10,000 rows.
- [x] Sidebar and realtime unread counts are unchanged, or any change is agreed and specified.

## Comments

**2026-12-20, unread cap.** Decision (operator's delegate): cap the count. `unreadCount` now stops at `UNREAD_COUNT_CAP` (100, `src/shared/read-state.ts`). Below 100 it is exact, with own roots and Tombstones excluded as before. At 100 it means "100 or more", and every badge and label shows `99+`. The wire keeps a non-negative integer, so tabs opened before a deploy still accept every frame. Each Member's count is one `LIMIT 100` walk of the new partial index `messages_live_root_idx` (migration 20, live roots only), so root Tombstones and Replies cost nothing. The walk still passes the Member's own live roots inside the range. Those only build up when a Member posts roots and never reads the Conversation, because the web client advances the read position while the Conversation is open.

Write-floor bench, 5 interleaved runs per side of 8 timed operations, workerd, load 0.8 to 1.0, baseline `0fa42e0`:

| size | operation | rows read before | rows read after | ms before | ms after |
| --- | --- | --- | --- | --- | --- |
| 600,000 | send | 521,673 | 27,145 | 44.0 [42.3 to 44.5] | 27.3 [26.8 to 28.3] |
| 600,000 | delete.root | 521,689 | 27,164 | 43.5 [42.6 to 44.4] | 27.4 [26.5 to 27.8] |
| 10,000 | send | 9,321 | 2,438 | 1.80 [1.70 to 2.06] | 1.56 [1.51 to 1.59] |

The other operations did not move. The bench's digest check fails on purpose, because the never-opened Members' counts are now 100.

The first checkbox is still open. The issue's own evidence was wrong on one point: the "own-roots subtraction" statement (about 39,200 rows) also computed the unread Mention count. Counting from the seed, the 60 capped walks visit about 1,238 index entries in all. About 25,400 of the 27,145 rows are the unread Mention count, which reads every Mention of each recipient in the Conversation (11,649 Mentions, 2,363 of them Reply Mentions) on every root send and root delete. That is tracked in 03.

**2026-12-20, unread Mentions (03).** With 03 done, a root send at 600,000 Messages reads 9,274 rows (root delete 9,306), so the first checkbox is met. Numbers and the row accounting are in 03.

The cap's wire form stays: `unreadCount: 100` means "100 or more". Tabs opened before the cap already show any count above 99 as `99+`, and a separate flag or a non-integer value would fail their frame check. Against a future screen printing the raw number, `test/unit/unread-count-render.test.ts` scans `src/web` and fails on an unread count printed without a `formatUnread*` function (JSX text or attribute, template string, `&&` in JSX, `String()`, `toString()`, or a `+` join with a string). `data-*` attributes are exempt because browser tests read the exact count there. It is a text scan, not a parser: a count copied into a differently named variable first gets past it.
