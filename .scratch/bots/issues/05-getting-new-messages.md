# 05: Getting new Messages

**What to build:** A bot's program gets each new Message soon after it is posted, and misses none.

**Blocked by:** 04

**Status:** done

- [x] The program asks, and can wait up to 10 seconds for an answer.
- [x] It gets Messages again until it confirms them, also after the server restarts.
- [x] A bot that was off gets what it missed, in batches of 50.
- [x] After the key ends, or the bot leaves the Channel, a request that is still waiting gets nothing.
- [x] `pnpm bench:fanout` covers 20 waiting bots. With new bots, sending is at most 10% slower.
