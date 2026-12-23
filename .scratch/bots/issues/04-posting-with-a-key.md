# 04: Post, reply, and react with a key

**What to build:** A script with a bot's key can post into the bot's Channels.

**Blocked by:** 01

**Status:** done

- [x] It can list its Channels, post, reply in a Thread, and add or take back a reaction.
- [x] The key goes in the `Authorization` header. No cookie is read, and no other route takes a key.
- [x] Sending the same Message twice posts it once.
- [x] `@channel` and `@here` alert nobody.
- [x] A script is refused the moment the bot's maker is removed from a private Channel.
