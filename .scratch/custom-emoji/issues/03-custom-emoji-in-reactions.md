# 03: Custom emoji in Reactions

**What to build:** React with a Custom emoji as with any other.

**Blocked by:** 01, 02

**Status:** done

- [x] The emoji picker shows Custom emoji, and one field finds them by name and still takes any Unicode emoji. "Add emoji" leads to the page from ticket 02.
- [x] The server accepts `:name:` as a Reaction only if that emoji exists at that moment, in the same transaction. The database refuses a badly formed one.
- [x] After an emoji is removed, its Reactions stay and show the name. A Member can still take their own back. Nobody can add another with that name.
- [x] The limit of 50 different Reactions on a Message still holds.
- [x] Screen readers hear the name.
- [x] Moving pictures stand still when the device asks for less motion.
- [x] A picture that doesn't load shows the name, and nothing jumps when it does load.
- [x] The 500 pictures aren't all loaded when the picker opens, only those in view.
- [x] A bot can react with one. `docs/bots.md` says how.
- [x] A tab from before the upgrade recovers after a reload, and doesn't break when it gets such a Reaction.
- [x] The README, feature reference, glossary, and CHANGELOG describe Custom emoji.

**Notes**

- The browser's own lazy loading fetched 426 of 500 pictures when the picker opened. So the picker and the page watch what
  is in view themselves.
- In the picker each kind scrolls on its own, so Custom emoji are in sight below the Unicode ones.
- Typing a name shows the Custom emoji with it, and Enter takes the first. Unicode emoji have no names to search.
