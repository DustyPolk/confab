# 03: @channel and @here

**What to build:** One word in a Channel Message alerts everyone in the Channel, or everyone who is online.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `@channel` and `@everyone` alert every member of the Channel except the author.
- [x] `@here` alerts the members who have Confab open when the Message is sent. A phone with Confab closed counts as away.
- [x] Each counts as a Mention: the badge, the Mentions view, and desktop and phone alerts. A muted Channel stays silent.
- [x] Any member can use them. They show at the top of the `@` suggestions.
- [x] In a Channel with six or more members, Confab asks before it sends, and says how many people it alerts.
- [x] They do nothing in Threads and DMs, and stay plain text there. Adding one while editing alerts nobody. Removing one while editing, or deleting the Message, takes the Mention back.
- [x] Being alerted this way does not make a Member a Thread participant.
- [x] Only current members are alerted, decided in the same transaction as the send (rules S2 and S5).
- [x] A new Member can't take the Handle `channel`, `here`, or `everyone`. Someone who has one keeps it.
- [x] It works on a phone.
