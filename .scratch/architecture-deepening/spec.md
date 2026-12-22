# Architecture deepening: Channel member list, Channel content, live loading, and a restore fix

Status: ready-for-agent

## Problem Statement

When a Member adds someone to a Channel, that person is not offered for an `@mention` until the page reloads. The web app holds five separate copies of a Channel's members, and only two of them hear about the change. Other Members with the Channel open see an old list until they reconnect or open the Channel again, because the server tells only the person who was added or removed.

The same kind of repetition makes other parts of Confab slow to change and easy to get wrong:

- Notes and Whiteboards are two nearly identical stacks. Each repeats the order in which a request is checked, the failure responses, and the list screen. The rule for who may delete is written three times.
- Pins, the Member picker, and the Admin Members page each write their own loading and reconnect handling, although a shared module for it exists. Pins appears to lose a Message edit that arrives while it loads.
- An operator who presses Ctrl-C during a restore, at the moment a Docker command starts, can make a restore that was going well roll back.

## Solution

- The Channel's member list is the same everywhere on screen, and stays current in every open tab of every Channel member.
- Notes and Whiteboards behave exactly as today, from one shared module. Projects share its access steps and delete rule.
- Pins, the Member picker, and the Admin Members page load and recover the way Channel content does.
- A Ctrl-C during a restore no longer kills a Docker command that is starting.

The work ships as four pull requests in that order. Each can be reverted alone.

## User Stories

### Channel member list

1. As a Channel member who adds someone, I want them offered for an `@mention` at once, so that I can greet them without reloading.
2. As a Channel member who removes someone, I want them to disappear from the mention suggestions at once, so that I don't mention a person who can't see the Channel.
3. As a Channel member, I want my open tab to update when another member adds or removes someone, so that I know who can read what I write.
4. As a Channel member, I want my open tab to update when someone joins or leaves, so that the member count is right.
5. As a Member, I want someone who accepts an Invite to appear in `#general` in my open tab, so that I can welcome them.
6. As a Member, I want a deactivated Member to leave the lists of the Channels I have open, so that I don't assign or mention them.
7. As a Member, I want a reactivated Member to appear again in the open Channels they belong to, so that the list is right without a reload.
8. As a Channel member, I want the header avatars, the Members panel, the mention suggestions, and the Assignee picker to agree, so that I can trust any of them.
9. As a Channel member, I want a new Channel member to be available as an Assignee at once, so that I can give them a Task.
10. As a Channel member, I want the option to delete a Project, Whiteboard, or Note to appear once its creator leaves the Channel, so that I can clear it away without reloading.
11. As a Channel member, I want that option to disappear if the creator comes back, so that I'm not offered something the server refuses.
12. As a Member whose connection dropped, I want the member list to be right after reconnecting, so that changes I missed are not lost.
13. As a Member on a poor connection, I want the last known list to stay on screen while it refreshes, so that the page does not flicker.
14. As a Member, I want an error with a Retry button if the Members panel can't load, so that I can recover.
15. As a Member, I want a failed background refresh to leave the rest of the Channel working, so that I can keep writing.
16. As a Member who was removed from a Channel, I want the open Channel to close as it does today, so that access ends clearly.
17. As a Member whose session has ended, I want to be signed out as I am today, so that nothing half works.
18. As a member of a private Channel, I want only its members' sessions told that its list changed, so that an outsider can't learn that it exists or changes (ADR-0003).
19. As a Channel member, I want no Message posted when members change, so that the conversation stays clear.
20. As a Member with a tab open from before an upgrade, I want it to keep working, so that an upgrade does not break my session.
21. As a Member of a large Workspace, I want many changes close together to cause one refresh, so that the app stays quick.

### Channel content

22. As a Channel member, I want to create, open, rename, and edit any Project, Whiteboard, or Note in the Channel, so that we can work together.
23. As the creator, I want to delete my own Project, Whiteboard, or Note, so that I can tidy up.
24. As an Admin, I want to delete Channel content in public Channels, so that I can moderate them.
25. As a member of a private Channel, I want an Admin to have no special power there, so that private Channels stay private (ADR-0003).
26. As a Channel member, I want to delete Channel content whose creator has left, so that nothing gets stuck.
27. As a Member who is not in a Channel, I want the same answers as today when I open a link to its content, so that private content is not revealed.
28. As a Member, I want the limits on how fast I can write to stay as they are, so that normal work is never refused.
29. As a Member drawing or writing with others, I want merging of Elements and Blocks to work exactly as today, so that no one's work is lost.
30. As a Member, I want the Note and Whiteboard lists to look and update as they do today, so that nothing has to be learned again.
31. As a maintainer, I want the access steps, delete rule, and failure responses for Channel content written once on the server, so that one fix covers every kind.
32. As a maintainer, I want one suite that checks access for every kind of Channel content, so that a new kind can't skip a rule.

### Live loading

33. As a Channel member, I want a pinned Message edited while the Pins load to show its new text, so that I never read an old version.
34. As a Channel member, I want a pinned Message deleted while the Pins load to stay gone, so that deleted text does not come back.
35. As a Member, I want the Pins, Member picker, and Admin Members page to recover quietly after a reconnect, so that I don't have to reload.
36. As a Member, I want what I typed or selected in the Member picker to survive a refresh, so that I don't start again.
37. As an Admin who loses the Admin role while on the Admin Members page, I want my session refreshed as it is today, so that I see only what I may.

### Restore

38. As an operator, I want a Ctrl-C to leave a Docker command that is starting alone, so that a good restore is not rolled back by accident.
39. As an operator, I want my Ctrl-C still noticed and reported as it is today, so that I know what the restore did about it.

## Implementation Decisions

### Channel member list

- One module per open Channel holds its members. The header avatars, Members panel, mention suggestions, Assignee picker, and web delete rule read from it, and no longer fetch on their own.
- It is free of React, like the sidebar sync module, and uses the existing web transport port, which gains the member list, add, and remove calls.
- It owns first load, retry, reconnect refresh, local adds and removals, sign-out, and lost access. A failed background refresh keeps the last list.
- A new realtime event says that a Channel's members changed. It carries only the Channel id. Open tabs then fetch the list again, so a late or missed event can't leave a wrong list. Events close together cause one fetch.
- An event that arrives during a fetch causes one more fetch afterwards, so an older answer can't win.
- The event is sent after commit when someone joins, leaves, is added or removed, accepts an Invite (`#general`), or is deactivated or reactivated (every Channel this affects). It is not sent when nothing changed.
- It goes only to sessions that have access to the Channel. The person added or removed still gets today's event, unchanged.
- Older tabs ignore event types they don't know, so no compatibility step is needed.
- Mentions in DMs, and pickers that list the whole Workspace, don't use this module.

### Channel content

- "Channel content" is the glossary term for Projects, Whiteboards, and Notes together.
- One server module covers listing, creating under a limit, opening, renaming, deleting, the write throttle, and access failures. Notes and Whiteboards are its two adapters.
- The order of checks stays as it is: active Membership, throttle, existence, Channel access, then the delete rule.
- Projects use only the access steps and the delete rule. Merging them fully was rejected: Tasks and Charts would make the interface wide and shallow.
- Any Channel member may create, rename, and edit. Deleting needs the creator, an Admin in a public Channel, or any Channel member once the creator is no longer an active Channel member. The rule exists once on the server, which decides, and once on the web, which only decides whether to offer it.
- The access and throttle responses are written once, with the same statuses, codes, and texts as today.
- Merging Elements, writing Blocks, versions, and note formats are not touched.
- One post-commit effect carries any Channel content event to delivery, in place of four cases that rebuild it. Event contents and audiences don't change.
- No schema change, Migration, or route change.

### Live loading

- The existing live-loading module gains a refresh that keeps current content on screen and hides background failures.
- Its logic moves out of React, so it can be tested without a browser.
- Pins, the Member picker, and the Admin Members page move onto it. The Mentions page does not, because it loads older items page by page.
- The lost edit in Pins was found by reading the code and has not been reproduced. Write a failing test first. If it does not fail, say so and treat the move as cleanup.

### Restore

- Only the known Ctrl-C bug is fixed: a signal between the start of a command and its move into its own session can end it before Docker runs.
- The restore run is not restructured. That waits until restore needs a real change, because a mistake there can lose data and the gain now is small.

## Testing Decisions

- A good test here goes through a module's interface and checks what a Member, a client, or an operator would see. It does not check which functions were called or how state is stored.
- No new seams. Every part is tested at one that exists:
  - **Web modules** (member list, live loading): the web transport port, with its in-memory adapter. Prior art: the unit tests for the sidebar and Conversation sync modules, including their controlled in-flight races.
  - **Server** (the new event, Channel content): HTTP and WebSocket against a running app. Prior art: the integration tests for Channels, realtime, Notes, Whiteboards, and Projects.
  - **Restore**: the restore script run as a process against a stand-in Docker program, and the Docker backup and restore suite.
- Member list: cover load, retry, reconnect, add, remove, an event during a fetch, several events at once, sign-out, and lost access.
- The new event: one test for each way membership changes, that nothing is sent when nothing changed, and that a non-member and a non-member Admin receive nothing for a private Channel.
- One browser test, which fails on main today: add a Member in the Members panel and find them in the mention suggestions without reloading. A second one checks another Member's open tab.
- Channel content: one table-driven suite runs access, privacy, delete rule, limits, and throttling for every kind. The existing Notes, Whiteboards, and Projects tests must pass unchanged before any of them are removed as duplicates.
- Restore: a test that reproduces the Ctrl-C failure. The Docker crash tests must pass unchanged.
- The phone tests in Safari's engine must pass for the web pull requests.

## Out of Scope

- Restructuring the restore run, or splitting the operations scripts.
- Splitting the Workspace Durable Object class (ADR-0001) or the app shell view.
- The Conversation and sidebar sync modules, and realtime delivery, which are already deep.
- Moving Projects fully into the shared module, or adding a fourth kind of Channel content.
- Announcing membership changes with Messages or notifications.
- The Mentions page.
- A release.

## Further Notes

- The mention bug was reproduced in a browser on 22 December 2026, in a private Channel: not offered before adding, not offered after adding, offered after a reload.
- The member list comes first because it fixes that bug, and because the delete rule on the web reads from it.
- Adding a new kind of Channel content will still need its own table, event, and route names.
