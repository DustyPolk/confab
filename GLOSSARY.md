# Confab

The domain language for this self-hosted confab application.

## Language

### Workspace and access

**Workspace**:
The top-level container for a team's conversations and membership.
_Avoid_: Team, organization, tenant

**User**:
An authenticated account that can sign in to the Workspace.
_Avoid_: Account, login

**Membership**:
A User's relationship to the Workspace, carrying a role and an active or deactivated status.
_Avoid_: Account, seat

**Admin**:
A Member with Workspace-management, invitation, Membership, and public-channel moderation authority.
_Avoid_: Owner, superuser

**Member**:
A User with an active Membership in the Workspace. Every Member is either an Admin or an ordinary Member.
_Avoid_: Account, seat

**Handle**:
A User's unique lowercase identifier, used for `@mentions`.
_Avoid_: Username, nickname

**Display name**:
A non-unique human-readable name shown for a User.
_Avoid_: Full name, nickname

**Avatar**:
A User's visual identity across the Workspace: either an uploaded image or a generated initials fallback colored from their Handle.
_Avoid_: Profile picture, photo, thumbnail

**Presence**:
Whether an active Member currently has a live session connected to the Workspace (`online` or `offline`).
_Avoid_: Status, availability, activity state

**Custom status**:
What a Member says they are up to: an emoji, a short text, or both, shown to every Member until it ends or they clear
it. It says nothing about Presence.
_Avoid_: Status (alone), away message, mood

**Custom emoji**:
A small picture with a name, such as `:party_parrot:`, that a Member added and everyone in the Workspace can use. What
holds one holds only its name, so the name shows once it is removed.
_Avoid_: Emote, sticker, shortcode

**Invite**:
A single-use, expiring link bound to an email that lets the invitee create a User and active Membership.
_Avoid_: Invitation, signup link

**Resend**:
Replacing a pending Invite with a fresh one for the same email: the old link is revoked and a new link is created and, when outbound email is on, emailed.
_Avoid_: Reissue, refresh

**Operator**:
Whoever runs the server that Confab is on. The Operator can read everything stored there. This is not a role inside the **Workspace**, and an **Admin** is not necessarily the Operator.
_Avoid_: Owner, sysadmin, host

**Session**:
One sign-in of a **Member** in one browser. It ends at sign-out, when the Member ends it from another device, after 30 days without use, and always 90 days after sign-in.
_Avoid_: Login, token

**Two-factor sign-in**:
An option that a Member turns on for themself, after which signing in also needs a code from their **Authenticator app** or a **Recovery code**. Only the Member, or the operator on the server, can turn it off.
_Avoid_: 2FA, MFA, two-step verification

**Authenticator app**:
An app on the Member's phone or computer that shows a new 6-digit code every 30 seconds.

**Recovery code**:
One of ten codes, shown once when Two-factor sign-in is turned on. Each signs the Member in once without the Authenticator app.
_Avoid_: Backup code

**Password reset link**:
A single-use link, bound to one Member, that lets them choose a new password. An Admin can issue one (valid 7 days): with Outbound email on it is emailed to the Member and the Admin never sees it, with email off the Admin passes it on. The Member is warned about it and can cancel it. Or, when Outbound email is on, the Member can request one for themself from the sign-in page (a **Self-service reset**, emailed and valid 1 hour). A Self-service reset link records the Member as its own creator and revokes no earlier link. Completing any reset revokes every other pending link and every session of that Member.
_Avoid_: Reset token, recovery link

**Self-service reset**:
A Member's own request, from the sign-in page and with nobody signed in, for a Password reset link by email. Confab answers every such request the same way, whether or not the address belongs to a Member.
_Avoid_: Forgot-password flow, account recovery

**Outbound email**:
An optional capability, on only when a mail host and a sender address are both configured, that lets the Workspace send email to people who are not signed in. It is off by default, and Admins deliver links by hand when it is off.
_Avoid_: Notifications, mailing

**Mail host**:
The one public SMTP submission server, named by a DNS name with a publicly trusted certificate, through which Outbound email is sent.
_Avoid_: Relay, mail server

**Deactivation**:
The act of disabling a Membership without deleting its User or Messages. It also removes the User from every private Channel; reactivating the Membership restores `#general` but no private Channel.
_Avoid_: Ban, removal

### Conversations and messages

**Conversation**:
A container for Messages within the Workspace: either a Channel or a DM.
_Avoid_: Room, chat

**Channel**:
A named Conversation in the Workspace. Public channels are discoverable and self-joinable; private channels are visible only to their members.
_Avoid_: Room, group, server

**Channel topic**:
A short human-readable description of a Channel's current purpose, shown in the Channel header.
_Avoid_: Channel description, subtitle, purpose

**Archived Channel**:
A Channel that its members closed to changes: it can be read and searched, and any member can restore it.
_Avoid_: Deleted Channel, closed Channel

**Channel member**:
A User with access to a Channel; channel membership grants posting and full retained history.
_Avoid_: Subscriber, follower

**Webhook**:
A secret address that lets a tool outside Confab post Messages into one Channel, under a name of its own.
_Avoid_: Bot, integration, app

**Bot**:
A User that a program acts as, with a key, instead of a person. It takes part in Channels under its own name and Handle, and is in a Channel only while its maker is. It reads the Messages that mention it and the Threads it takes part in, or everything in its Channels if its maker says so. Stopping one is final.
_Avoid_: App, integration, assistant

**DM**:
A direct, unnamed Conversation between a fixed set of two to nine Users, created when its first Message
is sent.
_Avoid_: Direct message, private chat

**DM participant**:
One of the Users in a DM.
_Avoid_: DM member, recipient

**Group DM**:
A DM between three to nine Users. The same Users always have the same one.
_Avoid_: Group chat, group conversation

**Message**:
A single post in a Conversation.
_Avoid_: Post

**Thread**:
A root Message together with its one-level Replies; any Message can root a Thread.
_Avoid_: Reply chain, comment thread

**Thread participant**:
A Member who authored a Thread's root or a Reply, or was mentioned by handle in the Thread.
_Avoid_: Follower, subscriber

**Reply**:
A Message attached to a thread root.
_Avoid_: Comment, response

**Mention**:
A structured reference to a User by handle inside a Message.
_Avoid_: Tag, ping

**Channel-wide Mention**:
A Mention of a whole Channel in one word: `@channel` for every member, `@here` for the members who are online.
_Avoid_: Broadcast, group mention

**Link preview**:
A card under a **Message** with the title, text, and picture of the first web page that it links to. The server makes it, and the author can remove it.
_Avoid_: Embed, unfurl, snippet

**Reaction**:
An emoji response from a Member to a Message.
_Avoid_: Like, emoji

**Attachment**:
A file shared as part of a Message.
_Avoid_: File, upload

**Slack import**:
The public Channels of one Slack export, brought in by an **Admin**. Nobody sees them before it is published. People of the export who have no Membership here appear only as authors.
_Avoid_: Migration, sync, integration

**Voice message**:
An **Attachment** that a Member recorded in Confab, at most five minutes long.
_Avoid_: Voice note, audio message, recording

**Poll**:
A root **Message** that is a question with 2 to 10 choices, in which every **Member** of the Conversation can vote until its author closes it.
_Avoid_: Survey, questionnaire

**Pin**:
A live Message highlighted at the Conversation level for quick reference by Conversation members.
_Avoid_: Bookmark, starred message

**Threads view**:
The list of the **Threads** that a **Member** takes part in: they wrote the root Message or a Reply, or were mentioned in one. Only Threads with a live Reply that they can open now are in it.
_Avoid_: Inbox, followed threads, subscriptions

**Later list**:
The live Messages that a **Member** saved for themselves to come back to. Only they can see it, and it shows only what they can open now.
_Avoid_: Bookmarks, saved items

**Reminder**:
A time at which Confab alerts a **Member** about one Message on their **Later list**. It is due from that time until the Member finishes the entry, sets a new time, or removes the Reminder.
_Avoid_: Alarm, snooze, scheduled message

**Scheduled message**:
A Message or Reply that waits until the time its author chose, when Confab sends it for them. Until then only the author can see it. If it can't be sent, it stays on their list with the reason.
_Avoid_: Delayed message, send later, queued message

**Favorite**:
A Channel or DM that a **Member** keeps at the top of their own sidebar. Only they can see that it is one.
_Avoid_: Starred, pinned conversation, bookmark

**Tombstone**:
The placeholder left in a Conversation when a Message is deleted, preserving ordering and any Thread.
_Avoid_: Deleted message

### Channel content

**Channel content**:
A Project, Whiteboard, or Note: something shared that belongs to one Channel, apart from its Messages.
_Avoid_: Resource, document, artifact

### Projects

**Project**:
A named list of Tasks that belongs to one Channel and is open to exactly that Channel's members.
_Avoid_: Board, list, tracker

**Task**:
One piece of work in a Project, with a Task status and optionally an Assignee, a priority, a due date, and
the Message it was made from.
_Avoid_: Card, ticket, issue, to-do

**Chart**:
A picture of how a Project's Tasks are spread or progress over time. Its settings are shared by the Channel's members.
_Avoid_: Graph, report, dashboard

**Task status**:
How far along a Task is: to do, in progress, blocked, or done. Each status is one column of the board.
_Avoid_: State, stage

**Assignee**:
The one Channel member responsible for a Task.
_Avoid_: Owner

### Notes

**Note**:
A named page of text that belongs to one Channel and that exactly that Channel's members can read and write.
_Avoid_: Document, page, wiki

**Block**:
One paragraph, heading, list item, to-do, quote, or piece of code in a Note. Two Members can write in the same Block at the same time.
_Avoid_: Line, node

### Whiteboards

**Whiteboard**:
A named drawing that belongs to one Channel and that exactly that Channel's members can see and draw on.
_Avoid_: Canvas, board, drawing, scene

**Element**:
One shape, line, or text on a Whiteboard. Two Members can change different Elements at the same time.
_Avoid_: Object, item

### Reading

**Read position**:
A Membership's marker for the newest Message it has read in a Conversation or Thread. Reading moves it forward. Marking a Message unread moves it back to just before that Message; nothing else does. A bot's only moves forward.
_Avoid_: Read receipt, cursor

**Unread**:
A Message after a Member's read position in a Conversation, or in a Thread the Member participates in, that the Member did not author.
_Avoid_: New message

**Draft**:
Text that a **User** wrote in the composer of a Conversation or Thread and has not sent. It stays on the device.
_Avoid_: Unsent message, saved message

**Device copy**:
The recent Messages, sidebar, names, and Drafts that a browser keeps so that Confab can show them before the server answers. It belongs to one **User** on one device.
_Avoid_: Cache, offline mode, local database

**Notification preference**:
A Member's per-Conversation setting controlling whether new Messages trigger alerts (`all`, `mentions`, or `muted`).
_Avoid_: Alert level, mute state, subscription mode

**Quiet hours**:
The time each day when Confab sends a Member no alerts, on all their devices. Private to the Member.
_Avoid_: Do not disturb, night mode, notification schedule

**Pause**:
No alerts for a Member until a time they pick, on all their devices. Private to the Member.
_Avoid_: Snooze, mute (that is for one Conversation)

**Push notification**:
An alert for a new Message sent to a device through its browser's push service, so it arrives while Confab is closed. Turned on per device.
_Avoid_: Mobile alert, native notification

### Backups

**Snapshot**:
A complete, checksummed copy of the Workspace's data and the deployment's configuration, taken by the host's backup script and restorable as a whole.
_Avoid_: Backup file, dump

**R2 delete grace**:
The time (6 hours by default) that a file's bytes stay on disk after the last thing that referenced them is removed. Downloads stop at once; only the deletion waits, so a backup that is still copying files finds every file its database copy refers to. The waiting bytes still count toward the Workspace storage quota.
_Avoid_: Trash, soft delete, retention

**Backup contract**:
What the app promises a backup that reads a copy of its database: the `backup_contract` view (version and R2 delete grace) and the `r2_object_references` view (every file it refers to, with `required` set for each file that exists and that the Snapshot must hold).
_Avoid_: Backup schema, export format

**Online snapshot**:
A Snapshot taken while chat keeps running: a short-lived helper container copies each Workspace database with `VACUUM INTO` and then the files the copy's Backup contract lists. The older method, which stops chat for the copy, is the stop-and-copy snapshot, and an online snapshot that cannot be proven safe falls back to it.
_Avoid_: Hot backup, live copy

**Backup status**:
The record of what the last backup run and restore drill did (for the local Snapshot and each Backup
destination), kept on the host in `status.json` and, when a token is set, posted to the Workspace for
Admins to read.
_Avoid_: Backup report, health status

**Backup destination**:
A place outside the host's backup directory where each new Snapshot is also stored, encrypted: an S3-compatible bucket, Backblaze B2, Azure, Google Cloud Storage, a restic REST server, or a local path.
_Avoid_: Remote, offsite target, mirror
