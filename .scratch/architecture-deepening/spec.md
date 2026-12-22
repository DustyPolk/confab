# Architecture deepening

Four pull requests, in this order. Each can be reverted alone. Users see no change other than the ones named here.

## 1. Channel member list

Today five web modules each keep a copy of a Channel's members. Bug: a Member added in the Members panel is not offered for `@` until the page reloads.

- One module per open Channel holds the list. The header avatars, Members panel, mentions, Assignee picker, and delete rule read from it. It has no React in it, like `sidebar-sync.ts`, and is tested through its interface.
- It loads, retries, refreshes on reconnect, applies local adds and removals, and handles sign-out and lost access.
- A new realtime event tells the Channel's members that the list changed. It carries only the Channel id, and open tabs fetch the list again, so a missed or late event cannot leave a wrong list. Several events close together cause one fetch.
- Sent when someone joins, leaves, is added or removed, accepts an Invite, or is deactivated or reactivated. Not sent when nothing changed. Only Channel members receive it (ADR-0003). Nothing is posted in the Channel.
- Tabs opened before the upgrade ignore the event.
- DM mentions and the Workspace-wide Member picker stay out.

## 2. Channel content

- Notes and Whiteboards share one module for listing, creating, opening, renaming, deleting, limits, access failures, and the list screen. Merging Elements and writing Blocks stay in their own modules.
- Projects share only the access steps and the delete rule. Tasks and Charts make them too different: merging them fully would make the interface wide and shallow.
- Delete rule, confirmed: the creator, an Admin in a public Channel, or any Channel member once the creator has left. Once on the server, once on the web.
- One content effect replaces the four Project, Task, Whiteboard, and Note cases in `workspace.ts`. Event contents do not change.
- No database migration, and no route changes.

## 3. Live loading

- Pins, the Member picker, and the Admin Members page move onto `use-live-resource.ts`, which gains a quiet refresh.
- Suspected bug in Pins, found by reading: an edit that arrives during the first load is dropped. Write a failing test before fixing it.
- The Mentions page stays as it is, because it loads older items page by page.

## 4. Restore

- Fix the known bug: Ctrl-C at the moment a Docker command starts can kill the command and roll the restore back.
- Open: whether to restructure the restore run afterwards.
- The Docker crash tests must pass unchanged.

## Not doing

Splitting `workspace.ts` (ADR-0001) or `AppShell.tsx`, and changing `conversation-sync.ts`, `sidebar-sync.ts`, or realtime delivery.
