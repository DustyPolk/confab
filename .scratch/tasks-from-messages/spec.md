# Turn a Message into a Task

**Status:** done

Work is often agreed in chat and then typed again in a Project. This makes a Task from a Message and keeps the
way back. It ships in one pull request (tickets 01 and 02).

Not part of this: Tasks from DMs, Tasks in another Channel's Project, a mark on the Message that says it
has a Task, copying Attachments, linking a Task to a Message later, and commands or bots that make Tasks.

## Decisions

- The Task goes into a Project of the Message's own Channel. Channel membership is the only border of both
  (ADR-0003), so nobody can see something through the Task that they couldn't see before.
- Any member of the Channel can do it, on any live Message or Reply there, also from a webhook or a bot.
- The app fills in the title and description from the Message, and the Member can change both before saving.
  From then on they are the Task's own text: editing or deleting the Message doesn't change them.
- The Task keeps a link to the Message, not a copy. The link doesn't change.
- One Message can have several Tasks.
- In a DM or an archived Channel it isn't offered.

## Rules it touches

S2 and S4. There is no new route.
