# 03: Custom emoji in Reactions

**What to build:** React with a Custom emoji as with any other.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] The emoji picker shows Custom emoji, and one field finds them by name and still takes any Unicode emoji. "Add emoji" leads to the page from ticket 02.
- [ ] The server accepts `:name:` as a Reaction only if that emoji exists at that moment, in the same transaction. The database refuses a badly formed one.
- [ ] After an emoji is removed, its Reactions stay and show the name. A Member can still take their own back. Nobody can add another with that name.
- [ ] The limit of 50 different Reactions on a Message still holds.
- [ ] Screen readers hear the name.
- [ ] Moving pictures stand still when the device asks for less motion.
- [ ] A picture that doesn't load shows the name, and nothing jumps when it does load.
- [ ] The 500 pictures aren't all loaded when the picker opens, only those in view.
- [ ] A bot can react with one. `docs/bots.md` says how.
- [ ] A tab from before the upgrade recovers after a reload, and doesn't break when it gets such a Reaction.
- [ ] The README, feature reference, glossary, and CHANGELOG describe Custom emoji.
