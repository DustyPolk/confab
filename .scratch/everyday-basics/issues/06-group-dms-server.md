# 06: Group DMs on the server

**What to build:** 3 to 9 people can share one DM. The same people always get the same one.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Sending to 2 to 8 other people creates the group with its first Message, or continues the one these people already have. Existing DMs stay stored as they are.
- [x] The people in a group are fixed. The database refuses to add, change, or remove anyone.
- [x] Only the people in a group can open it, get its live updates, find it in Search, be mentioned in it, or be alerted. For everyone else, Admins included, it looks like something that doesn't exist.
- [x] Every Message alerts the others, as in a DM. Each person can mute the group for themselves.
- [x] If someone is deactivated, the others can carry on. They can't when nobody else is left, as in a DM.
- [x] The tests that check who can see what also cover groups.
