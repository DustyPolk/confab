# 07: An example AI assistant

**What to build:** Somebody with a key for the Claude API can run an assistant that answers in Channels.

**Blocked by:** 06

**Status:** done

- [x] One file, started with one command.
- [x] It answers a mention from the whole Thread, and never answers another bot.
- [x] It answers once, also after it was killed halfway. It may ask Claude twice then.
- [x] It goes on when Confab or the Claude API fails for a while, and says why when a key is wrong.
- [x] The tests use a stand-in for the Claude API. Nobody has run it with the real one yet.
