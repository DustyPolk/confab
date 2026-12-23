# 02: "Create Task" on a Message

**What to build:** Two clicks from a Message to a Task, and one back.

**Blocked by:** 01

**Status:** done

- [x] "Create Task" is in the menu of a Message and of a Reply in a Channel, on a computer and on a phone. It isn't there in a DM, in an archived Channel, or on a deleted Message.
- [x] A small dialog asks for the Project, title, description, Assignee, and due date.
- [x] The title starts as the first line of the Message without Markdown, cut to 200 characters. The description starts as the whole text, cut to 2,000, and the dialog says when it was cut.
- [x] A Message with only Attachments starts with the name of the first file as the title.
- [x] The Project last used in this Channel is chosen already. In a Channel with no Project, the dialog makes one.
- [x] At 50 Projects or 500 Tasks, the dialog says so and keeps what was typed.
- [x] Afterwards the app says that the Task was made, with a link to it. The Member stays where they were.
- [x] The Task page shows "From a Message", which opens the Message in place, in its Thread if it is a Reply.
- [x] The Projects code still loads after the first screen, and `pnpm check:speed` passes.
- [x] It works on a phone, with the keyboard, and with a screen reader.
- [x] The README, feature reference, and CHANGELOG describe it.
