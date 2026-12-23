# 01: A Task remembers its Message

**What to build:** A new Task can say which Message it came from.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Creating a Task accepts the ID of a Message. The answer and the live update carry what the app needs to open it: the Message, and its Thread if it is a Reply.
- [x] The Message must be live and in the same Channel as the Project. The database refuses anything else too.
- [x] A Message in another Channel, a DM, or one that doesn't exist gives the same answer, so nobody can test IDs.
- [x] The link can't be changed or removed by editing the Task.
- [x] Deleting the Message leaves the Task as it is. The Task then says that the Message was deleted.
- [x] Deleting the Task changes nothing about the Message.
- [x] Existing Tasks have no link. A migration test covers them.
- [x] Tests for access to Channel content cover the new field.

**Notes**

- `isTask` in `src/shared/projects.ts` checks for exact fields, so a tab from before the upgrade ignores live Task changes until it is reloaded. Check that it recovers after it reconnects.
